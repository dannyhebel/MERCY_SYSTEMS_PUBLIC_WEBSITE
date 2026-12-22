# Mercy DeepScan & Resolve - licensing webhook service

Connects Stripe subscription payments to Keygen license keys and emails the key through Brevo.
Zero npm dependencies (Node 20+ built-in http, crypto and fetch). Legacy store/ is untouched.

## Endpoint
POST /api/licensing/stripe-webhook  (also accepts /api/stripe-webhook)
GET  /health

Every request must carry a valid Stripe-Signature header (HMAC-SHA256 over "<t>.<raw body>" with
STRIPE_WEBHOOK_SECRET, 5 minute tolerance). Invalid signatures get HTTP 400.

## Events
| Stripe event | Action |
|---|---|
| checkout.session.completed (and async_payment_succeeded) | Finds the plan from the price (live or test price IDs, expanded line items, Stripe API lookup, or payment link), creates one Keygen license under that plan's policy, stores stripe_customer_id, stripe_subscription_id, stripe_session_id, customer_email, plan and tier in license metadata, and emails the key. Retries find the existing license by stripe_session_id / stripe_subscription_id, so no second key is minted and no second email is sent. |
| invoice.payment_succeeded with billing_reason=subscription_cycle | Finds the license by metadata stripe_subscription_id and renews it in Keygen (expiry extended by the policy duration). The same invoice is never applied twice. |
| customer.subscription.deleted | Finds the license by metadata stripe_subscription_id and suspends it in Keygen. Stripe sends this when the paid period ends for cancel-at-period-end, or right away for immediate cancellation. |

Failures return HTTP 500 so Stripe retries.

## Plans
See config/plans.json (live price IDs and payment links). Test-mode price IDs: STRIPE_TEST_PRICE_* env vars or STRIPE_TEST_PRICES_FILE.

## Deploy (DigitalOcean App Platform)
Add a service component with source directory licensing-service, run command "node src/server.js",
HTTP port 8080, and route /api/licensing. Set the env vars in .env.example (encrypt secrets).
Then add a Stripe webhook endpoint pointing at https://mercysystems.com/api/licensing/stripe-webhook
subscribed to checkout.session.completed, checkout.session.async_payment_succeeded,
invoice.payment_succeeded and customer.subscription.deleted, and put its whsec_ into STRIPE_WEBHOOK_SECRET.

## Tests
npm test                                              # offline unit tests (fake Keygen)
KEYGEN_ADMIN_TOKEN=... node scripts/e2e_stripe_keygen_binary.js   # signed webhooks -> real Keygen -> compiled binary
