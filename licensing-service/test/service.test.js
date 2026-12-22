'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');
const { verifyStripeSignature, signStripePayload } = require('../src/stripeSignature');
const { createApp } = require('../src/server');
const { buildLicenseEmail } = require('../src/mailer');

const SECRET = 'whsec_unit_test_secret';

function fakeKeygen() {
  const licenses = [];
  let n = 0;
  return {
    licenses,
    async createLicense({ policyId, name, metadata }) {
      const lic = { id: 'lic_' + (++n), key: 'KEY-' + n, policyId, name, expiry: '2027-01-21T00:00:00Z', suspended: false, status: 'ACTIVE', metadata: { ...metadata } };
      licenses.push(lic);
      return { ...lic };
    },
    async findLicensesByMetadata(meta) {
      return licenses.filter((l) => Object.entries(meta).every(([k, v]) => l.metadata[k] === v)).map((l) => ({ ...l, metadata: { ...l.metadata } }));
    },
    async getLicense(id) { const l = licenses.find((x) => x.id === id); return l ? { ...l } : null; },
    async updateMetadata(id, metadata) { const l = licenses.find((x) => x.id === id); l.metadata = { ...metadata }; return { ...l }; },
    async renew(id) { const l = licenses.find((x) => x.id === id); l.expiry = new Date(Date.parse(l.expiry) + 30 * 86400e3).toISOString(); return { ...l, metadata: { ...l.metadata } }; },
    async suspend(id) { const l = licenses.find((x) => x.id === id); l.suspended = true; l.status = 'SUSPENDED'; return { ...l, metadata: { ...l.metadata } }; },
  };
}

async function startServer() {
  const sink = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lic-')), 'sink.jsonl');
  const config = loadConfig({ STRIPE_WEBHOOK_SECRET: SECRET, EMAIL_MODE: 'sink', EMAIL_SINK_FILE: sink, STRIPE_TEST_PRICE_SUITE_MONTHLY: 'price_test_suite_monthly' });
  const keygen = fakeKeygen();
  const { server } = createApp({ config, keygen, stripeApi: { enabled: false }, log: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => server.listen(0, r));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/licensing/stripe-webhook';
  async function post(event, { secret = SECRET, header } = {}) {
    const body = JSON.stringify(event);
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header ?? signStripePayload(body, secret) }, body });
    return { status: res.status, json: await res.json() };
  }
  return { server, post, keygen, sink, config };
}

function checkoutEvent(id, price, extra = {}) {
  return {
    id: 'evt_' + id, type: 'checkout.session.completed', livemode: false,
    data: { object: { id: 'cs_' + id, object: 'checkout.session', mode: 'subscription', payment_status: 'paid',
      subscription: 'sub_' + id, customer: 'cus_' + id, customer_details: { email: 'buyer@example.com', name: 'Test Buyer' },
      line_items: { data: [{ price: { id: price } }] }, livemode: false, ...extra } },
  };
}

test('signature verification accepts valid, rejects tampered/old/missing', () => {
  const body = '{"a":1}';
  const h = signStripePayload(body, SECRET);
  assert.equal(verifyStripeSignature(body, h, SECRET), true);
  assert.throws(() => verifyStripeSignature('{"a":2}', h, SECRET));
  assert.throws(() => verifyStripeSignature(body, h, 'whsec_other'));
  assert.throws(() => verifyStripeSignature(body, signStripePayload(body, SECRET, 1000), SECRET));
  assert.throws(() => verifyStripeSignature(body, undefined, SECRET));
});

test('plan mapping covers live and test price IDs', () => {
  const c = loadConfig({ STRIPE_TEST_PRICE_DEEPSCAN_ANNUAL: 'price_test_da' });
  assert.equal(c.priceToPlan.get('price_1UpViyBfrlpQFrU7EGHw4wOX'), 'deepscan_monthly');
  assert.equal(c.priceToPlan.get('price_1UpVj2BfrlpQFrU7iGyvZjHB'), 'suite_annual');
  assert.equal(c.priceToPlan.get('price_test_da'), 'deepscan_annual');
  assert.equal(c.linkToPlan.get('plink_1UpVj9BfrlpQFrU7T0vS0HkO'), 'suite_monthly');
});

test('webhook rejects bad signature with 400 and creates nothing', async () => {
  const s = await startServer();
  try {
    const r = await s.post(checkoutEvent('bad', 'price_1UpViyBfrlpQFrU7EGHw4wOX'), { secret: 'whsec_wrong' });
    assert.equal(r.status, 400);
    assert.equal(s.keygen.licenses.length, 0);
  } finally { s.server.close(); }
});

test('checkout mints once, duplicate replay is idempotent, email payload captured in sink', async () => {
  const s = await startServer();
  try {
    const ev = checkoutEvent('1', 'price_test_suite_monthly');
    const r1 = await s.post(ev);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.action, 'license_created');
    assert.equal(r1.json.policy_id, 'f4368543-5a0e-42e8-9c2c-38fcaac8c9b3');
    const r2 = await s.post(ev);
    assert.equal(r2.json.action, 'duplicate_ignored');
    assert.equal(s.keygen.licenses.length, 1);
    const lines = fs.readFileSync(s.sink, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].payload.to[0].email, 'buyer@example.com');
    assert.equal(lines[0].payload.sender.email, 'danny@mercysystems.com');
    assert.ok(lines[0].payload.textContent.includes(r1.json.license_key));
    assert.ok(lines[0].payload.textContent.includes('mercy-verify license activate ' + r1.json.license_key));
  } finally { s.server.close(); }
});

test('renewal extends expiry once per invoice; cancellation suspends', async () => {
  const s = await startServer();
  try {
    await s.post(checkoutEvent('2', 'price_1UpVizBfrlpQFrU7UZ4Lh6dz'));
    const before = s.keygen.licenses[0].expiry;
    const inv = { id: 'evt_inv', type: 'invoice.payment_succeeded', data: { object: { id: 'in_2', billing_reason: 'subscription_cycle', subscription: 'sub_2', lines: { data: [{ price: { id: 'price_1UpVizBfrlpQFrU7UZ4Lh6dz' } }] } } } };
    const r = await s.post(inv);
    assert.equal(r.json.licenses[0].action, 'renewed');
    assert.ok(Date.parse(s.keygen.licenses[0].expiry) > Date.parse(before));
    const again = await s.post(inv);
    assert.equal(again.json.licenses[0].action, 'duplicate_ignored');
    const first = await s.post({ id: 'evt_first', type: 'invoice.payment_succeeded', data: { object: { id: 'in_1', billing_reason: 'subscription_create', subscription: 'sub_2' } } });
    assert.equal(first.json.handled, false);
    const c = await s.post({ id: 'evt_del', type: 'customer.subscription.deleted', data: { object: { id: 'sub_2' } } });
    assert.equal(c.json.licenses[0].action, 'suspended');
    assert.equal(s.keygen.licenses[0].status, 'SUSPENDED');
  } finally { s.server.close(); }
});

test('unrelated checkout (other product) is ignored', async () => {
  const s = await startServer();
  try {
    const r = await s.post(checkoutEvent('x', 'price_some_other_product'));
    assert.equal(r.status, 200);
    assert.equal(r.json.handled, false);
    assert.equal(s.keygen.licenses.length, 0);
  } finally { s.server.close(); }
});

test('email mentions plan and desktop activation', () => {
  const c = loadConfig({});
  const e = buildLicenseEmail({ plan: c.plans.deepscan_monthly, licenseKey: 'ABC', customerName: 'Ann', downloadUrl: 'https://mercysystems.com/#downloads', supportEmail: 'danny@mercysystems.com' });
  assert.ok(e.subject.includes('DeepScan Monthly'));
  assert.ok(e.text.includes('mercy-verify license activate ABC'));
  assert.ok(e.html.includes('desktop app'));
});

test('mailer auto-selects smtp when SMTP env vars are set and sends via transport', async () => {
  const cfg = loadConfig({
    SMTP_HOST: 'smtp-relay.brevo.com',
    SMTP_PORT: '2525',
    SMTP_SECURE: 'false',
    SMTP_USER: 'user@smtp-brevo.com',
    SMTP_PASS: 'test-pass',
    SMTP_FROM: 'Mercy Systems <licenses@mercysystems.com>',
    SMTP_REPLY_TO: 'danny@mercysystems.com',
  });
  assert.equal(cfg.email.mode, 'smtp');
  assert.equal(cfg.email.smtp.host, 'smtp-relay.brevo.com');
  assert.equal(cfg.email.smtp.port, 2525);
  assert.equal(cfg.email.smtp.secure, false);

  const sent = [];
  const fakeTransport = {
    async sendMail(msg) {
      sent.push(msg);
      return { messageId: '<smtp-test-1@mercysystems.com>' };
    },
  };
  const { createMailer, buildLicenseEmail } = require('../src/mailer');
  const mailer = createMailer(cfg, { smtpTransport: fakeTransport, log: { info() {} } });
  const email = buildLicenseEmail({
    plan: cfg.plans.suite_monthly,
    licenseKey: 'TEST-KEY-1234',
    customerName: 'Ada Lovelace',
    downloadUrl: cfg.email.downloadUrl,
    supportEmail: cfg.email.supportEmail,
  });
  const res = await mailer.send({ to: 'ada@example.com', toName: 'Ada Lovelace', email });
  assert.equal(res.delivered, true);
  assert.equal(res.mode, 'smtp');
  assert.equal(res.messageId, '<smtp-test-1@mercysystems.com>');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, 'Mercy Systems <licenses@mercysystems.com>');
  assert.equal(sent[0].replyTo, 'danny@mercysystems.com');
  assert.match(sent[0].to, /ada@example\.com/);
  assert.match(sent[0].text, /TEST-KEY-1234/);
});
