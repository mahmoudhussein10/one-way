import { createHmac } from 'node:crypto';

// Phone lookup for duplicate detection (see docs/SCHEMA_CONTRACT.md).
// The normalized Egyptian mobile is never stored or compared in plaintext:
// only an HMAC-SHA256 digest keyed with the dedicated PHONE_LOOKUP_SECRET.
// A plain unsalted hash must never be used — it would let anyone with the
// table test arbitrary phone numbers offline.

export function normalizePhone(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\s()-]/g, '');
  const normalized = cleaned.replace(/^\+?20/, '').replace(/^0/, '');
  return /^1[0125]\d{8}$/.test(normalized) ? normalized : '';
}

export function phoneHash(normalized, secret) {
  if (!normalized || !secret) throw new Error('phoneHash requires a normalized phone and a lookup secret.');
  return createHmac('sha256', secret).update(`phone:${normalized}`).digest('hex');
}

export function phoneLookupHash(raw, secret) {
  const normalized = normalizePhone(raw);
  if (!normalized) return '';
  return phoneHash(normalized, secret);
}
