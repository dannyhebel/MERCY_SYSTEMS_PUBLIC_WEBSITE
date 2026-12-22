'use strict';
const fs = require('fs');
const path = require('path');

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Build the license delivery email (subject, text, html). Pure function. */
function buildLicenseEmail({ plan, licenseKey, customerName, downloadUrl, supportEmail }) {
  const name = customerName || 'there';
  const includes = plan.tier === 'suite'
    ? 'DeepScan drift audits and Resolve stabilization fixes'
    : 'DeepScan drift audits (Resolve is included in the DeepScan + Resolve Suite)';
  const renews = plan.billing === 'annual' ? 'each year' : 'each month';
  const subject = `Your ${plan.name} license key - Mercy Systems`;
  const text = [
    `Hello ${name},`,
    '',
    `Thank you for subscribing to Mercy Systems ${plan.name} (${plan.price_label}).`,
    '',
    'Your license key:',
    '',
    `    ${licenseKey}`,
    '',
    `Your plan includes ${includes}.`,
    '',
    'To activate the command-line tool, open a terminal and run:',
    '',
    `    mercy-verify license activate ${licenseKey}`,
    '',
    'To activate the desktop app:',
    '    1. Open Mercy DeepScan & Resolve.',
    '    2. Open the License panel.',
    '    3. Paste your license key and choose Activate.',
    '',
    `Downloads: ${downloadUrl}`,
    '',
    `Your subscription renews automatically ${renews} until you cancel. Your license stays active while your subscription is active.`,
    'Each license can be activated on one computer at a time.',
    '',
    `Questions? Reply to this email or write to ${supportEmail}.`,
    '',
    'Mercy Systems',
  ].join('\n');

  const e = escapeHtml;
  const html = `<!DOCTYPE html>
<html><body style="font-family:Arial,Helvetica,sans-serif;color:#1c1c1c;line-height:1.5;max-width:620px;margin:0 auto;padding:24px;">
  <h2 style="margin:0 0 16px;">Your ${e(plan.name)} license key</h2>
  <p>Hello ${e(name)},</p>
  <p>Thank you for subscribing to <strong>Mercy Systems ${e(plan.name)}</strong> (${e(plan.price_label)}).</p>
  <p style="margin-bottom:4px;">Your license key:</p>
  <p style="font-family:Consolas,Menlo,monospace;font-size:18px;background:#0d1b2a;color:#f0d77a;padding:12px 14px;border-radius:6px;word-break:break-all;margin-top:0;">${e(licenseKey)}</p>
  <p>Your plan includes ${e(includes)}.</p>
  <p style="margin-bottom:4px;"><strong>To activate the command-line tool</strong>, open a terminal and run:</p>
  <pre style="font-family:Consolas,Menlo,monospace;background:#f2f2f2;padding:10px 12px;border-radius:6px;white-space:pre-wrap;">mercy-verify license activate ${e(licenseKey)}</pre>
  <p style="margin-bottom:4px;"><strong>To activate the desktop app:</strong></p>
  <ol>
    <li>Open Mercy DeepScan &amp; Resolve.</li>
    <li>Open the License panel.</li>
    <li>Paste your license key and choose <strong>Activate</strong>.</li>
  </ol>
  <p><a href="${e(downloadUrl)}">Download Mercy DeepScan &amp; Resolve</a></p>
  <p>Your subscription renews automatically ${e(renews)} until you cancel. Your license stays active while your subscription is active. Each license can be activated on one computer at a time.</p>
  <p>Questions? Reply to this email or write to <a href="mailto:${e(supportEmail)}">${e(supportEmail)}</a>.</p>
  <p>Mercy Systems</p>
</body></html>`;
  return { subject, text, html };
}

/** Exact Brevo transactional email payload (POST https://api.brevo.com/v3/smtp/email). */
function buildBrevoPayload({ email, to, toName, senderEmail, senderName }) {
  return {
    sender: { name: senderName, email: senderEmail },
    to: [toName ? { email: to, name: toName } : { email: to }],
    replyTo: { email: senderEmail, name: senderName },
    subject: email.subject,
    htmlContent: email.html,
    textContent: email.text,
  };
}

/**
 * Mailer modes:
 *   smtp  - Send via SMTP (e.g. Brevo SMTP relay, no IP allowlist needed).
 *   brevo - POST the payload to Brevo HTTPS API.
 *   sink  - dry run: record the exact Brevo payload to a JSONL file, send nothing.
 */
function createMailer(cfg, { fetchImpl = (...a) => globalThis.fetch(...a), smtpTransport = null, log = console } = {}) {
  const e = cfg.email;
  let transport = smtpTransport;
  function getSmtpTransport() {
    if (transport) return transport;
    if (!e.smtp || !e.smtp.host || !e.smtp.user || !e.smtp.pass) {
      throw new Error('SMTP_HOST, SMTP_USER, and SMTP_PASS must be configured for SMTP mode.');
    }
    const nodemailer = require('nodemailer');
    transport = nodemailer.createTransport({
      host: e.smtp.host,
      port: e.smtp.port,
      secure: Boolean(e.smtp.secure),
      auth: { user: e.smtp.user, pass: e.smtp.pass },
    });
    return transport;
  }

  return {
    mode: e.mode,
    async send({ to, toName, email }) {
      const payload = buildBrevoPayload({ email, to, toName, senderEmail: e.senderEmail, senderName: e.senderName });
      if (e.mode === 'sink') {
        fs.mkdirSync(path.dirname(e.sinkFile), { recursive: true });
        fs.appendFileSync(e.sinkFile, JSON.stringify({ recorded_at: new Date().toISOString(), endpoint: e.brevoApiUrl, payload }) + '\n');
        return { delivered: false, mode: 'sink', payload };
      }
      if (e.mode === 'smtp') {
        const t = getSmtpTransport();
        const info = await t.sendMail({
          from: e.smtp.from,
          to: toName ? `"${String(toName).replace(/"/g, '')}" <${to}>` : to,
          replyTo: e.smtp.replyTo || undefined,
          subject: email.subject,
          text: email.text,
          html: email.html,
        });
        const messageId = info && info.messageId;
        log.info?.(`[email] sent via SMTP messageId=${messageId}`);
        return { delivered: true, mode: 'smtp', messageId, payload };
      }
      if (!e.brevoApiKey) throw new Error('BREVO_API_KEY is not configured.');
      const res = await fetchImpl(e.brevoApiUrl, {
        method: 'POST',
        headers: { 'api-key': e.brevoApiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = json && (json.message || json.code) ? `${json.code || ''} ${json.message || ''}`.trim() : String(res.status);
        throw new Error(`Brevo send failed: ${res.status} ${msg}`);
      }
      log.info?.(`[email] sent via Brevo messageId=${json && json.messageId}`);
      return { delivered: true, mode: 'brevo', messageId: json && json.messageId, payload };
    },
  };
}

module.exports = { buildLicenseEmail, buildBrevoPayload, createMailer, escapeHtml };
