'use strict';

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_KEY;

if (!url || !key) {
  console.error('\n❌  Missing Supabase credentials in .env file');
  console.error('    SUPABASE_URL      =', url      ? '✓ set' : '✗ MISSING');
  console.error('    SUPABASE_SERVICE_KEY =', key   ? '✓ set' : '✗ MISSING');
  console.error('\n    Edit rfid-bridge/.env and fill in both values, then run npm start again.\n');
  process.exit(1);
}

const supabase = createClient(url, key);

module.exports = supabase;
