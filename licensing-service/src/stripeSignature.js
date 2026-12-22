'use strict';
const crypto = require('crypto');

class SignatureError extends Error {}

/**
 * Verify a Stripe "Stripe-Signature" header against the raw request body.
 * Signed payload is "<t>.<rawBody>", HMAC-SHA256 with the endpoint signing secret (whsec_...).
 */
function verifyStripeSignature(rawBody, header, secret, { toleranceSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!secret) throw new SignatureError('Webhook signing secret is not configured.');
  if (!header || typeof header !== 'string') throw new SignatureError('Missing Stripe-Signature header.');
  let timestamp = null;
  const v1 = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1') v1.push(v);
  }
  if (!timestamp || !/^\d+$/.test(timestamp)) throw new SignatureError('Stripe-Signature header has no valid timestamp.');
  if (v1.length === 0) throw new SignatureError('Stripe-Signature header has no v1 signature.');
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const match = v1.some((sig) => {
    if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), expectedBuf);
  });
  if (!match) throw new SignatureError('No signatures found matching the expected signature for payload.');
  if (toleranceSeconds > 0 && Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) {
    throw new SignatureError('Timestamp outside the tolerance zone.');
  }
  return true;
}

/** Build a Stripe-Signature header (used by tests / the end-to-end harness). */
function signStripePayload(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

module.exports = { verifyStripeSignature, signStripePayload, SignatureError };
