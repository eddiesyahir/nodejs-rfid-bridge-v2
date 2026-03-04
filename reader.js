'use strict';

/**
 * reader.js
 *
 * Manages one TCP connection to one RFID reader via LLRP.
 * Handles: connect → handshake → receive tag reads → reconnect on drop
 */

const net  = require('net');
const llrp = require('./llrp');
const log  = require('./logger');
const { processTag } = require('./tag-processor');

const RECONNECT_DELAY = parseInt(process.env.RECONNECT_DELAY_MS || '5000', 10);

class RFIDReader {
  constructor({ name, ip, port, facilityId, facilityName, orgId }) {
    this.name         = name;
    this.ip           = ip;
    this.port         = parseInt(port, 10) || 5084;
    this.facilityId   = facilityId;
    this.facilityName = facilityName;
    this.orgId        = orgId;

    this.socket       = null;
    this.buffer       = Buffer.alloc(0);
    this.msgIdCounter = 1;
    this.connected    = false;
    this.destroyed    = false;
  }

  /** Get next message ID (wraps at 2^31) */
  nextMsgId() {
    return this.msgIdCounter++ & 0x7FFFFFFF;
  }

  /** Connect to reader */
  connect() {
    if (this.destroyed) return;

    log.info(this.name, `Connecting to ${this.ip}:${this.port}…`);

    this.socket = new net.Socket();
    this.socket.setKeepAlive(true, 10000);
    this.socket.setTimeout(30000); // 30s read timeout

    this.socket.connect(this.port, this.ip, () => {
      log.info(this.name, `✓ Connected`);
      this.connected = true;
      this.buffer    = Buffer.alloc(0);
      this._startInventory();
    });

    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('timeout', () => {
      log.warn(this.name, 'Socket timeout — reconnecting');
      this.socket.destroy();
    });
    this.socket.on('error', (err) => {
      log.error(this.name, `Socket error: ${err.message}`);
    });
    this.socket.on('close', () => {
      this.connected = false;
      log.warn(this.name, `Disconnected — retry in ${RECONNECT_DELAY / 1000}s`);
      if (!this.destroyed) {
        setTimeout(() => this.connect(), RECONNECT_DELAY);
      }
    });
  }

  /** Send ADD_ROSPEC then ENABLE_ROSPEC to begin continuous inventory */
  _startInventory() {
    try {
      // Step 1: Add the ROSpec (inventory spec)
      const addMsg = llrp.buildAddROSpec(this.nextMsgId());
      this.socket.write(addMsg);
      log.debug(this.name, 'Sent ADD_ROSPEC');

      // Step 2: Enable it (slight delay to let reader process)
      setTimeout(() => {
        if (!this.connected) return;
        const enableMsg = llrp.buildEnableROSpec(this.nextMsgId(), 1);
        this.socket.write(enableMsg);
        log.info(this.name, '▶ Inventory started');
      }, 500);
    } catch (err) {
      log.error(this.name, `Failed to start inventory: ${err.message}`);
    }
  }

  /** Handle incoming data — accumulate into buffer, process complete messages */
  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 10) {
      const header = llrp.parseHeader(this.buffer);
      if (!header) break;

      if (this.buffer.length < header.totalLen) break; // wait for rest of message

      const msg = this.buffer.slice(0, header.totalLen);
      this.buffer = this.buffer.slice(header.totalLen);

      this._handleMessage(header.msgType, header.msgId, msg);
    }
  }

  /** Dispatch a complete LLRP message */
  _handleMessage(msgType, msgId, msg) {
    switch (msgType) {
      case llrp.MSG.READER_EVENT_NOTIFICATION:
        log.debug(this.name, 'Reader event notification received');
        break;

      case llrp.MSG.ADD_ROSPEC_RESPONSE:
        log.debug(this.name, 'ADD_ROSPEC_RESPONSE received');
        break;

      case llrp.MSG.ENABLE_ROSPEC_RESPONSE:
        log.debug(this.name, 'ENABLE_ROSPEC_RESPONSE received');
        break;

      case llrp.MSG.KEEPALIVE:
        // Respond to keepalive to stay connected
        this.socket.write(llrp.buildKeepaliveAck(msgId));
        log.debug(this.name, 'Keepalive ACK sent');
        break;

      case llrp.MSG.RO_ACCESS_REPORT:
        const tags = llrp.parseROAccessReport(msg);
        if (tags.length > 0) {
          log.debug(this.name, `Report: ${tags.length} tag(s)`);
          tags.forEach(tag => processTag(tag, this));
        }
        break;

      default:
        log.debug(this.name, `Unknown msg type ${msgType}`);
    }
  }

  /** Gracefully disconnect */
  destroy() {
    this.destroyed = true;
    this.connected = false;
    if (this.socket) this.socket.destroy();
    log.info(this.name, 'Disconnected');
  }
}

module.exports = RFIDReader;
