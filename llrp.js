/**
 * llrp.js — Lightweight LLRP protocol handler
 *
 * Implements just enough of the LLRP spec (ISO 24791 / EPCglobal) to:
 *  - Connect to a reader
 *  - Send ENABLE_ROSPEC to start inventory
 *  - Parse RO_ACCESS_REPORT to extract EPC tags
 *
 * Works with: Impinj, Zebra, Chainway, and any LLRP-compliant UHF reader
 */

'use strict';

// ── LLRP Message Type IDs ─────────────────────────────────────────────────────
const MSG = {
  KEEPALIVE:                   62,
  KEEPALIVE_ACK:               72,
  READER_EVENT_NOTIFICATION:   63,
  RO_ACCESS_REPORT:            61,
  ENABLE_ROSPEC:               24,
  ENABLE_ROSPEC_RESPONSE:      34,
  SET_READER_CONFIG:           3,
  SET_READER_CONFIG_RESPONSE:  13,
  ADD_ROSPEC:                  20,
  ADD_ROSPEC_RESPONSE:         30,
};

// ── LLRP Parameter Type IDs ───────────────────────────────────────────────────
const PARAM = {
  EPC_96:          13,
  EPC_DATA:        241,
  TAG_REPORT_DATA: 240,
  ANTENNA_ID:      1,
  PEAK_RSSI:       6,
  LAST_SEEN_UTC:   9,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Build a minimal LLRP message header (10 bytes) */
function buildHeader(msgType, msgId, payloadLength) {
  const totalLen = 10 + payloadLength;
  const buf = Buffer.alloc(10);
  buf.writeUInt16BE(msgType | 0x0400, 0); // version 1
  buf.writeUInt32BE(totalLen, 2);
  buf.writeUInt32BE(msgId, 6);
  return buf;
}

/** Build ENABLE_ROSPEC message */
function buildEnableROSpec(msgId, rospecId = 1) {
  const payload = Buffer.alloc(4);
  payload.writeUInt32BE(rospecId, 0);
  return Buffer.concat([buildHeader(MSG.ENABLE_ROSPEC, msgId, 4), payload]);
}

/** Build a minimal ADD_ROSPEC that does continuous inventory on all antennas */
function buildAddROSpec(msgId) {
  // This is a pre-built binary blob for a standard continuous inventory ROSpec
  // ROSpecID=1, Priority=0, CurrentState=DISABLED
  // ROBoundarySpec: Immediate start, No stop
  // AISpec: AllAntennas, C1G2 inventory
  const rospec = Buffer.from([
    // ROSpec parameter (type=177, len follows)
    0x00, 0xB1,       // type 177 = ROSpec
    0x00, 0x00, 0x00, 0x2E, // length 46
    0x00, 0x00, 0x00, 0x01, // ROSpecID = 1
    0x00,                   // Priority = 0
    0x00,                   // CurrentState = DISABLED
    // ROBoundarySpec (type=178)
    0x00, 0xB2,
    0x00, 0x00, 0x00, 0x0B, // length 11
    // ROSpecStartTrigger (type=179) - Immediate
    0x00, 0xB3, 0x00, 0x00, 0x00, 0x05, 0x00,
    // ROSpecStopTrigger (type=182) - None
    0x00, 0xB6, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00,
    // AISpec (type=183) - All antennas
    0x00, 0xB7,
    0x00, 0x00, 0x00, 0x1A, // length 26
    0x00, 0x01,             // AntennaCount = 1
    0x00, 0x00,             // AntennaID = 0 (all)
    // AISpecStopTrigger (type=184) - None
    0x00, 0xB8, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00,
    // InventoryParameterSpec (type=186)
    0x00, 0xBA, 0x00, 0x00, 0x00, 0x09,
    0x00, 0x01,             // InventoryParameterSpecID = 1
    0x01,                   // ProtocolID = EPC C1G2
    // ReportSpec (type=238)
    0x00, 0xEE,
    0x00, 0x00, 0x00, 0x0B, // length 11
    0x02,                   // N=0 means report after each inventory round
    0x00, 0x00,
    // TagReportContentSelector (type=239)
    0x00, 0xEF, 0x00, 0x00, 0x00, 0x06,
    0x50, 0x00,             // Enable EPC, Antenna, PeakRSSI, LastSeenTimestamp
  ]);

  const payload = rospec;
  return Buffer.concat([buildHeader(MSG.ADD_ROSPEC, msgId, payload.length), payload]);
}

/** Build KEEPALIVE_ACK */
function buildKeepaliveAck(msgId) {
  return buildHeader(MSG.KEEPALIVE_ACK, msgId, 0);
}

// ── Parser ────────────────────────────────────────────────────────────────────

/**
 * Parse an EPC-96 tag (12 bytes = 96 bits, hex string)
 */
function parseEPC96(buf, offset) {
  return buf.slice(offset, offset + 12).toString('hex').toUpperCase();
}

/**
 * Parse a variable-length EPC_DATA parameter
 */
function parseEPCData(buf, offset) {
  // param header: 2 type + 2 len
  const len   = buf.readUInt16BE(offset + 2);
  const bits  = buf.readUInt16BE(offset + 4);
  const bytes = Math.ceil(bits / 8);
  const epc   = buf.slice(offset + 6, offset + 6 + bytes).toString('hex').toUpperCase();
  return { epc, nextOffset: offset + len };
}

/**
 * Parse a TAG_REPORT_DATA parameter block, extract EPC + metadata
 */
function parseTagReport(buf, offset, endOffset) {
  let pos   = offset;
  let epc   = null;
  let rssi  = null;
  let antenna = null;
  let lastSeen = null;

  while (pos < endOffset) {
    if (pos + 4 > buf.length) break;

    const typeWord = buf.readUInt16BE(pos);
    const isTvParam = (typeWord & 0x8000) !== 0; // TV-encoded param

    if (isTvParam) {
      const tvType = typeWord & 0x3FF;
      if (tvType === PARAM.EPC_96) {
        // TV EPC-96: type(1) + 12 bytes EPC
        epc = buf.slice(pos + 1, pos + 13).toString('hex').toUpperCase();
        pos += 13;
      } else if (tvType === PARAM.ANTENNA_ID) {
        antenna = buf.readUInt16BE(pos + 1);
        pos += 3;
      } else if (tvType === PARAM.PEAK_RSSI) {
        rssi = buf.readInt8(pos + 1);
        pos += 2;
      } else if (tvType === PARAM.LAST_SEEN_UTC) {
        // 8 byte microsecond timestamp
        lastSeen = new Date(Number(buf.readBigUInt64BE(pos + 1)) / 1000);
        pos += 9;
      } else {
        // unknown TV param, skip 1 byte
        pos += 1;
      }
    } else {
      // TLV param
      if (pos + 4 > buf.length) break;
      const tlvType = typeWord & 0x3FF;
      const tlvLen  = buf.readUInt32BE(pos + 2);
      if (tlvLen < 4 || pos + tlvLen > buf.length) break;

      if (tlvType === PARAM.EPC_DATA) {
        const result = parseEPCData(buf, pos);
        epc = result.epc;
      }
      pos += tlvLen;
    }
  }

  return { epc, rssi, antenna, lastSeen: lastSeen || new Date() };
}

/**
 * Parse a full RO_ACCESS_REPORT message, return array of tag reads
 */
function parseROAccessReport(buf) {
  const tags = [];
  let pos = 10; // skip 10-byte message header

  while (pos + 8 < buf.length) {
    const typeWord = buf.readUInt16BE(pos);
    const paramType = typeWord & 0x3FF;

    if ((typeWord & 0x8000) !== 0) {
      // TV-encoded — shouldn't appear at top level, skip
      pos++;
      continue;
    }

    const paramLen = buf.readUInt32BE(pos + 2);
    if (paramLen < 4 || pos + paramLen > buf.length) break;

    if (paramType === PARAM.TAG_REPORT_DATA) {
      const tag = parseTagReport(buf, pos + 8, pos + paramLen);
      if (tag.epc) tags.push(tag);
    }

    pos += paramLen;
  }

  return tags;
}

/**
 * Parse raw LLRP message header from buffer
 * Returns { msgType, msgId, totalLen } or null if buffer too short
 */
function parseHeader(buf) {
  if (buf.length < 10) return null;
  const typeWord = buf.readUInt16BE(0);
  const msgType  = typeWord & 0x03FF;
  const totalLen = buf.readUInt32BE(2);
  const msgId    = buf.readUInt32BE(6);
  return { msgType, msgId, totalLen };
}

module.exports = {
  MSG,
  buildAddROSpec,
  buildEnableROSpec,
  buildKeepaliveAck,
  parseHeader,
  parseROAccessReport,
};
