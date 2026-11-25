'use strict';

/**
 * Prints the phone numbers on the WhatsApp Business Account, so the
 * Phone Number ID never has to be hunted for in the Meta dashboard.
 *
 *   npm run whoami
 *
 * Needs only META_ACCESS_TOKEN and META_WABA_ID to be set.
 */

const { config } = require('../config');
const wa = require('../meta/client');

async function main() {
  const missing = [
    !config.meta.accessToken && 'META_ACCESS_TOKEN',
    !config.meta.wabaId && 'META_WABA_ID',
  ].filter(Boolean);

  if (missing.length) {
    console.error('\nSet these first: ' + missing.join(', ') + '\n');
    process.exit(1);
  }

  const res = await wa.listPhoneNumbers(config.meta.wabaId);

  if (!res.ok) {
    console.error('\nCould not read the account: ' + res.error);
    console.error('\nUsual causes:');
    console.error('  - the token is temporary and has expired');
    console.error('  - the token is missing whatsapp_business_management');
    console.error('  - the WABA ID belongs to a different business\n');
    process.exit(1);
  }

  if (!res.data.length) {
    console.log('\nNo phone numbers found on this WhatsApp Business Account.\n');
    return;
  }

  console.log('\n  Phone numbers on this account:\n');
  res.data.forEach((n) => {
    console.log(`   ${n.display_phone_number}  ${n.verified_name || ''}`);
    console.log(`   META_PHONE_NUMBER_ID=${n.id}`);
    if (n.quality_rating) console.log(`   quality: ${n.quality_rating}`);
    console.log('');
  });
}

main().catch((err) => {
  console.error('whoami failed:', err.message);
  process.exit(1);
});
