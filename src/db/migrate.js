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
  // Only the database connection matters here. The Wati and OpenAI keys
  // are not needed to create tables, so they must not block this.
  validate({ only: ['DATABASE_URL'] });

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
