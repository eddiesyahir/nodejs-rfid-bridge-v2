# RFID WMS Bridge

Connects your physical RFID readers to the RFID WMS system via LLRP over TCP.

```
RFID Reader ──TCP:5084──▶ Bridge (Node.js) ──HTTPS──▶ Supabase ──▶ WMS Dashboard
```

## Requirements

- Node.js 18+
- RFID reader that supports LLRP (Impinj, Zebra, Chainway, etc.)
- Reader and bridge on the same local network

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
```

Edit `.env`:
```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_KEY=your-service-role-key    # NOT anon key - use service role
ORG_ID=your-org-id

# Optional: hardcode readers here OR configure them in the WMS Settings page
READERS=Gate A|192.168.1.100|5084|fac-001|KL Main HQ
```

> **Supabase Service Key**: Go to Supabase → Settings → API → service_role key

### 3. Run the SQL in Supabase SQL Editor
```sql
-- Asset movements table (auto-created by bridge, but you can run manually)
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
```

### 4. Start the bridge
```bash
npm start
```

You should see:
```
  ╔═══════════════════════════════════════╗
  ║   RFID WMS BRIDGE  v1.0               ║
  ║   LLRP → Supabase                     ║
  ╚═══════════════════════════════════════╝

[2026-03-04 10:00:00] INFO  [BRIDGE] Health check server running at http://localhost:3500/health
[2026-03-04 10:00:00] INFO  [BRIDGE] Found 2 reader(s) in settings
[2026-03-04 10:00:00] INFO  [Gate A] Connecting to 192.168.1.100:5084…
[2026-03-04 10:00:00] INFO  [Gate A] ✓ Connected
[2026-03-04 10:00:00] INFO  [Gate A] ▶ Inventory started
[2026-03-04 10:00:01] INFO  [Gate A] TAG  EPC=E28011606000020000000001  RSSI=-62dBm  ANT=1
[2026-03-04 10:00:01] INFO  [Gate A] UPDATED asset "Dell Laptop #1" → facility "KL Main HQ"
```

## How it works

1. **Bridge connects** to each reader via TCP on port 5084 (LLRP default)
2. **Sends ADD_ROSPEC + ENABLE_ROSPEC** to start continuous inventory
3. **Reader sends RO_ACCESS_REPORT** messages with EPC tag data
4. **Bridge looks up** the EPC in Supabase `assets` table
5. **Updates asset**: `last_seen`, `current_facility`, `status`
6. **Logs movement** to `asset_movements` if the facility changed
7. **Auto-reconnects** if the reader drops connection
8. **Debounces** — same tag read within 30s is ignored

## Reader configuration

### Option A — via WMS Settings page (recommended)
Go to Settings → RFID Readers → Add Reader. The bridge picks up changes **live** via Supabase real-time.

### Option B — via .env file
```env
# Format: NAME|IP|PORT|FACILITY_ID|FACILITY_NAME
READERS=Gate A|192.168.1.100|5084|fac-001|KL HQ,Gate B|192.168.1.101|5084|fac-001|KL HQ
```

## Health check
```bash
curl http://localhost:3500/health
```
Returns JSON with connection status of all readers.

## Run as a service (Linux / VPS)

Create `/etc/systemd/system/rfid-bridge.service`:
```ini
[Unit]
Description=RFID WMS Bridge
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/rfid-bridge
ExecStart=/usr/bin/node index.js
Restart=always
RestartSec=5
EnvironmentFile=/home/ubuntu/rfid-bridge/.env

[Install]
WantedBy=multi-user.target
```

Then:
```bash
sudo systemctl enable rfid-bridge
sudo systemctl start rfid-bridge
sudo systemctl status rfid-bridge
```

## Supported readers
- ✅ Impinj Speedway R420, R220, R120
- ✅ Zebra FX7500, FX9600
- ✅ Chainway R1, R4
- ✅ Any reader supporting LLRP (EPC Gen2 / ISO 18000-6C)

## EPC tag format
Ensure your RFID tags have the EPC programmed to match the `epc` field in your assets table.
EPC format: `E28011606000020000000001` (24 hex characters = 96-bit EPC)
