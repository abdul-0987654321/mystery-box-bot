'use strict';

/**
 * Applies schema.sql. Safe to run as many times as you like -
 * everything in it is CREATE ... IF NOT EXISTS.
 *
 * This runs automatically every time the app boots, so there is no
 * separate step to forget. Render's free plan has no Shell tab, so a
 * manual migration command would not be runnable there anyway.
 *
 * It can also still be run on its own:  npm run migrate
 */

const fs = require('fs');
const path = require('path');
const { validate } = require('../config');
const { pool } = require('./pool');

async function applySchema() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
}

async function main() {
  // Only the database connection matters here. The Wati and OpenAI keys
  // are not needed to create tables, so they must not block this.
  validate({ only: ['DATABASE_URL'] });

  console.log('[migrate] applying schema...');
  await applySchema();
  console.log('[migrate] done.');
  await pool.end();
}

// Only run as a command when called directly, not when imported on boot.
if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] failed:', err.message);
    process.exit(1);
  });
}

module.exports = { applySchema };
