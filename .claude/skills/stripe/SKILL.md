---
name: stripe
description: Stripe CLI operations for MIRA beta onboarding — create product/price/webhook, test webhooks locally, switch test/live mode. Use when the user asks to set up or test Stripe billing for mira-web.
# Manual-only: creates Stripe objects and sets production Doppler secrets.
disable-model-invocation: true
---

> **Stop and ask first.** Checkout is disabled by default while pilots are free
> (`mira-web/src/capabilities/checkout-gate.ts`, #4369; `PLG_CHECKOUT_ENABLED=1` re-enables
> it). This skill does test-mode work only. Live setup (live prices, the production webhook,
> production Doppler values) is done by the owner, following the live section below, after an
> explicit yes. Never print `sk_` or `whsec_` values, and never run `stripe config --list`: it
> prints the stored API keys.

## Environment

- CLI: `stripe` on PATH (confirm with `stripe --version`)
- Code: `mira-web/src/lib/stripe.ts` — Checkout, Portal, webhook verify
- Webhook handler: `mira-web/src/server.ts` — switch on `event.type`
- Env vars (Doppler `factorylm/prd`, set by the owner):
  - `STRIPE_SECRET_KEY` — server-side API secret
  - `STRIPE_WEBHOOK_SECRET` — signing secret for `/api/stripe/webhook`
  - `STRIPE_PRICE_ID` — the recurring price (the amount is the owner's decision; see #4369)

## Check the mode without printing keys

Stripe CLI API commands are test-mode unless `--live` is passed. To confirm which account and
mode a command reaches, read only the `livemode` field of a returned object:

```
stripe get /v1/balance | jq .livemode
```

`false` means test mode. Every object Stripe returns (products, prices, webhook endpoints)
carries the same `livemode` field; check it before using any returned id.

## Test-mode rehearsal

1. Confirm test mode (above).
2. Create the product:
   ```
   stripe products create \
     --name "FactoryLM Beta" \
     --description "Beta access to FactoryLM maintenance intelligence"
   ```
   Note the returned `prod_...` id and check `livemode` is `false`.
3. Create the recurring price tied to it:
   ```
   stripe prices create \
     --product prod_XXXXX \
     --currency usd \
     --unit-amount <amount-in-cents> \
     -d "recurring[interval]=month"
   ```
   Note the returned `price_...` id. Test ids only work in test mode: never save them to the
   `prd` config.

## Test webhooks locally

1. Start mira-web locally on port 3200, with the local dev env (never `prd`).
2. Forward test-mode events to the local handler:
   ```
   stripe listen --forward-to localhost:3200/api/stripe/webhook
   ```
   It prints a LOCAL signing secret. Ask the operator to copy it into their local dev env
   themselves; do not repeat it in the transcript.
3. In a second terminal, trigger a test event:
   ```
   stripe trigger checkout.session.completed
   ```
4. Verify:
   - `stripe listen` shows a 2xx response from the endpoint
   - mira-web logs `[stripe-webhook] Event: checkout.session.completed ...`
   - the local tenant row flipped `pending` → `active`

## Live setup (owner only)

The handler in `mira-web/src/server.ts` handles these events (read the `switch` for the current
list; `checkout.session.completed` also has a Drive Commander branch):

- `checkout.session.completed` — flips tenant `pending` → `active`, seeds demo data
- `customer.subscription.updated` — logs `past_due` / `unpaid` only
- `customer.subscription.deleted` — flips tenant → `churned`

Live objects are separate from test objects and must be created again in live mode. The owner,
after the test rehearsal passes end to end:

1. Creates the live product and price with the same commands plus `--live`, and checks each
   returned object has `livemode: true` and the expected account before using its id.
2. Creates the production webhook with `--live`:
   ```
   stripe webhook_endpoints create --live \
     --url https://factorylm.com/api/stripe/webhook \
     --enabled-events checkout.session.completed \
     --enabled-events customer.subscription.updated \
     --enabled-events customer.subscription.deleted
   ```
   and checks `livemode: true` on the result.
3. Sets `STRIPE_PRICE_ID` and `STRIPE_WEBHOOK_SECRET` in Doppler `factorylm/prd` from their own
   terminal, so the values never pass through an agent session.

An agent may prepare these commands for the owner, but does not run them.

## Safety

- Products and prices can be **archived** but not truly **deleted**. Verify name + amount before running `stripe prices create`.
- Live mode creates real charges. Stay in test mode until the end-to-end signup flow passes.
- Never commit `sk_live_...` or `whsec_...` to git. Always Doppler.
