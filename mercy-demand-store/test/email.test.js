'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildLicenseEmail, buildTrialEmail } = require('../src/mailer');

// Confidential/internal terms must never leak into customer email.
const FORBIDDEN = [/nexus/i, /hses\s*v?2\.2/i, /zenodo/i, /crs/i, /lunar/i];

const SITE = 'https://mercysystems.com/mercy-demand';

test('license email contains the key, plan price, Mercy Demand branding, and escapes HTML', () => {
  const m = buildLicenseEmail({
    purchase: { plan: 'annual', seats: 1, agreement_version: '1.0', customer_name: '<b>X</b>' },
    licenses: [{ seat_index: 1, license_key: 'AAA-1' }],
    siteUrl: SITE, productVersion: '1.0.0',
  });
  assert.ok(m.subject.includes('Mercy Demand'));
  assert.ok(m.text.includes('AAA-1'));
  assert.ok(m.text.includes('$590/year'));
  assert.ok(m.text.includes('Mercy Demand'));
  assert.ok(m.html.includes('&lt;b&gt;X&lt;/b&gt;'));
  // Windows activation flow (no .deb / apt).
  assert.ok(/Enter license key/i.test(m.text));
  assert.ok(!/apt install|\.deb/i.test(m.text + m.html));
  assert.ok(m.text.includes(`${SITE}/download.html`));
});

test('all three plan labels and prices render', () => {
  const prices = { monthly: '$59/month', annual: '$590/year', perpetual: '$1,490' };
  for (const [plan, price] of Object.entries(prices)) {
    const m = buildLicenseEmail({ purchase: { plan, seats: 1 },
      licenses: [{ seat_index: 1, license_key: 'K' }], siteUrl: SITE, productVersion: '1.0.0' });
    assert.ok(m.text.includes(price), plan);
  }
});

test('trial email contains key, end date and Mercy Demand buy link', () => {
  const m = buildTrialEmail({ trial: { email: 'a@b.c', keygen_id: '11111111-2222-3333-4444-555555555555',
    license_key: 'TRIAL-1', expiry: '2026-11-04T12:00:00.000Z', agreement_version: '1.0' },
    siteUrl: SITE, productVersion: '1.0.0' });
  assert.ok(m.subject.includes('Mercy Demand'));
  assert.ok(m.text.includes('TRIAL-1'));
  assert.ok(m.text.includes('Wed, 04 Nov 2026 12:00 UTC'));
  assert.ok(m.text.includes(`${SITE}/buy?trial=11111111-2222-3333-4444-555555555555`));
});

test('emails carry the authorized-use statement', () => {
  const dir = path.join(__dirname, '..', 'templates');
  for (const f of ['license-email.html', 'license-email.txt', 'trial-email.html', 'trial-email.txt']) {
    const txt = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\s+/g, ' ');
    assert.ok(/authorized security testing only|authorized testing/i.test(txt), f);
  }
});

test('email templates contain no confidential/internal terms', () => {
  const dir = path.join(__dirname, '..', 'templates');
  for (const f of fs.readdirSync(dir)) {
    const txt = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const re of FORBIDDEN) assert.ok(!re.test(txt), `${f} matches ${re}`);
  }
});

test('every email shows the support address, privacy policy; purchase email links the manage page', () => {
  const lic = buildLicenseEmail({ purchase: { plan: 'monthly', seats: 1, agreement_version: '1.0' },
    licenses: [{ seat_index: 1, license_key: 'AAA-1' }], siteUrl: SITE, productVersion: '1.0.0' });
  const tri = buildTrialEmail({ trial: { email: 'a@b.c', keygen_id: '11111111-2222-3333-4444-555555555555',
    license_key: 'T-1', expiry: null, agreement_version: '1.0' }, siteUrl: SITE, productVersion: '1.0.0' });
  for (const m of [lic, tri]) {
    for (const body of [m.text, m.html]) {
      assert.ok(body.includes('danny@mercysystems.com'), 'support email');
      assert.ok(body.includes(`${SITE}/privacy.html`), 'privacy link');
    }
  }
  assert.ok(lic.text.includes(`${SITE}/manage.html`));
  assert.ok(lic.html.includes(`${SITE}/manage.html`));
  const custom = buildLicenseEmail({ purchase: { plan: 'perpetual', seats: 1 },
    licenses: [{ seat_index: 1, license_key: 'K' }], siteUrl: 'https://x.test/mercy-demand',
    productVersion: '1.0.0', supportEmail: 'help@x.test' });
  assert.ok(custom.text.includes('help@x.test') && !custom.text.includes('{{'));
});
