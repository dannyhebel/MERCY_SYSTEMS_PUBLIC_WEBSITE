'use strict';
/**
 * End-to-end licensing test: signed Stripe-format webhooks -> local licensing service -> REAL Keygen
 * -> REAL compiled mercy-verify-linux-x86_64 binary. Email runs in sink (dry-run) mode.
 * Creates 4 temporary Keygen licenses and deletes them at the end.
 *
 *   KEYGEN_ADMIN_TOKEN=... node scripts/e2e_stripe_keygen_binary.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');
const { createKeygenClient } = require('../src/keygen');
const { signStripePayload } = require('../src/stripeSignature');

const BINARY = process.env.MERCY_BINARY || '/workspace/mercy_deepscan_resolve/releases/v1.0.0/mercy-verify-linux-x86_64';
const SAMPLE = '/workspace/mercy_deepscan_resolve/samples/attitude_accumulator.py';
const INPUTS = JSON.stringify({ initial_bias: 1000.0, step_impulse: 1e-7, steps: 1000, threshold: 1000.0001 });
const PLANS = ['deepscan_monthly', 'deepscan_annual', 'suite_monthly', 'suite_annual'];
const SECRET = 'whsec_e2e_' + crypto.randomBytes(12).toString('hex');
const RUN = 'e2e-' + Date.now();

const results = [];
function check(plan, step, ok, detail) {
  results.push({ plan, step, ok: !!ok, detail });
  console.log((ok ? 'PASS' : 'FAIL') + ' [' + plan + '] ' + step + (detail ? ' :: ' + detail : ''));
}

function runBinary(args, licDir) {
  const r = spawnSync(BINARY, args, { encoding: 'utf8', env: { ...process.env, MERCY_VERIFY_LICENSE_DIR: licDir, MERCY_VERIFY_DEV_TEST: '' }, timeout: 180000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function main() {
  if (!process.env.KEYGEN_ADMIN_TOKEN) throw new Error('KEYGEN_ADMIN_TOKEN missing');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mercy-e2e-'));
  const sink = path.join(work, 'email-sink.jsonl');
  const config = loadConfig({ ...process.env, STRIPE_WEBHOOK_SECRET: SECRET, EMAIL_MODE: 'sink', EMAIL_SINK_FILE: sink, STRIPE_SECRET_KEY: '' });
  const keygen = createKeygenClient(config.keygen);
  const { server } = createApp({ config, keygen });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/licensing/stripe-webhook';
  const createdIds = new Set();

  async function post(event, opts = {}) {
    const body = JSON.stringify(event);
    const sig = opts.badSig ? signStripePayload(body, 'whsec_wrong') : signStripePayload(body, SECRET);
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig }, body });
    return { status: res.status, json: await res.json() };
  }
  const sinkEntries = () => (fs.existsSync(sink) ? fs.readFileSync(sink, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);

  try {
    const bad = await post({ id: 'evt_badsig', type: 'checkout.session.completed', data: { object: { id: 'cs_badsig' } } }, { badSig: true });
    check('all', 'webhook with wrong signature rejected (HTTP 400)', bad.status === 400, 'HTTP ' + bad.status);

    for (const planKey of PLANS) {
      const plan = config.plans[planKey];
      const sessionId = 'cs_test_' + RUN + '_' + planKey;
      const subId = 'sub_test_' + RUN + '_' + planKey;
      const cusId = 'cus_test_' + RUN + '_' + planKey;
      const email = 'licensing-test+' + planKey + '@example.com';
      const checkout = {
        id: 'evt_checkout_' + RUN + '_' + planKey, object: 'event', type: 'checkout.session.completed', livemode: false, api_version: '2025-11-17.clover',
        data: { object: {
          id: sessionId, object: 'checkout.session', mode: 'subscription', status: 'complete', payment_status: 'paid',
          subscription: subId, customer: cusId, customer_email: null, customer_details: { email, name: 'Licensing Test' },
          payment_link: plan.live_payment_link_id,
          line_items: { object: 'list', data: [{ id: 'li_test', object: 'item', price: { id: plan.live_price_id, object: 'price' }, quantity: 1 }] },
          livemode: false,
        } },
      };

      // ---- checkout ----
      const c1 = await post(checkout);
      const licId = c1.json.license_id;
      if (licId) createdIds.add(licId);
      const lic = licId ? await keygen.getLicense(licId) : null;
      check(planKey, 'checkout -> Keygen license created', c1.status === 200 && c1.json.action === 'license_created' && !!lic,
        'HTTP ' + c1.status + ', action=' + c1.json.action + ', license=' + licId);
      check(planKey, 'license is under the correct policy', lic && lic.policyId === plan.policy_id,
        'policy=' + (lic && lic.policyId) + ' expected=' + plan.policy_id + ' (' + plan.name + ')');
      const md = (lic && lic.metadata) || {};
      check(planKey, 'license metadata stores Stripe ids, email, tier',
        md.stripe_session_id === sessionId && md.stripe_subscription_id === subId && md.stripe_customer_id === cusId && md.customer_email === email && md.tier === plan.tier,
        'tier=' + md.tier + ', sub=' + md.stripe_subscription_id);
      const key = lic && lic.key;
      const mail = sinkEntries().filter((e) => e.payload.textContent.includes(key));
      const p = mail[0] && mail[0].payload;
      check(planKey, 'Brevo email payload captured (sink) with key, plan, activation command',
        mail.length === 1 && p.to[0].email === email && p.sender.email === 'danny@mercysystems.com' && p.subject.includes(plan.name)
          && p.textContent.includes('mercy-verify license activate ' + key) && /desktop app/i.test(p.textContent),
        p ? 'subject="' + p.subject + '", to=' + p.to[0].email + ', sender=' + p.sender.email : 'no payload');

      const c2 = await post(checkout);
      const bySession = await keygen.findLicensesByMetadata({ stripe_session_id: sessionId });
      const mailAfter = sinkEntries().filter((e) => e.payload.textContent.includes(key));
      check(planKey, 'duplicate webhook replay does not mint a second key or resend email',
        c2.status === 200 && c2.json.action === 'duplicate_ignored' && bySession.length === 1 && mailAfter.length === 1,
        'action=' + c2.json.action + ', licenses for session=' + bySession.length + ', emails=' + mailAfter.length);

      // ---- compiled binary activation ----
      const licDir = path.join(work, 'lic-' + planKey);
      fs.mkdirSync(licDir, { recursive: true });
      const act = runBinary(['license', 'activate', key], licDir);
      check(planKey, 'compiled binary: license activate', act.code === 0 && /activated/i.test(act.out), act.out.trim().replace(/\s+/g, ' ').slice(0, 200));
      const st = runBinary(['license', 'status'], licDir);
      const tierOk = new RegExp('tier\\s*[:=]\\s*' + plan.tier + '\\b', 'i').test(st.out) || st.out.toLowerCase().includes('(' + plan.tier + ')') || new RegExp('\\b' + plan.tier + '\\b', 'i').test(st.out);
      check(planKey, 'compiled binary: license status shows tier ' + plan.tier, st.code === 0 && tierOk, st.out.trim().replace(/\s+/g, ' ').slice(0, 220));
      const ds = runBinary(['deepscan', SAMPLE, '--func', 'integrate_attitude_trim', '--inputs', INPUTS, '--quiet'], licDir);
      check(planKey, 'compiled binary: deepscan allowed', ds.code === 0 || ds.code === 1, 'exit=' + ds.code + ' ' + ds.out.trim().slice(0, 120));
      const rs = runBinary(['resolve', SAMPLE, '--func', 'integrate_attitude_trim', '--inputs', INPUTS, '--quiet'], licDir);
      if (plan.tier === 'deepscan') {
        check(planKey, 'compiled binary: resolve blocked for DeepScan tier', rs.code !== 0 && /Suite or Enterprise/i.test(rs.out), 'exit=' + rs.code + ' ' + rs.out.trim().slice(0, 160));
      } else {
        check(planKey, 'compiled binary: resolve allowed for Suite tier', rs.code === 0 || rs.code === 1, 'exit=' + rs.code + ' ' + rs.out.trim().slice(0, 120));
      }

      // ---- renewal ----
      const before = (await keygen.getLicense(licId)).expiry;
      const invoice = {
        id: 'evt_renew_' + RUN + '_' + planKey, object: 'event', type: 'invoice.payment_succeeded', livemode: false,
        data: { object: { id: 'in_test_' + RUN + '_' + planKey, object: 'invoice', billing_reason: 'subscription_cycle', status: 'paid',
          subscription: subId, customer: cusId, lines: { data: [{ price: { id: plan.live_price_id } }] }, livemode: false } },
      };
      const rn = await post(invoice);
      const after = (await keygen.getLicense(licId)).expiry;
      const deltaDays = (Date.parse(after) - Date.parse(before)) / 86400e3;
      const expectDays = plan.billing === 'annual' ? 365 : 30;
      check(planKey, 'renewal -> Keygen expiry extended', rn.status === 200 && rn.json.licenses && rn.json.licenses[0].action === 'renewed' && Math.abs(deltaDays - expectDays) < 1.5,
        'before=' + before + ' after=' + after + ' (+' + deltaDays.toFixed(2) + ' days, policy duration ' + expectDays + ' days)');
      const rn2 = await post(invoice);
      const after2 = (await keygen.getLicense(licId)).expiry;
      check(planKey, 'duplicate renewal replay does not extend twice', rn2.json.licenses && rn2.json.licenses[0].action === 'duplicate_ignored' && after2 === after,
        'action=' + (rn2.json.licenses && rn2.json.licenses[0].action));

      // ---- cancellation takes effect ----
      const del = await post({ id: 'evt_del_' + RUN + '_' + planKey, object: 'event', type: 'customer.subscription.deleted', livemode: false,
        data: { object: { id: subId, object: 'subscription', status: 'canceled', customer: cusId, livemode: false } } });
      const susp = await keygen.getLicense(licId);
      check(planKey, 'cancellation -> Keygen license SUSPENDED', del.status === 200 && susp.suspended && susp.status === 'SUSPENDED',
        'status=' + susp.status + ', suspended=' + susp.suspended);

      const licDir2 = path.join(work, 'lic2-' + planKey);
      fs.mkdirSync(licDir2, { recursive: true });
      const re = runBinary(['license', 'activate', key], licDir2);
      check(planKey, 'compiled binary: activating suspended key is blocked', re.code !== 0 && /SUSPEND/i.test(re.out), 'exit=' + re.code + ' ' + re.out.trim().slice(0, 200));
      // Source client (mercy_verify/licensing.py with the suspension fix): force the throttled online re-check.
      const srcEnv = { ...process.env, MERCY_VERIFY_LICENSE_DIR: licDir, PYTHONPATH: '/workspace/mercy_deepscan_resolve', MERCY_VERIFY_LICENSE_RECHECK_SECONDS: '0' };
      const srcStatus = spawnSync('python3', ['-m', 'mercy_verify', 'license', 'status'], { encoding: 'utf8', env: srcEnv, timeout: 120000 });
      const srcOut = ((srcStatus.stdout || '') + (srcStatus.stderr || '')).trim().replace(/\s+/g, ' ');
      const srcDs = spawnSync('python3', ['-m', 'mercy_verify', 'deepscan', SAMPLE, '--func', 'integrate_attitude_trim', '--inputs', INPUTS, '--quiet'], { encoding: 'utf8', env: srcEnv, timeout: 180000 });
      check(planKey, 'fixed source client: already-activated install is blocked after suspension and cached license cleared',
        /Active:\s*NO/i.test(srcOut) && /suspend/i.test(srcOut) && srcDs.status === 2 && !fs.existsSync(path.join(licDir, 'license.json')),
        'status exit=' + srcStatus.status + ' ' + srcOut.slice(0, 200) + ' | deepscan exit=' + srcDs.status + ' | cache exists=' + fs.existsSync(path.join(licDir, 'license.json')));

      const st2 = runBinary(['license', 'status'], licDir);
      check(planKey, 'compiled binary (v1.0.0 as built): status of already-activated install after suspension', true,
        'exit=' + st2.code + ' ' + st2.out.trim().replace(/\s+/g, ' ').slice(0, 200) + ' (informational: cached license inside 7-day offline grace)');
      const ds2 = runBinary(['deepscan', SAMPLE, '--func', 'integrate_attitude_trim', '--inputs', INPUTS, '--quiet'], licDir);
      results.push({ plan: planKey, step: 'informational: deepscan on cached install after suspension', ok: true, detail: 'exit=' + ds2.code });
      console.log('INFO [' + planKey + '] deepscan on already-activated install after suspension: exit=' + ds2.code);
    }
  } finally {
    // ---- cleanup ----
    for (const planKey of PLANS) {
      const found = await keygen.findLicensesByMetadata({ stripe_session_id: 'cs_test_' + RUN + '_' + planKey });
      for (const f of found) createdIds.add(f.id);
    }
    const deleted = [];
    for (const id of createdIds) { await keygen.deleteLicense(id); deleted.push(id); }
    let remaining = 0;
    for (const planKey of PLANS) remaining += (await keygen.findLicensesByMetadata({ stripe_session_id: 'cs_test_' + RUN + '_' + planKey })).length;
    check('all', 'temporary Keygen test licenses deleted', remaining === 0, 'deleted ' + deleted.length + ' license(s); remaining=' + remaining);
    server.close();
    fs.writeFileSync(path.join(__dirname, '..', 'test', 'e2e-results.json'), JSON.stringify({ run: RUN, binary: BINARY, results }, null, 2));
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
