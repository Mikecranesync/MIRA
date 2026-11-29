---
name: stripe
description: Stripe CLI operations for MIRA beta onboarding — create product/price/webhook, test webhooks locally, switch test/live mode. Use when the user asks to set up or test Stripe billing for mira-web.
# Manual-only: creates Stripe objects and sets production Doppler secrets.
disable-model-invocation: true
---

> **Stop and ask first.** Checkout is disabled by default while pilots are free
> (`mira-web/src/capabilities/checkout-gate.ts`, #4369; `PLG_CHECKOUT_ENABLED=1` re-enables
> it). Do not create or change live prices, run `webhook_endpoints create` against the
> production URL, or run `doppler secrets set ... --config prd` without the owner's
> explicit yes. Do test mode first. Never echo `whsec_` or `sk_` values into the transcript.

## Environment

- CLI: `stripe` on PATH (confirm with `stripe --version`)
- Logged in: yes (run `stripe config --list` to confirm mode)
- Code: `mira-web/src/lib/stripe.ts` — Checkout, Portal, webhook verify
- Webhook handler: `mira-web/src/server.ts` — switch on `event.type`
- Env vars (Doppler `factorylm/prd`):
  - `STRIPE_SECRET_KEY` — server-side API secret
  - `STRIPE_WEBHOOK_SECRET` — signing secret for `/api/stripe/webhook`
  - `STRIPE_PRICE_ID` — the recurring price (the amount is the owner's decision; see #4369)

## Create product + recurring price

1. Confirm test mode first:
   ```
   stripe config --list
   ```
   Expect `test_mode_api_key` set. If only `live_mode_api_key` is set, run `stripe login` and pick test mode.

2. Create the product:
   ```
   stripe products create \
     --name "FactoryLM Beta" \
     --description "Beta access to FactoryLM maintenance intelligence"
   ```
   Copy the returned `prod_...` id.

3. Create the recurring price tied to it:
   ```
   stripe prices create \
     --product prod_XXXXX \
     --currency usd \
     --unit-amount <amount-in-cents> \
     -d "recurring[interval]=month"
   ```
   Copy the returned `price_...` id.

4. Save to Doppler (production only after the owner's yes):
   ```
   doppler secrets set STRIPE_PRICE_ID price_XXXXX \
     --project factorylm --config prd
   ```

## Create webhook endpoint (production)

The handler in `mira-web/src/server.ts` handles these events (read the `switch` for the current list; `checkout.session.completed` also has a Drive Commander branch):

- `checkout.session.completed` — flips tenant `pending` → `active`, seeds demo data
- `customer.subscription.updated` — logs `past_due` / `unpaid` only
- `customer.subscription.deleted` — flips tenant → `churned`

Create the endpoint pointed at production (only after the owner's explicit yes):

```
stripe webhook_endpoints create \
  --url https://factorylm.com/api/stripe/webhook \
  --enabled-events checkout.session.completed \
  --enabled-events customer.subscription.updated \
  --enabled-events customer.subscription.deleted
```

Save the returned `whsec_...` without printing it into the transcript:

```
doppler secrets set STRIPE_WEBHOOK_SECRET whsec_XXXXX \
  --project factorylm --config prd
```

## Test webhooks locally

1. Start mira-web locally on port 3200.

2. Confirm `stripe config --list` shows test mode, then forward test-mode Stripe events to the local handler:
   ```
   stripe listen --forward-to localhost:3200/api/stripe/webhook
   ```
   This prints a LOCAL `whsec_...` — set it as `STRIPE_WEBHOOK_SECRET` in your local dev env only, NOT the production Doppler value.

3. In a second terminal, trigger a test event:
   ```
   stripe trigger checkout.session.completed
   ```

4. Verify:
   - `stripe listen` shows 2xx response from the endpoint
   - mira-web logs `[stripe-webhook] Event: checkout.session.completed ...`
   - Tenant row in NeonDB flipped `pending` → `active`
   - `beta-activated.html` email was sent

## Switch test ↔ live mode

- `stripe login` — prompts for account + mode, pick test OR live
- `stripe config --list` — confirm which mode is active before running any command
- Products, prices, customers, and webhook endpoints do NOT cross between test and live — create them separately in each mode
- Stay in test until the end-to-end signup flow is verified at least once

## Safety

- Products and prices can be **archived** but not truly **deleted**. Verify name + amount before running `stripe prices create`.
- Live mode creates real charges. Never run live-mode commands until test mode passes end-to-end.
- Never commit `sk_live_...` or `whsec_...` to git. Always Doppler.
- Run `git remote -v` before any commit — `~/.claude/` and MIRA root are different repos.
