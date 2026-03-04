'use strict';

/**
 * RFID WMS Bridge — index.js
 *
 * Loads RFID reader configuration from Supabase (same config saved in Settings page),
 * opens LLRP TCP connections to each reader, processes tag reads in real time,
 * and writes asset updates + movements back to Supabase.
 *
 * Usage:
 *   cp .env.example .env   # fill in your values
 *   npm install
 *   npm start
 */

require('dotenv').config();
const http       = require('http');
const supabase   = require('./supabase');
const RFIDReader = require('./reader');
const log        = require('./logger');

// ── Validate env ──────────────────────────────────────────────────────────────
const REQUIRED = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'ORG_ID'];
for (const key of REQUIRED) {
  if (!process.env[key]) {
    console.error(`❌ Missing required env var: ${key}`);
    console.error('   Copy .env.example to .env and fill in your values.');
    process.exit(1);
  }
}

const ORG_ID = process.env.ORG_ID;
const PORT   = parseInt(process.env.PORT || '3500', 10);

// ── Reader registry ───────────────────────────────────────────────────────────
const activeReaders = new Map(); // ip:port → RFIDReader instance

// ── Load reader config from Supabase ─────────────────────────────────────────
async function loadReadersFromSupabase() {
  log.info('BRIDGE', 'Loading reader config from Supabase…');

  const { data: settings, error } = await supabase
    .from('settings')
    .select('rfid_readers')
    .eq('org_id', ORG_ID)
    .maybeSingle();

  if (error) {
    log.warn('BRIDGE', `Could not load settings from Supabase: ${error.message}`);
    return [];
  }

  const readers = settings?.rfid_readers || [];
  log.info('BRIDGE', `Found ${readers.length} reader(s) in settings`);
  return readers;
}

// ── Also support .env READERS= fallback ──────────────────────────────────────
function loadReadersFromEnv() {
  const raw = process.env.READERS || '';
  if (!raw.trim()) return [];

  return raw.split(',').map(entry => {
    const [name, ip, port, facilityId, facilityName] = entry.split('|');
    return { name, ip, port: port || '5084', facilityId, facilityName };
  }).filter(r => r.name && r.ip);
}

// ── Start a reader ────────────────────────────────────────────────────────────
function startReader(config) {
  const key = `${config.ip}:${config.port || 5084}`;
  if (activeReaders.has(key)) return; // already running

  if (!config.ip) {
    log.warn('BRIDGE', `Reader "${config.name}" has no IP — skipping`);
    return;
  }

  const reader = new RFIDReader({
    name:         config.name         || config.ip,
    ip:           config.ip,
    port:         config.port         || 5084,
    facilityId:   config.facilityId   || config.facility_id,
    facilityName: config.facilityName || config.facility_name || 'Unknown',
    orgId:        ORG_ID,
  });

  activeReaders.set(key, reader);
  reader.connect();
}

// ── Health check HTTP server ───────────────────────────────────────────────────
function startHealthServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      const status = {
        status:   'ok',
        uptime:   Math.floor(process.uptime()),
        readers:  [...activeReaders.entries()].map(([key, r]) => ({
          key,
          name:      r.name,
          ip:        r.ip,
          port:      r.port,
          facility:  r.facilityName,
          connected: r.connected,
        })),
        timestamp: new Date().toISOString(),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status, null, 2));
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  server.listen(PORT, () => {
    log.info('BRIDGE', `Health check server running at http://localhost:${PORT}/health`);
  });
}

// ── Subscribe to real-time settings changes ───────────────────────────────────
function subscribeToSettingsChanges() {
  supabase
    .channel('settings-changes')
    .on('postgres_changes', {
      event: 'UPDATE', schema: 'public', table: 'settings',
      filter: `org_id=eq.${ORG_ID}`,
    }, payload => {
      log.info('BRIDGE', 'Settings updated — reloading reader config…');
      const readers = payload.new?.rfid_readers || [];
      readers.forEach(startReader);
    })
    .subscribe();

  log.info('BRIDGE', 'Subscribed to real-time settings changes');
}

// ── SQL migration helper ──────────────────────────────────────────────────────
async function ensureTablesExist() {
  // Create asset_movements table if it doesn't exist
  const { error } = await supabase.rpc('exec_sql', {
    sql: `
      create table if not exists asset_movements (
        id               text primary key default gen_random_uuid()::text,
        asset_id         text,
        asset_name       text,
        epc              text,
        from_facility    text,
        to_facility      text,
        to_facility_name text,
        reader_name      text,
        antenna_port     integer,
        rssi             integer,
        org_id           text,
        detected_at      timestamptz default now()
      );

      create table if not exists unknown_tags (
        id           text primary key default gen_random_uuid()::text,
        epc          text,
        org_id       text,
        facility_id  text,
        read_count   integer default 1,
        last_seen_at timestamptz default now(),
        unique(epc, org_id)
      );
    `
  });

  if (error) {
    // RPC might not exist — that's fine, tables may already exist
    log.debug('BRIDGE', 'Table creation skipped (may already exist)');
  } else {
    log.info('BRIDGE', 'Database tables verified');
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('');
  console.log('  ╔═══════════════════════════════════════╗');
  console.log('  ║   RFID WMS BRIDGE  v1.0               ║');
  console.log('  ║   LLRP → Supabase                     ║');
  console.log('  ╚═══════════════════════════════════════╝');
  console.log('');

  // Start health server
  startHealthServer();

  // Ensure DB tables exist
  await ensureTablesExist();

  // Load readers from Supabase settings first, fall back to .env
  let readers = await loadReadersFromSupabase();
  if (readers.length === 0) {
    log.info('BRIDGE', 'Falling back to .env READERS config…');
    readers = loadReadersFromEnv();
  }

  if (readers.length === 0) {
    log.warn('BRIDGE', 'No readers configured. Add readers in the WMS Settings page or set READERS= in .env');
    log.warn('BRIDGE', 'Bridge will keep running and retry when settings change…');
  }

  // Start all configured readers
  readers.forEach(startReader);

  // Subscribe to live settings changes so new readers auto-connect
  subscribeToSettingsChanges();

  // Graceful shutdown
  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
}

function shutdown() {
  log.info('BRIDGE', 'Shutting down…');
  for (const reader of activeReaders.values()) reader.destroy();
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
