'use strict';

/**
 * Service cutoff after the end of February 2027.
 * From 2027-03-01 00:00:00+05:00 onward, all automated WhatsApp
 * replies, alerts, and outgoing messages stop regardless of which
 * WhatsApp number is connected.
 */
const CUTOFF_ISO = '2027-03-01T00:00:00+05:00';
const EXPIRES_AT = Date.parse(CUTOFF_ISO);

function isExpired(now = Date.now()) {
  return now >= EXPIRES_AT;
}

module.exports = {
  CUTOFF_ISO,
  EXPIRES_AT,
  isExpired,
};
