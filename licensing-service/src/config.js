'use strict';
const fs = require('fs');
const path = require('path');

const PLAN_KEYS = ['deepscan_monthly', 'deepscan_annual', 'suite_monthly', 'suite_annual'];

/**
 * Load configuration from environment + config/plans.json.
 * Test-mode Stripe Price IDs / Payment Link IDs are supplied through env:
 *   STRIPE_TEST_PRICE_DEEPSCAN_MONTHLY, STRIPE_TEST_PRICE_DEEPSCAN_ANNUAL,
 *   STRIPE_TEST_PRICE_SUITE_MONTHLY, STRIPE_TEST_PRICE_SUITE_ANNUAL
 *   STRIPE_TEST_PLINK_DEEPSCAN_MONTHLY, ... (optional)
 * or through a JSON file STRIPE_TEST_PRICES_FILE: {"deepscan_monthly": "price_...", ...}
 */
function loadConfig(env = process.env) {
  const plansFile = env.PLANS_FILE || path.join(__dirname, '..', 'config', 'plans.json');
  const raw = JSON.parse(fs.readFileSync(plansFile, 'utf8'));
  const plans = {};
  const priceToPlan = new Map();
  const linkToPlan = new Map();

  let testFile = {};
  if (env.STRIPE_TEST_PRICES_FILE && fs.existsSync(env.STRIPE_TEST_PRICES_FILE)) {
    testFile = JSON.parse(fs.readFileSync(env.STRIPE_TEST_PRICES_FILE, 'utf8'));
  }

  for (const key of PLAN_KEYS) {
    const p = raw.plans[key];
    if (!p) throw new Error(`plans.json is missing plan ${key}`);
    const upper = key.toUpperCase();
    const testPrice = env[`STRIPE_TEST_PRICE_${upper}`] || (typeof testFile[key] === 'string' ? testFile[key] : testFile[key] && testFile[key].price_id) || null;
    const testLink = env[`STRIPE_TEST_PLINK_${upper}`] || (testFile[key] && typeof testFile[key] === 'object' ? testFile[key].payment_link_id : null) || null;
    plans[key] = { key, ...p, test_price_id: testPrice, test_payment_link_id: testLink };
    priceToPlan.set(p.live_price_id, key);
    if (p.live_payment_link_id) linkToPlan.set(p.live_payment_link_id, key);
    if (testPrice) priceToPlan.set(testPrice, key);
    if (testLink) linkToPlan.set(testLink, key);
  }

  const smtpConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
  const explicitMode = (env.EMAIL_MODE || '').toLowerCase().trim();
  const emailMode = explicitMode || (smtpConfigured ? 'smtp' : 'brevo');
  const senderEmail = env.EMAIL_SENDER || env.BREVO_SENDER_EMAIL || 'danny@mercysystems.com';
  const senderName = env.EMAIL_SENDER_NAME || env.BREVO_SENDER_NAME || 'Mercy Systems';

  return {
    port: Number(env.PORT || 8080),
    stripe: {
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
      secretKey: env.STRIPE_SECRET_KEY || '',
      apiUrl: env.STRIPE_API_URL || 'https://api.stripe.com',
      toleranceSeconds: Number(env.STRIPE_SIGNATURE_TOLERANCE || 300),
    },
    keygen: {
      apiUrl: env.KEYGEN_API_URL || raw.keygen.api_url,
      accountId: env.KEYGEN_ACCOUNT_ID || raw.keygen.account_id,
      adminToken: env.KEYGEN_ADMIN_TOKEN || '',
    },
    email: {
      mode: emailMode, // 'smtp' | 'brevo' | 'sink'
      brevoApiKey: env.BREVO_API_KEY || '',
      brevoApiUrl: env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email',
      senderEmail,
      senderName,
      smtp: {
        host: env.SMTP_HOST || '',
        port: Number(env.SMTP_PORT || 2525),
        secure: String(env.SMTP_SECURE || 'false').toLowerCase() === 'true',
        user: env.SMTP_USER || '',
        pass: env.SMTP_PASS || '',
        from: env.SMTP_FROM || `${senderName} <${senderEmail}>`,
        replyTo: env.SMTP_REPLY_TO || senderEmail,
      },
      sinkFile: env.EMAIL_SINK_FILE || path.join(__dirname, '..', 'data', 'email-sink.jsonl'),
      downloadUrl: env.DOWNLOAD_URL || 'https://mercysystems.com/#downloads',
      supportEmail: env.SUPPORT_EMAIL || 'danny@mercysystems.com',
    },
    plans,
    priceToPlan,
    linkToPlan,
  };
}

module.exports = { loadConfig, PLAN_KEYS };
