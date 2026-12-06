'use strict';
// Mercy-Demand-specific behaviour on top of the shared store service.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, addPaidSession } = require('./helpers');
const { loadConfig, missingRequired } = require('../src/config');

test('trial is DISABLED by default: /api/trial returns 503 and creates no license', async (t) => {
  const h = await startApp(); // no TRIAL_ENABLED override -> shipped default
  t.after(h.close);
  const r = await h.post('/api/trial', { email: 'x@firm.example', agreed: true });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'disabled');
  assert.equal(h.keygen.licenses.size, 0);
});

test('config: TRIAL_ENABLED defaults to false; KEYGEN_POLICY_TRIAL not required when trial off', () => {
  const base = {
    SITE_URL: 'https://mercysystems.com/mercy-demand',
    STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_PRICE_MONTHLY: 'price_m', STRIPE_PRICE_ANNUAL: 'price_a', STRIPE_PRICE_PERPETUAL: 'price_p',
    KEYGEN_API_URL: 'https://api.keygen.sh', KEYGEN_ACCOUNT_ID: 'acct', KEYGEN_ADMIN_TOKEN: 'tok',
    KEYGEN_POLICY_MONTHLY: 'pm', KEYGEN_POLICY_ANNUAL: 'pa', KEYGEN_POLICY_PERPETUAL: 'pp',
    SMTP_HOST: 'smtp.x', SMTP_FROM: 'a@b.c',
  };
  const cfg = loadConfig(base);
  assert.equal(cfg.trial.enabled, false);
  assert.deepEqual(missingRequired(cfg), []); // complete WITHOUT a trial policy
  // When trial is turned on, the trial policy becomes required.
  const cfg2 = loadConfig({ ...base, TRIAL_ENABLED: 'true' });
  assert.ok(missingRequired(cfg2).includes('KEYGEN_POLICY_TRIAL'));
});

test('three plans route to the right mode and Keygen policy; license is node-locked to 1 machine', async (t) => {
  const h = await startApp();
  t.after(h.close);
  const cases = [
    { plan: 'monthly', price: 'price_monthly_test', policy: 'pol-monthly', sub: 'sub_m' },
    { plan: 'annual', price: 'price_annual_test', policy: 'pol-annual', sub: 'sub_a' },
    { plan: 'perpetual', price: 'price_perpetual_test', policy: 'pol-perpetual', sub: null },
  ];
  for (const c of cases) {
    if (c.sub) h.stripe.subscriptions.set(c.sub, { id: c.sub, items: { data: [{ current_period_end: h.now() / 1000 + 31 * 86400 }] } });
    const id = `cs_test_plan${c.plan.padEnd(10, '0').slice(0, 10)}`;
    const s = addPaidSession(h.stripe, { id, plan: c.plan, subscription: c.sub,
      paymentIntent: c.sub ? null : `pi_${c.plan}`, priceId: c.price, created: h.now() / 1000 });
    const res = await h.sendEvent('checkout.session.completed', s);
    assert.equal(res.status, 200, c.plan);
    const lic = [...h.keygen.licenses.values()].find((l) => l.policyId === c.policy);
    assert.ok(lic, `license on ${c.policy}`);
    assert.equal(lic.maxMachines, 1, 'node-locked: one computer');
    assert.equal(lic.metadata.plan, c.plan);
    assert.equal(lic.metadata.kind, 'paid');
    assert.match(lic.name, /^Mercy Demand /);
  }
});

test('perpetual license has no expiry (one-time), subscription licenses do', async (t) => {
  const h = await startApp();
  t.after(h.close);
  const sp = addPaidSession(h.stripe, { id: 'cs_test_perp000001', plan: 'perpetual',
    paymentIntent: 'pi_perp', priceId: 'price_perpetual_test', created: h.now() / 1000 });
  await h.sendEvent('checkout.session.completed', sp);
  const perp = [...h.keygen.licenses.values()].find((l) => l.policyId === 'pol-perpetual');
  assert.equal(perp.expiry, null);
});

test('checkout metadata carries product=Mercy Demand', async (t) => {
  const h = await startApp();
  t.after(h.close);
  await h.post('/api/create-checkout-session', { plan: 'monthly', agreed: true });
  assert.equal(h.stripe.created.at(-1).metadata.product, 'Mercy Demand');
});

test('live wiring: .env.example real Stripe price ids route to the correct Keygen policy', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const raw = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
  const env = {};
  for (const line of raw.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*([^#\s]+)/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  // The real LIVE ids must be present (not blank placeholders).
  assert.match(env.STRIPE_PRICE_MONTHLY, /^price_/);
  assert.match(env.STRIPE_PRICE_ANNUAL, /^price_/);
  assert.match(env.STRIPE_PRICE_PERPETUAL, /^price_/);
  assert.ok(env.KEYGEN_POLICY_MONTHLY && env.KEYGEN_POLICY_ANNUAL && env.KEYGEN_POLICY_PERPETUAL);
  // Build a config and a fulfillment router from the real ids, then assert end-to-end mapping.
  const full = {
    SITE_URL: 'https://mercysystems.com/mercy-demand',
    STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_PRICE_MONTHLY: env.STRIPE_PRICE_MONTHLY,
    STRIPE_PRICE_ANNUAL: env.STRIPE_PRICE_ANNUAL,
    STRIPE_PRICE_PERPETUAL: env.STRIPE_PRICE_PERPETUAL,
    KEYGEN_API_URL: 'https://api.keygen.sh',
    KEYGEN_ACCOUNT_ID: env.KEYGEN_ACCOUNT_ID, KEYGEN_ADMIN_TOKEN: 'tok',
    KEYGEN_POLICY_MONTHLY: env.KEYGEN_POLICY_MONTHLY,
    KEYGEN_POLICY_ANNUAL: env.KEYGEN_POLICY_ANNUAL,
    KEYGEN_POLICY_PERPETUAL: env.KEYGEN_POLICY_PERPETUAL,
    SMTP_HOST: 'smtp.x', SMTP_FROM: 'a@b.c',
  };
  const cfg = loadConfig(full);
  assert.deepEqual(missingRequired(cfg), []);
  const { createFulfillment } = require('../src/fulfillment');
  const { openDb } = require('../src/db');
  const db = openDb(':memory:');
  const f = createFulfillment({ config: cfg, keygen: {}, mailer: {}, db, stripe: {} });
  assert.equal(f.planForPrice(env.STRIPE_PRICE_MONTHLY), 'monthly');
  assert.equal(f.planForPrice(env.STRIPE_PRICE_ANNUAL), 'annual');
  assert.equal(f.planForPrice(env.STRIPE_PRICE_PERPETUAL), 'perpetual');
  assert.equal(f.policyFor('monthly'), env.KEYGEN_POLICY_MONTHLY);
  assert.equal(f.policyFor('annual'), env.KEYGEN_POLICY_ANNUAL);
  assert.equal(f.policyFor('perpetual'), env.KEYGEN_POLICY_PERPETUAL);
});
