'use strict';

/**
 * tag-processor.js
 *
 * When a tag read comes in from a reader:
 *  1. Look up the EPC in the assets table
 *  2. Update asset: last_seen, current_facility, status
 *  3. Log to asset_movements table
 *  4. Debounce — same EPC read within 30s is ignored to avoid spam
 */

const supabase = require('./supabase');
const log      = require('./logger');

// Debounce cache: epc → last processed timestamp
const lastSeen = new Map();
const DEBOUNCE_MS = 30_000; // ignore same tag if seen within 30 seconds

async function processTag({ epc, rssi, antenna, lastSeen: readTime }, reader) {
  if (!epc) return;

  // ── Debounce ────────────────────────────────────────────────────────────────
  const now     = Date.now();
  const lastMs  = lastSeen.get(epc);
  if (lastMs && now - lastMs < DEBOUNCE_MS) {
    log.debug(reader.name, `SKIP (debounce) EPC=${epc}`);
    return;
  }
  lastSeen.set(epc, now);

  log.info(reader.name, `TAG  EPC=${epc}  RSSI=${rssi ?? 'n/a'}dBm  ANT=${antenna ?? '?'}`);

  try {
    // ── 1. Look up asset by EPC ─────────────────────────────────────────────
    const { data: asset, error: lookupErr } = await supabase
      .from('assets')
      .select('id, name, status, current_facility, org_id')
      .eq('epc', epc)
      .eq('org_id', reader.orgId)
      .maybeSingle();

    if (lookupErr) {
      log.error(reader.name, `DB lookup error: ${lookupErr.message}`);
      return;
    }

    if (!asset) {
      log.warn(reader.name, `UNKNOWN EPC=${epc} — tag not registered in system`);

      // Log unknown tag to a separate table for review
      await supabase.from('unknown_tags').upsert({
        epc,
        org_id:       reader.orgId,
        facility_id:  reader.facilityId,
        last_seen_at: new Date().toISOString(),
        read_count:   1,
      }, {
        onConflict:   'epc,org_id',
        ignoreDuplicates: false,
      });
      return;
    }

    const isSameFacility = asset.current_facility === reader.facilityId;
    const seenAt         = new Date().toISOString();

    // ── 2. Update asset ──────────────────────────────────────────────────────
    const assetUpdate = {
      last_seen:             seenAt,
      current_facility:      reader.facilityId,
      current_facility_name: reader.facilityName,
      updated_at:            seenAt,
    };

    // Only update status if asset is Available or was in transit
    if (['Available', 'In Transit'].includes(asset.status)) {
      assetUpdate.status = 'Available';
    }

    const { error: updateErr } = await supabase
      .from('assets')
      .update(assetUpdate)
      .eq('id', asset.id);

    if (updateErr) {
      log.error(reader.name, `Asset update error: ${updateErr.message}`);
      return;
    }

    log.info(reader.name, `UPDATED asset "${asset.name}" → facility "${reader.facilityName}"`);

    // ── 3. Log movement (only if facility changed) ───────────────────────────
    if (!isSameFacility) {
      const { error: moveErr } = await supabase.from('asset_movements').insert([{
        asset_id:        asset.id,
        asset_name:      asset.name,
        epc,
        from_facility:   asset.current_facility,
        to_facility:     reader.facilityId,
        to_facility_name:reader.facilityName,
        reader_name:     reader.name,
        antenna_port:    antenna,
        rssi,
        org_id:          reader.orgId,
        detected_at:     seenAt,
      }]);
      if (moveErr) log.warn(reader.name, `Movement log error: ${moveErr.message}`);
      else log.info(reader.name, `MOVEMENT logged for "${asset.name}"`);
    }

  } catch (err) {
    log.error(reader.name, `Unhandled error: ${err.message}`);
  }
}

// Clear debounce cache periodically to avoid memory leak
setInterval(() => {
  const cutoff = Date.now() - DEBOUNCE_MS * 2;
  for (const [epc, ts] of lastSeen.entries()) {
    if (ts < cutoff) lastSeen.delete(epc);
  }
}, 60_000);

module.exports = { processTag };
