'use strict';
/**
 * Stripe subscription lifecycle -> Keygen licenses -> license email.
 *
 *   checkout.session.completed / checkout.session.async_payment_succeeded
 *        -> mint one Keygen license under the plan's policy (idempotent) and email the key
 *   invoice.payment_succeeded (billing_reason = subscription_cycle)
 *        -> renew the Keygen license (extend expiry by the policy duration)
 *   customer.subscription.deleted
 *        -> suspend the Keygen license
 */

function idOf(v) {
  if (!v) return null;
  return typeof v === 'string' ? v : v.id || null;
}

function invoiceSubscriptionId(inv) {
  return idOf(inv.subscription)
    || idOf(inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription)
    || null;
}

function invoicePriceIds(inv) {
  const ids = [];
  for (const line of (inv.lines && inv.lines.data) || []) {
    const p = idOf(line.price)
      || idOf(line.pricing && line.pricing.price_details && line.pricing.price_details.price)
      || idOf(line.plan);
    if (p) ids.push(p);
  }
  return ids;
}

function createFulfillment({ config, keygen, stripeApi, mailer, log = console }) {
  const locks = new Map();
  // In-memory record of which renewal invoices were already applied (Keygen metadata is the durable record).
  const processedEvents = new Set();

  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    locks.set(key, prev.then(() => next));
    await prev;
    try { return await fn(); } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  }

  function planForPriceIds(priceIds) {
    for (const pid of priceIds) {
      const key = config.priceToPlan.get(pid);
      if (key) return { plan: config.plans[key], priceId: pid };
    }
    return null;
  }

  async function resolveCheckoutPlan(session) {
    const candidates = [];
    for (const li of (session.line_items && session.line_items.data) || []) {
      const p = idOf(li.price);
      if (p) candidates.push(p);
    }
    if (session.metadata && session.metadata.price_id) candidates.push(session.metadata.price_id);
    let found = planForPriceIds(candidates);
    if (found) return found;
    if (stripeApi && stripeApi.enabled && session.id) {
      found = planForPriceIds(await stripeApi.checkoutSessionPriceIds(session.id));
      if (found) return found;
    }
    const link = idOf(session.payment_link);
    if (link && config.linkToPlan.has(link)) {
      const key = config.linkToPlan.get(link);
      return { plan: config.plans[key], priceId: config.plans[key].live_price_id };
    }
    if (session.metadata && session.metadata.plan && config.plans[session.metadata.plan]) {
      const plan = config.plans[session.metadata.plan];
      return { plan, priceId: null };
    }
    return null;
  }

  async function findLicenseForSubscription(subscriptionId) {
    if (!subscriptionId) return [];
    return keygen.findLicensesByMetadata({ stripe_subscription_id: subscriptionId });
  }

  async function sendLicenseEmail(license, plan, session) {
    const to = (session.customer_details && session.customer_details.email) || session.customer_email || license.metadata.customer_email;
    if (!to) {
      log.warn?.(`[checkout] ${session.id}: no customer email; license ${license.id} created but not emailed`);
      return { sent: false, reason: 'no_email' };
    }
    const customerName = (session.customer_details && session.customer_details.name) || null;
    const email = mailer.buildEmail({ plan, licenseKey: license.key, customerName });
    const result = await mailer.send({ to, toName: customerName, email });
    await keygen.updateMetadata(license.id, { ...license.metadata, email_status: 'sent', email_mode: result.mode });
    return { sent: true, mode: result.mode, to };
  }

  async function handleCheckout(session) {
    if (session.mode && session.mode !== 'subscription') {
      return { handled: false, reason: `checkout mode ${session.mode} is not a subscription` };
    }
    if (session.payment_status && !['paid', 'no_payment_required'].includes(session.payment_status)) {
      return { handled: false, reason: `payment_status ${session.payment_status}; waiting for payment` };
    }
    const resolved = await resolveCheckoutPlan(session);
    if (!resolved) return { handled: false, reason: 'no DeepScan & Resolve price on this checkout session' };
    const { plan, priceId } = resolved;
    const subscriptionId = idOf(session.subscription);
    const customerId = idOf(session.customer);
    const email = (session.customer_details && session.customer_details.email) || session.customer_email || '';

    return withLock(`checkout:${session.id}`, async () => {
      // Idempotency: Stripe retries webhooks; never mint a second key for the same checkout/subscription.
      let existing = await keygen.findLicensesByMetadata({ stripe_session_id: session.id });
      if (existing.length === 0 && subscriptionId) existing = await findLicenseForSubscription(subscriptionId);
      let license = existing[0] || null;
      let created = false;
      if (!license) {
        license = await keygen.createLicense({
          policyId: plan.policy_id,
          name: `${plan.name} - ${email || customerId || session.id}`,
          maxMachines: 1,
          metadata: {
            product: 'mercy-deepscan-resolve',
            plan: plan.key,
            tier: plan.tier,
            billing: plan.billing,
            stripe_customer_id: customerId || '',
            stripe_subscription_id: subscriptionId || '',
            stripe_session_id: session.id,
            stripe_price_id: priceId || '',
            customer_email: email,
            livemode: String(!!session.livemode),
            email_status: 'pending',
          },
        });
        created = true;
        if (license.policyId && license.policyId !== plan.policy_id) {
          log.error?.(`[checkout] license ${license.id} created under unexpected policy ${license.policyId}`);
        }
        log.info?.(`[checkout] ${session.id}: created Keygen license ${license.id} (${plan.key})`);
      } else {
        log.info?.(`[checkout] ${session.id}: license ${license.id} already exists; not creating another`);
      }

      let emailResult = { sent: false, reason: 'already_sent' };
      if (license.metadata.email_status !== 'sent') {
        try {
          emailResult = await sendLicenseEmail(license, plan, session);
        } catch (err) {
          // License exists; surface failure so Stripe retries and the retry re-sends the email.
          err.licenseId = license.id;
          throw err;
        }
      }
      return {
        handled: true,
        action: created ? 'license_created' : 'duplicate_ignored',
        plan: plan.key,
        tier: plan.tier,
        policy_id: plan.policy_id,
        license_id: license.id,
        license_key: license.key,
        email: emailResult,
      };
    });
  }

  async function handleRenewal(invoice, eventId) {
    if (invoice.billing_reason !== 'subscription_cycle') {
      return { handled: false, reason: `billing_reason ${invoice.billing_reason} is not a renewal` };
    }
    const subscriptionId = invoiceSubscriptionId(invoice);
    if (!subscriptionId) return { handled: false, reason: 'invoice has no subscription' };
    const priceIds = invoicePriceIds(invoice);
    if (priceIds.length && !planForPriceIds(priceIds) && stripeApi) {
      // Not one of our plans.
      return { handled: false, reason: 'invoice is not for a DeepScan & Resolve plan' };
    }
    return withLock(`sub:${subscriptionId}`, async () => {
      const licenses = await findLicenseForSubscription(subscriptionId);
      if (licenses.length === 0) return { handled: false, reason: `no Keygen license for subscription ${subscriptionId}` };
      const results = [];
      for (const lic of licenses) {
        const invoiceKey = invoice.id || eventId;
        if (lic.metadata.last_renewal_invoice === invoiceKey || processedEvents.has(`${eventId}:${lic.id}`)) {
          results.push({ license_id: lic.id, action: 'duplicate_ignored', expiry: lic.expiry });
          continue;
        }
        const before = lic.expiry;
        const renewed = await keygen.renew(lic.id);
        await keygen.updateMetadata(lic.id, { ...renewed.metadata, last_renewal_invoice: invoiceKey, last_renewed_at: new Date().toISOString() });
        processedEvents.add(`${eventId}:${lic.id}`);
        log.info?.(`[renewal] ${subscriptionId}: license ${lic.id} expiry ${before} -> ${renewed.expiry}`);
        results.push({ license_id: lic.id, action: 'renewed', expiry_before: before, expiry_after: renewed.expiry, status: renewed.status });
      }
      return { handled: true, action: 'renewal', subscription_id: subscriptionId, licenses: results };
    });
  }

  async function handleSubscriptionDeleted(sub) {
    const subscriptionId = sub.id;
    return withLock(`sub:${subscriptionId}`, async () => {
      const licenses = await findLicenseForSubscription(subscriptionId);
      if (licenses.length === 0) return { handled: false, reason: `no Keygen license for subscription ${subscriptionId}` };
      const results = [];
      for (const lic of licenses) {
        if (lic.suspended) {
          results.push({ license_id: lic.id, action: 'already_suspended', status: lic.status });
          continue;
        }
        const s = await keygen.suspend(lic.id);
        await keygen.updateMetadata(lic.id, { ...(s ? s.metadata : lic.metadata), suspended_reason: 'subscription_ended', suspended_at: new Date().toISOString() });
        log.info?.(`[cancel] ${subscriptionId}: license ${lic.id} suspended`);
        results.push({ license_id: lic.id, action: 'suspended', status: s && s.status });
      }
      return { handled: true, action: 'cancellation', subscription_id: subscriptionId, licenses: results };
    });
  }

  async function handleEvent(event) {
    const obj = event && event.data && event.data.object;
    if (!obj) return { handled: false, reason: 'event has no data.object' };
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return handleCheckout(obj);
      case 'invoice.payment_succeeded':
      case 'invoice.paid':
        if (event.type === 'invoice.paid' && obj.billing_reason !== 'subscription_cycle') return { handled: false, reason: 'ignored' };
        return handleRenewal(obj, event.id);
      case 'customer.subscription.deleted':
        return handleSubscriptionDeleted(obj);
      default:
        return { handled: false, reason: `event type ${event.type} ignored` };
    }
  }

  return { handleEvent, resolveCheckoutPlan };
}

module.exports = { createFulfillment, invoiceSubscriptionId, invoicePriceIds };
