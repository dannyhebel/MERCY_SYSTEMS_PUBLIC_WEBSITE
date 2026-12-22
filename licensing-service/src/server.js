'use strict';
const http = require('http');
const { loadConfig } = require('./config');
const { verifyStripeSignature } = require('./stripeSignature');
const { createKeygenClient } = require('./keygen');
const { createStripeApi } = require('./stripeApi');
const { createMailer, buildLicenseEmail } = require('./mailer');
const { createFulfillment } = require('./fulfillment');

const MAX_BODY = 1024 * 1024;

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function createApp({ config = loadConfig(), keygen, stripeApi, mailer, log = console } = {}) {
  keygen = keygen || createKeygenClient(config.keygen);
  stripeApi = stripeApi || createStripeApi(config.stripe);
  const baseMailer = mailer || createMailer(config, { log });
  baseMailer.buildEmail = baseMailer.buildEmail || ((args) => buildLicenseEmail({
    ...args, downloadUrl: config.email.downloadUrl, supportEmail: config.email.supportEmail,
  }));
  const fulfillment = createFulfillment({ config, keygen, stripeApi, mailer: baseMailer, log });

  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && (url === '/health' || url === '/api/licensing/health')) {
      return send(res, 200, { ok: true, service: 'mercy-deepscan-licensing', email_mode: config.email.mode });
    }
    const webhookPaths = ['/api/licensing/stripe-webhook', '/api/stripe-webhook', '/stripe-webhook'];
    if (req.method === 'POST' && webhookPaths.includes(url)) {
      let raw;
      try { raw = await readRaw(req); } catch (e) { return send(res, e.status || 400, { error: e.message }); }
      let event;
      try {
        verifyStripeSignature(raw, req.headers['stripe-signature'], config.stripe.webhookSecret, {
          toleranceSeconds: config.stripe.toleranceSeconds,
        });
        event = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        log.warn?.(`[webhook] rejected: ${err.message}`);
        return send(res, 400, { error: `Webhook signature verification failed: ${err.message}` });
      }
      try {
        const result = await fulfillment.handleEvent(event);
        log.info?.(`[webhook] ${event.type} ${event.id}: ${JSON.stringify({ ...result, license_key: result.license_key ? '[redacted]' : undefined })}`);
        return send(res, 200, { received: true, type: event.type, ...result });
      } catch (err) {
        log.error?.(`[webhook] ${event.type} ${event.id} failed: ${err.message}`);
        // 500 makes Stripe retry the delivery later.
        return send(res, 500, { error: 'Webhook processing failed' });
      }
    }
    return send(res, 404, { error: 'Not found' });
  });
  return { server, fulfillment, config };
}

if (require.main === module) {
  const config = loadConfig();
  if (!config.stripe.webhookSecret) console.warn('[startup] STRIPE_WEBHOOK_SECRET is not set; all webhooks will be rejected.');
  if (!config.keygen.adminToken) console.warn('[startup] KEYGEN_ADMIN_TOKEN is not set.');
  const { server } = createApp({ config });
  server.listen(config.port, () => console.log(`mercy-deepscan-licensing listening on port ${config.port} (email mode: ${config.email.mode})`));
}

module.exports = { createApp };
