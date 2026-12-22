'use strict';
/** Tiny Stripe REST helper: fetch Checkout Session line items when the webhook payload has no price. */

function createStripeApi({ secretKey, apiUrl = 'https://api.stripe.com', fetchImpl = (...a) => globalThis.fetch(...a) }) {
  async function get(pathname) {
    const res = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}${pathname}`, {
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = json && json.error ? json.error.message : res.status;
      throw new Error(`Stripe GET ${pathname} failed: ${msg}`);
    }
    return json;
  }
  return {
    enabled: !!secretKey,
    async checkoutSessionPriceIds(sessionId) {
      const json = await get(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}/line_items?limit=100`);
      return (json.data || []).map((li) => (li.price && li.price.id) || null).filter(Boolean);
    },
    async subscriptionPriceIds(subscriptionId) {
      const json = await get(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
      return ((json.items && json.items.data) || []).map((it) => (it.price && it.price.id) || null).filter(Boolean);
    },
  };
}

module.exports = { createStripeApi };
