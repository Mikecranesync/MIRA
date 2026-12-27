# Pilot-application funnel events (#4877)

## CRA-291 conversion proposal · release held

Free personal workspaces and pilot applications have separate outcomes. The
verified email path runs through SignupGateway, POST /api/public/onboarding/,
requestAuthLink, the onboarding receipt in hub_magic_tokens, and the
credentials callback in auth.ts. Only redeemVerifiedOnboarding can emit
`verified_signup` for a newly committed free technician. A spent link, an
existing workspace or a failed commit emits none. There is no CRM capture on
registration. This supersedes the old assumption that all signup means pilot.

The first-party form uses the existing POST /api/pilot-request endpoint. A
`team_demo` row is a request for a supervised demo only. Separate explicit
consent covers storage and follow-up for that demo. Keep both flags unset
until Mike approves the copy, privacy terms, retention, CRM handling and
rollout. Review additive schema changes and the index with the DB owner first.
No production wiring, grants, migrations or activation are part of this proposal.

| Service | Default-off switch | Review before enabling |
|---|---|---|
| Web | `FACTORYLM_TEAM_DEMO=1` | Demo page and route, team-demo-v1 receipt, partial unique index on normalized pending email, owner mail and contact creation. Web would need separately approved HubSpot credentials. #4970 only supplied Hub. |
| Hub | `MIRA_VERIFIED_SIGNUP_MEASUREMENT=1` | Existing PostHog project, reviewed anonymous properties and one stable insert ID per new workspace. |

### Owner review and recovery

1. Use restricted access to review `plg_pilot_requests` with lead_source
   `team_demo`, status `new`, affirmative consent, version and timestamp.
   The form confirms storage only. An identical retry returns the original
   receipt while pending, and different details cannot overwrite it.
2. Reconcile null `demo_crm_at` or `demo_notified_at` against HubSpot or
   the owner inbox by receipt before any manual retry. A conflict may mean
   a pre-existing contact. Never overwrite its stage or assume delivery.
   Delivery is asynchronous and best effort. A crash can leave either stamp
   unset. PostHog delivery is also best effort. Use storage for counts.
3. Mike reviews company fit, maintenance responsibility, actual equipment
   need, permission and duplicate status before marking a qualified demo in
   the existing CRM. Respect withdrawals. No automated outreach or enrollment.
   The contact record alone does not confer qualification.
4. Confirm the appointment from the calendar itself. No verified booking
   callback exists in this flow. Calendly clicks measure intent only.
5. Require Mike's separate manual approval, agreed baseline, success metric,
   owner and decision date for each pilot. The first five approved pilots
   remain free. Hold trials for CRA-314 and field acceptance. Hold pricing,
   payments and commercial progression for CRA-315. Require written customer
   permission before any CRA-9 case study.
6. To roll back, disable both flags, retain receipts under the approved policy
   and verify the email/calendar fallback. Never replay the consent queue in bulk.

### Proposed 28-day dashboard

Start the clock only after an approved release. Use the prior matched 28 days
for comparison and annotate rollout dates. The Dec 27 brief reports 21 Google
clicks, 5,470 impressions, 175 visitors, 27 organic visitors, 8 Google AI
clicks, 16 ChatGPT-tagged visitors, 9 Start Free clicks and zero measured
pilot applications. Keep the source windows separate until confirmed.

| Panel | Definition |
|---|---|
| Discovery | GSC clicks, impressions and CTR per canonical. Show Google AI clicks and tagged ChatGPT visits separately, without adding overlapping channels. |
| Guide intent | Unique sessions with a guide pageview and subsequent cta_click divided by unique sessions viewing that guide. Split start_free and request_demo by guide_path and equipment. |
| Verified | Distinct verified_signup receipts per source and guide. Exclude returning users and pilot applications. |
| Buyer | Unique form_submit_success receipts, confirmed appointments and owner-qualified companies as separate counts. Compare with durable requests for missing telemetry. |
| Progression | Approved pilots per qualified company and paid customers per eligible pilot cohort. Mark gated or immature cohorts unavailable. |

Use only approved source labels, canonical guide paths, catalog model codes,
CTA names and anonymous counts. Exclude bots, webdriver, synthetic, internal
and staging traffic. Never join by email, company, phone, tokens, free text
or raw URLs. Browser sessions and server receipts have different identifiers.
Report cohort ratios and counts separately from same-session click funnels.

On day 1 verify events against authorized receipts. On days 7, 14 and 21
review discrepancies, mobile errors, unqualified requests and search coverage.
On day 28 compare with the matched period. Test **50 organic clicks** and
**3 qualified demos** as hypotheses. Report denominators and small samples.

On Dec 27 GSC URL Inspection showed self-selected canonicals for both parameter
pages and all three fault guides. Only /powerflex-525-fault-codes was crawled
but unindexed. Fetch and indexing were allowed, with no referring page
detected. Recheck after recrawl. Keep retired Drive Commander redirects.

## Pilot application plumbing (#4877)

## Event names and where each fires

| Event | Fires from | Status |
|---|---|---|
| `pilot_application_submitted` | `mira-hub/src/app/api/auth/register/route.ts`, via `handlePilotApplicationSubmitted` (`mira-hub/src/capabilities/pilot-funnel.ts`), after a new pilot account is created, also called from verified pilot redemption | **Wired in this PR** |
| `pilot_approved` | `mira-hub/src/app/(hub)/api/admin/pilots/[tenantId]/approve/route.ts` (introduced by PR #4882) | Not wired — obvious single seam, next PR |
| `pilot_first_manual_uploaded` | `mira-hub/src/lib/node-knowledge-ingest.ts` or `mira-hub/src/app/api/documents/upload/route.ts`, gated on "is this the tenant's first `knowledge_entries` row" | Not wired — needs a "first" check added at that seam |
| `pilot_first_cited_answer` | `mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts` (or `/api/assets/[id]/chat`), gated on "first turn with a citation for this tenant" | Not wired — needs the same "first" check |
| `pilot_answer_rated` | the rating path inside `mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts` | Not wired — confirm the exact rating route before wiring |

Of the five pilot events only `pilot_application_submitted` is wired. The event-name union
lives in `PILOT_FUNNEL_EVENTS` in `pilot-funnel.ts` so the next four have a
typed home to land in without renegotiating names.

## Owner notification

`notifyOwnerOfApplication` emails `PILOT_OWNER_EMAIL` (default
`mike@factorylm.com`) via Resend — same call shape as `sendInviteEmail` in
`mira-hub/src/app/api/team/route.ts`. It only fires when
`MIRA_PILOT_APPROVAL_REQUIRED=1`, so open-signup mode (the flag's default)
does not email Mike on every signup.

## Required Doppler keys

| Key | Project/config | Notes |
|---|---|---|
| `PLG_POSTHOG_KEY` | `factorylm/stg` then `factorylm/prd` | **Same env var name as `mira-web/src/lib/posthog-server.ts`** — one Doppler key serves both services. Mike sets this; staging first, then prod once the staging test-event checklist below passes. |
| `PLG_POSTHOG_HOST` | `factorylm/stg`, `factorylm/prd` | Optional. Defaults to `https://us.i.posthog.com`. Set to the EU ingest host if the PostHog project is EU-hosted. |
| `RESEND_API_KEY` | already set (used by `sendInviteEmail`) | No new key needed — this PR reuses it. |
| `PILOT_OWNER_EMAIL` | `factorylm/stg`, `factorylm/prd` | Optional. Defaults to `mike@factorylm.com` in code if unset. |
| `MIRA_PILOT_APPROVAL_REQUIRED` | `factorylm/stg`, `factorylm/prd` | Introduced by PR #4882; default off. Gates the owner email in this PR too. |

### Compose wiring: staging is done in this PR, production is not

`docker-compose.staging-vps.yml` forwards `PLG_POSTHOG_KEY`, `PLG_POSTHOG_HOST`,
`PILOT_OWNER_EMAIL`, `MIRA_PILOT_APPROVAL_REQUIRED` and `RESEND_API_KEY` into
the staging `mira-hub` service (all default empty = off / no-op; an empty
`PLG_POSTHOG_HOST` falls back to `https://us.i.posthog.com` in code).

`docker-compose.saas.yml` (production) is **not** changed. Production wiring is
a separate, owner-authorized PR; until it lands, setting the Doppler keys in
`factorylm/prd` does nothing for the Hub.

## Test-event checklist (staging, before any ads run)

Run this only after BOTH (a) this PR has merged and deployed to staging, and
(b) `PLG_POSTHOG_KEY` is set in `factorylm/stg`.

1. `curl -s https://app-staging.factorylm.com/api/version` — confirm the deployed
   SHA includes this PR.
2. Register a brand-new account at the staging signup URL with a UTM query
   string, e.g. `https://app-staging.factorylm.com/signup?utm_source=test&utm_medium=checklist&utm_campaign=pilot-funnel-verify`.
3. In the PostHog project, confirm one `pilot_application_submitted` event
   landed with `distinct_id` equal to the new tenant id and
   `properties.utm_source == "test"`.
4. Query `pilot_applications` on staging (read-only `db-inspect.yml`, or
   `psql` against `factorylm/stg` — never prod) and confirm one row for that
   tenant with the same UTM values and `has_gclid=false`.
5. With `MIRA_PILOT_APPROVAL_REQUIRED=1` in `factorylm/stg`, repeat step 2 and
   confirm an email lands at `PILOT_OWNER_EMAIL` (or Mike's staging test inbox)
   with the applicant's email, name, tenant name, UTM fields, and the
   `POST /api/admin/pilots/<id>/approve` line as plain text (not a link).
6. Register the SAME email again (expect `409 account already exists`) and
   confirm NO second PostHog event, DB row, or email fired.
7. Only after 1–6 pass on staging: set `PLG_POSTHOG_KEY` (and the other three
   vars as needed) in `factorylm/prd`, confirm the prod compose deploy picked
   them up, and repeat steps 2–3 once against a disposable prod test account
   before turning on any ad spend.

## Known gaps (not fixed by this PR — see PR #4877 body)

- Google-OAuth and magic-link signups (`mira-hub/src/auth.ts`, which also
  calls `ensureUserAndTenant`) do not go through `/api/auth/register` and so
  get no attribution row, no event, and no owner email.
- `isPilotApprovalRequired()` is duplicated here from
  `mira-hub/src/capabilities/pilot-access.ts` (PR #4882, not yet on `main`).
  Consolidate once #4882 merges.
