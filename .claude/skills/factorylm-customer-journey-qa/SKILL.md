---
name: factorylm-customer-journey-qa
description: "Run safe, repeatable FactoryLM customer-journey QA across public marketing, signup/login auth entry, workspace/project wizard, manual upload isolation, and component confirmation gates using existing browser and Playwright/Vitest infrastructure without Skydive. Use when asked to test FactoryLM as a customer or technician, walk the live or staging web journey, reverify login/magic-link/wizard/upload observations, or produce an evidence-backed journey receipt."
---

# FactoryLM Customer Journey QA

> **Guidance loads automatically; actions ask first.** Read-only public surface checks, health/SHA verification, and offline test suites may run immediately when testing is requested. Requesting login emails, creating test projects, uploading files, or filing GitHub issues require explicit user confirmation naming the target environment and test account.

Reusable procedure for any agent (Claude Code, Codex, Antigravity) to test the FactoryLM web customer journey without Skydive, while keeping **simulated UI checks**, **existing-account checks**, **fresh-customer onboarding**, **billing**, and **real field verification** strictly separate.

## Trigger

Use this skill when asked to:
- Test FactoryLM as a prospective customer or technician on `factorylm.com`, `app.factorylm.com`, staging, or local dev.
- Reverify auth entry (magic links, Google OAuth, password, signup eligibility), New-Project wizard stability, PDF upload isolation, or component identity gates.
- Produce a repeatable, redacted QA receipt with explicit `VERIFIED` / `FAILED` / `UNVERIFIED` statuses.

For deep verification of MIRA answers against cited manual pages and safety warnings, co-activate `technician-manual-citation-safety-qa` and `mira-industrial-safety`.

## Prerequisites

1. **Confirm target environment & build SHA first** (`docs/environments.md`). Never trust a failure without pinning live `/api/health/` (`status`, `version`, `gitSha`, `builtAt`).
2. **Choose available browser/test infrastructure** (do not install new software):
   - **Live interactive UI:** built-in browser agent / Playwright MCP (`browser_*`) for read-only surface checks and authenticated workspace walkthroughs.
   - **Automated read-only surface V&V:** `mira-hub/tests/e2e/vv-surface-acceptance.spec.ts` (Playwright).
   - **Public smoke / console+network capture:** `tools/qa/qa_browser_smoke.mjs`, `tools/qa/capture_console_network.mjs`, `tools/qa/upload_manual_smoke.mjs`, `tools/browser_harness.py`.
   - **Authenticated staging session capture:** `mira-hub/scripts/capture-review-session.ts` (see `mira-hub/docs/authenticated-review.md` — staging only, never commit session JSON).
   - **Offline/local regression checks:** `mira-hub/tests/e2e/v3-new-project-setup.spec.ts`, `mira-hub/src/capabilities/__tests__/magic-link-return.test.ts`, `mira-hub/src/app/(hub)/api/auth/magic-link/__tests__/route.test.ts`.
3. **Authorization & test-account boundary:** Confirm which environment (`dev`, `staging`, or read-only `production`) and authorized test account (if any) are in scope. If no authorized authenticated session exists, run Pass 0 + Pass 1 and mark Pass 2–3 `UNVERIFIED (auth-gated)`.

## Verification Boundary (Never Conflate)

| Claim Type | What It Proves | What It Does NOT Prove |
|---|---|---|
| **Simulated / Offline UI Check** | Local bundle/route/stub logic (`vitest`, stubbed Playwright). | Live deployment, real email delivery, live DB/retrieval, or field safety. |
| **Live Public / Unauth Check** | Live build SHA, HTTP status, entry CTAs, auth wall (`/v3/` -> `/login`, `/api/documents` -> `401`), layout/console health. | Signed-in workspace, manual ingest, or RAG citations. |
| **Live Existing-Account UI Check** | Authenticated UI behavior on an existing workspace. | Fresh-customer onboarding, new-document isolation (if reusing an existing PDF), billing, or physical acceptance. |
| **Real Field Verification** | Real technician on physical equipment with confirmed nameplate/identity and real shift handoff. | Cannot be claimed from any browser or agent run. |

## Safe Test Workflow

### Pass 0 — Pin Live Build & Guardrails
1. Fetch `<HUB_URL>/api/health/` and record exact `status`, `version`, `gitSha`, `builtAt`, and `approvedRetrievalEnforced`.
2. Verify `<HUB_URL>/api/documents` returns `401` when unauthenticated (tenant gate holds).
3. If `gitSha` does not match the expected commit/tag, stop and note the mismatch before classifying any failure as a regression (see `qa` skill).

### Pass 1 — Public Customer Entry & Auth Surfaces (Read-Only Safe)
1. Visit `<WEB_URL>/` (`https://factorylm.com/`): verify HTTP 200, `<title>`, visible customer-entry CTAs (`/login/`, `/signup/`), zero console/page errors, and zero horizontal overflow.
2. Visit `<HUB_URL>/v3/`: verify unauthenticated redirect to `/login/?callbackUrl=%2Fv3%2F` (or note if an authorized session is already active; never dump private tenant data).
3. Inspect `<HUB_URL>/login/` and `<HUB_URL>/signup/`: verify visible auth paths (Google OAuth, email magic link, password toggle, signup eligibility copy + consent gate), zero console errors, and zero horizontal overflow.
4. Do **not** submit signup/login forms or request magic-link emails unless explicitly authorized for that test account.

### Pass 2 — Auth Flows & Workspace Setup (Authorized Test Session Only)
If no authorized session/credentials are available, mark every item below `UNVERIFIED (auth-gated)` and stop.
1. **Auth entry reverification:** Check magic-link redemption (fresh link clicked once within stated validity vs expired/replay rejection), Google OAuth after explicit sign-out, password sign-in, and existing-vs-new-email signup neutrality. Remember: an existing-account neutral response can mask delivery errors and does not prove new-user onboarding.
2. **New-Project wizard stability:** Open New Project and watch the machine selector while options load asynchronously. Check for layout reflow under the pointer and confirm switching machine selection (e.g., `GS10` -> `General`) clears or updates the suggested project name instead of leaving a stale machine name.
3. **Prior observations:** Review [references/prior-observations.md](references/prior-observations.md) before testing; treat every item there as a hypothesis to **reverify**, never as proof of current state.

### Pass 3 — Manual Upload Isolation & Component Identity Gate (Authorized Test Session Only)
1. **Fresh vs duplicate upload:** Distinguish attaching an already-indexed workspace PDF (or re-uploading a duplicate copy) from uploading a genuinely new synthetic manual (e.g., `dogfood-output/samples/powerflex-fault-code-sample.pdf` if present). Never claim new-document isolation from a duplicate file.
2. **Unconfirmed component gate:** If testing an explicitly synthetic/fictitious component (e.g., `QA-VFD`), leave its identity **unconfirmed** and verify MIRA does not make manual-grounded asset-specific claims before confirmation (ADR-0040 I3/I5). Never confirm a fictitious physical identity or approve/save a fictitious verified passdown.
3. Hand off manual-grounded Q&A, citation page verification, and safety checks to `technician-manual-citation-safety-qa`.

## Using Existing Repo Test Infrastructure

Run from the repository root (confirm `python3` is 3.11+, e.g., `/opt/homebrew/bin/python3`, and use `node ./node_modules/vitest/vitest.mjs` if `bun` hits sandbox cwd limits):

```bash
# 1. Read-only live V&V surface check (Playwright; no auth, no mutations)
cd mira-hub && HUB_URL=https://app.factorylm.com WEB_URL=https://factorylm.com \
  npx playwright test tests/e2e/vv-surface-acceptance.spec.ts

# 2. Public-page smoke / console + network capture (writes to dogfood-output/qa-runs/)
node tools/qa/qa_browser_smoke.mjs https://factorylm.com/
node tools/qa/capture_console_network.mjs https://app.factorylm.com/login/

# 3. Offline magic-link route & return-path unit checks (hermetic)
cd mira-hub && node ./node_modules/vitest/vitest.mjs run \
  src/capabilities/__tests__/magic-link-return.test.ts \
  "src/app/(hub)/api/auth/magic-link/__tests__/route.test.ts"

# 4. Self-healing browser harness hermetic self-test (no network)
uv run tools/browser_harness.py --selftest
```

## Stop Conditions (Hard Boundaries)

Stop immediately and mark the affected check `UNVERIFIED` or `BLOCKED` if any of the following occur:
- **Access / Auth block:** No authorized test session or credentials; never bypass authentication, forge cookies/tokens, or guess credentials.
- **Real customer data risk:** Any action that would alter real customer tenants, work orders, assets, or production data.
- **Fictitious physical claims:** Never confirm a fictitious equipment identity as real, never claim a physical repair, and never save or approve a fictitious verified passdown.
- **Commercial / side-effect actions:** Never run real purchases, Stripe checkouts, subscriptions, cancellations, deployments, pushes, publishes, software installs, or product-code edits during QA.
- **Secret exposure:** Never write cookies, `storageState` JSON, magic-link tokens, passwords, API keys, or private tenant PII into skill files, receipts, logs, or issues.

## Evidence & Reporting

Use the redacted receipt structure in [references/evidence-template.md](references/evidence-template.md). Every report must state:
1. Target environment, exact URLs visited, and live `/api/health/` version + `gitSha`.
2. Verification boundary (what was simulated/UI/public vs authenticated vs untested field/commercial).
3. Step-by-step results with explicit status (`VERIFIED`, `FAILED`, `UNVERIFIED`, `NOT_RUN`), evidence paths/screenshots, and console/network error counts.
4. Limitations, unverified areas, and the single clearest next action.

## References

- Prior Skydive & live UI observations (reverify, do not assume): [references/prior-observations.md](references/prior-observations.md)
- Redacted QA receipt & findings template: [references/evidence-template.md](references/evidence-template.md)
- Related skills: `technician-manual-citation-safety-qa`, `qa`, `web-review`, `mira-industrial-safety`
