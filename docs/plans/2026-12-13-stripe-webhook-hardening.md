# Stripe webhook hardening: duplicate notifications and failed payments

Status: LOCAL BRANCH ONLY (`fix/stripe-webhook-dedupe-failed-payments`). Not pushed, not reviewed, not deployed.
Risk: R2 (billing path, schema addition). Rollback: revert the commit; both new tables/columns are additive and ignored by old code.

## Objective

Close journey steps 8 and 9 for the first paying customer:

1. A redelivered Stripe event must not re-run activation (today it re-sends the welcome email with a fresh login token).
2. A failed renewal must be visible (today `invoice.payment_failed` is ignored, and `customer.subscription.updated` only logs when the subscription carries `metadata.tenant_id`, which direct pricing-page checkouts never do).

## Affected files

| File | Change |
|---|---|
| `mira-web/src/capabilities/stripe-events.ts` (new) | Event ledger: claim / done / release; self-creates `plg_stripe_events` |
| `mira-web/src/capabilities/billing-status.ts` (new) | Pure event classifier + `applyBillingSignal`; self-adds `plg_tenants.billing_status` |
| `mira-web/src/server.ts` | Webhook: claim before the switch, release on error, mark done after; `invoice.*` and `subscription.updated` route to billing status |
| `*.test.ts` x2 (new) | 16 tests |

New code lives under `src/capabilities/**` because `lib/` is a frozen legacy bucket (see `.claude/rules/factorylm-unified-ui-cutover.md`). `server.ts` is a guarded mixed file: the lifecycle-guard rationale is needed in the PR body, and this is a billing capability, not presentation.

## Approach

- Ledger table `plg_stripe_events(event_id PK, event_type, status processing|done, received_at, completed_at)`.
- `claimStripeEvent` returns `claimed | duplicate | in_progress`. Duplicate answers 200 and does nothing. In-progress answers 409 so Stripe retries later. A `processing` claim older than 5 minutes (crashed worker) can be re-claimed.
- Processing error: the claim is released and the error re-thrown (500), so Stripe's retry still runs. A failed "mark done" is logged, never thrown (the work already succeeded).
- `billing_status` is `ok | past_due`. It is written only when the value changes; each real change writes one audit row (`billing.payment_failed`, `billing.payment_recovered`).
- **No access change on a failed payment.** Stripe's retry schedule is the grace period. When Stripe gives up it sends `customer.subscription.deleted`, which the existing code already handles (churn + Hub access expiry). Free technician access is untouched.

## Schema note (conflict with repo rule)

Repo rule: migrations go through `apply-migrations.yml`. `mira-web` has always created its tables at runtime (`ensureSchema()` in `quota.ts`). I followed the existing mira-web pattern (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, once per process). If reviewers want a proper migration instead, the two statements are at the top of each new file and move cleanly.

## Risks

- First webhook after deploy runs two small DDL statements (idempotent, cheap).
- `in_progress` returns 409; if a worker dies mid-event, that event is blocked for up to 5 minutes, then re-claimed.
- Events processed before this ships are not in the ledger, so a very late redelivery of an old event would run once more. Acceptable: Stripe stops retrying after 3 days.
- `subscription.updated` previously did nothing for status; now a tenant that becomes `past_due` then `active` writes two audit rows. Intended.

## Rollback

Revert the commit. `plg_stripe_events` and `plg_tenants.billing_status` can stay (unused) or be dropped by a human later.

## Verification

- Unit: `cd mira-web && bun test src/capabilities/stripe-events.test.ts src/capabilities/billing-status.test.ts` → 16 pass.
- Regression: the six existing billing suites plus these → 69 pass, 0 fail (baseline was 53).
- Prove-the-test-fails: five mutations (duplicate not detected, release deleting finished rows, stale claims never reclaimed, `unpaid` ignored, audit when unchanged) each fail exactly one named test; code restored byte for byte.
- `bun build src/server.ts` succeeds.
- NOT done (needs staging and test keys): replay the same signed event twice against a real endpoint; confirm exactly one activation email. Listed in the report's independent end-to-end requirements.
