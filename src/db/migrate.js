'use strict';

/**
 * Applies schema.sql. Safe to run as many times as you like -
 * everything in it is CREATE ... IF NOT EXISTS.
 *
 *   npm run migrate
 */

const fs = require('fs');
const path = require('path');
const { validate } = require('../config');
const { pool } = require('./pool');

async function main() {
  validate();

  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  console.log('[migrate] applying schema...');
  await pool.query(sql);
  console.log('[migrate] done.');
  await pool.end();
}

main().catch((err) => {
  console.error('[migrate] failed:', err.message);
  process.exit(1);
});
