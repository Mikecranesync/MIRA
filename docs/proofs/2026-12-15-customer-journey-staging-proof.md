# FactoryLM Customer Journey Visual Proof & Repair Report (2026-12-15)

**Environment:** Staging (`https://staging.factorylm.com` + `https://app-staging.factorylm.com`)
**Deployed Revision Tested:** `mira-hub v3.500.1`, `gitSha: c1351f8f7ade6e1796069f44f7545c02e94aed12` (`builtAt: 2026-12-14T09:04:01Z`, `canonicalSeam: true`)
**Run Timestamp (UTC):** `2026-12-15T02:33Z – 02:35Z`
**Browser Engine:** Real `/usr/bin/google-chrome` via Playwright (`1440×900` desktop, `390×844` mobile)
**Local Candidate Branch (UN-DEPLOYED):** `fix/customer-journey-magic-citation-wizard` (branched from `c1351f8f7ade6e1796069f44f7545c02e94aed12`)
**Independent Codex Review:** **BLOCKED / NOT RUN** (no `codex` CLI binary or OpenAI/ChatGPT Codex credentials in this VM; Antigravity did NOT substitute its own review)
**Production Launch Recommendation:** **NO-GO**

> **Strict Separation:** Live screenshots and HTTP checks below were captured against **deployed staging (`c1351f8`)**. Code fixes and regression tests on `fix/customer-journey-magic-citation-wizard` are **un-deployed local candidate changes** and do not prove deployed staging behavior until merged, reviewed by independent Codex, deployed to staging, and re-run on the new generation.

---

## 1. Live Staging API & Routing Checks (`c1351f8`, non-destructive)

| Check | URL | Expected | Actual | Result |
|---|---|---|---|---|
| Hub health & SHA | `GET https://app-staging.factorylm.com/api/health/` | `200`, `status: "ok"`, 40-char `gitSha` | `200`, `status: "ok"`, `gitSha: c1351f8...`, `v3.500.1` | **PASS** |
| Marketing health | `GET https://staging.factorylm.com/api/health` | `200`, `status: "ok"` | `200`, `status: "ok"` | **PASS** |
| Tenant gate (`/api/documents/`) | `GET https://app-staging.factorylm.com/api/documents/` | `401` unauthenticated | `401` (bare `/api/documents` `308` → `/api/documents/` → `401`) | **PASS** |
| Signup policy | `GET https://app-staging.factorylm.com/api/public/signup-policy/` | `200`, `free_technician` | `200`, `kind: "free_technician"`, `requiresApproval: false` | **PASS** |
| Agreement gate (API) | `POST https://app-staging.factorylm.com/api/public/onboarding/` (`accepted: false`) | `400` before DB/email | `400` | **PASS** |
| Staging alias `/buy` | `GET https://staging.factorylm.com/buy` | `302` to `/pricing` on staging | `302` → `/pricing` | **PASS** |
| Retired checkout route | `POST https://staging.factorylm.com/api/checkout/start` | `410 Gone` | `410` | **PASS** |
| Billing portal auth gate | `GET https://staging.factorylm.com/api/billing-portal` | `401` unauthenticated | `401` | **PASS** |
| **Staging alias `/api/health/`** | `GET https://staging.factorylm.com/api/health/` | Stay on `staging.factorylm.com` | **`301` → `https://factorylm.com/api/health` (escapes to production)** | **FAIL** |
| **Staging alias `/fault-sheet/`** | `GET https://staging.factorylm.com/fault-sheet/` | Stay on `staging.factorylm.com` | **`301` → `https://factorylm.com/fault-sheet` (escapes to production)** | **FAIL** |
| **Stripe checkout (Solo Tech)** | `GET https://staging.factorylm.com/api/checkout/session?product=solo-tech` | `303` → `checkout.stripe.com` | **`303` → `/pricing?checkout=error` (`STRIPE_PRICE_SOLO_MONTHLY` unset)** | **FAIL** |
| **Stripe checkout (Plant Team)** | `GET https://staging.factorylm.com/api/checkout/session?product=plant-team` | `303` → `checkout.stripe.com` | **`303` → `/pricing?checkout=error` (`STRIPE_PRICE_PLANT_MONTHLY` unset)** | **FAIL** |

---

## 2. Live Staging Browser Visual Proof (`c1351f8`, Desktop `1440×900` & Mobile `390×844`)

Zero uncaught `pageerror`s and zero horizontal overflow (`scrollWidth <= innerWidth + 2`) across every rendered staging page below.

| Milestone | URL | Expected | Actual | Result | Desktop Evidence | Mobile Evidence |
|---|---|---|---|---|---|---|
| Discovery — Homepage | `https://staging.factorylm.com/` | `200`, zero overflow, CTA targets staging Hub | `200`, `Start free` → `https://app-staging.factorylm.com/signup/`, zero overflow | **PASS** | [`desktop-01-staging-home.png`](2026-12-15-customer-journey-staging-proof/desktop-01-staging-home.png) | [`mobile-01-staging-home.png`](2026-12-15-customer-journey-staging-proof/mobile-01-staging-home.png) |
| Discovery — MIRA page | `https://staging.factorylm.com/mira` | `200`, zero overflow | `200`, H1 `"Turn maintenance knowledge into plant intelligence."`, zero overflow | **PASS** | [`desktop-02-staging-mira.png`](2026-12-15-customer-journey-staging-proof/desktop-02-staging-mira.png) | [`mobile-02-staging-mira.png`](2026-12-15-customer-journey-staging-proof/mobile-02-staging-mira.png) |
| Pricing & Self-Serve Checkout | `https://staging.factorylm.com/pricing` | Option B cards with Stripe Checkout buttons for Solo Tech & Plant Team | Option B renders cleanly, **but Solo Tech ($29) and Plant Team ($499) fall back to `Talk to us` (`mailto:mike@factorylm.com`) because staging Stripe price IDs are unset** | **FAIL** | [`desktop-03-staging-pricing.png`](2026-12-15-customer-journey-staging-proof/desktop-03-staging-pricing.png) | [`mobile-03-staging-pricing.png`](2026-12-15-customer-journey-staging-proof/mobile-03-staging-pricing.png) |
| Checkout Error Recovery | `https://staging.factorylm.com/pricing?checkout=error` | Graceful warning banner | Renders `"Checkout couldn't start right now. Stripe checkout may not be configured on this environment yet."` | **PASS** | [`desktop-04-staging-pricing-checkout-error.png`](2026-12-15-customer-journey-staging-proof/desktop-04-staging-pricing-checkout-error.png) | — |
| Auth Gate (`/v3/` unauth) | `https://app-staging.factorylm.com/v3/` | Redirect unauthenticated visitor to `/login/` | Clean redirect to `/login/?callbackUrl=%2Fv3%2F` | **PASS** | [`desktop-05-staging-v3-redirect-login.png`](2026-12-15-customer-journey-staging-proof/desktop-05-staging-v3-redirect-login.png) | [`mobile-05-staging-v3-redirect-login.png`](2026-12-15-customer-journey-staging-proof/mobile-05-staging-v3-redirect-login.png) |
| Signup & Agreement Gate | `https://app-staging.factorylm.com/signup/` | Renders cleanly; submit disabled until agreement checked | Renders `"Start your free MIRA workspace"`; `"Email me a setup link"` disabled until checkbox ticked | **PASS** | [`desktop-06-staging-signup.png`](2026-12-15-customer-journey-staging-proof/desktop-06-staging-signup.png) · [`desktop-06b`](2026-12-15-customer-journey-staging-proof/desktop-06b-staging-signup-agreement-gate.png) | [`mobile-06-staging-signup.png`](2026-12-15-customer-journey-staging-proof/mobile-06-staging-signup.png) · [`mobile-06b`](2026-12-15-customer-journey-staging-proof/mobile-06b-staging-signup-agreement-gate.png) |
| Login — Magic-Link Request | `https://app-staging.factorylm.com/login/` | Neutral confirmation for nonexistent synthetic email (zero DB/email write) | Shows `"Check your inbox — If an account exists for ..., a sign-in link is on its way. Send again"` | **PASS** | [`desktop-07a-staging-login-magic-sent.png`](2026-12-15-customer-journey-staging-proof/desktop-07a-staging-login-magic-sent.png) | [`mobile-07a-staging-login-magic-sent.png`](2026-12-15-customer-journey-staging-proof/mobile-07a-staging-login-magic-sent.png) |
| **Login — Google OAuth** | `https://app-staging.factorylm.com/login/` → `Continue with Google` | Redirects cleanly to Google account chooser | **Google returns `Access blocked: This app's request is invalid — Error 400: redirect_uri_mismatch`** (`app-staging.factorylm.com` callback missing from Google OAuth client) | **FAIL** | [`desktop-07b-staging-google-oauth-error400.png`](2026-12-15-customer-journey-staging-proof/desktop-07b-staging-google-oauth-error400.png) | [`mobile-07b-staging-google-oauth-error400.png`](2026-12-15-customer-journey-staging-proof/mobile-07b-staging-google-oauth-error400.png) |
| Login — Password Error Recovery | `https://app-staging.factorylm.com/login/` | Graceful inline error on wrong credentials | Shows `"Email or password is incorrect."` inline without crash | **PASS** | [`desktop-07c-staging-login-password-error.png`](2026-12-15-customer-journey-staging-proof/desktop-07c-staging-login-password-error.png) | [`mobile-07c-staging-login-password-error.png`](2026-12-15-customer-journey-staging-proof/mobile-07c-staging-login-password-error.png) |
| Magic Link — Expired/Invalid Recovery | `https://app-staging.factorylm.com/magic/#token=synthetic-...` | Strips `#token=` fragment, renders expired error + `"Back to login"` | Fragment stripped (`hash === ""`), shows `"Link expired or already used"` with working `/login` link | **PASS** | [`desktop-08-staging-magic-expired-recovery.png`](2026-12-15-customer-journey-staging-proof/desktop-08-staging-magic-expired-recovery.png) | [`mobile-08-staging-magic-expired-recovery.png`](2026-12-15-customer-journey-staging-proof/mobile-08-staging-magic-expired-recovery.png) |
| Public Quickstart Surface | `https://app-staging.factorylm.com/quickstart/` | Renders cleanly (no LLM submit triggered to avoid unauthorized spend) | `200`, `"Ask MIRA — get a grounded answer in 60 seconds."`, zero overflow | **PASS (render only)** | [`desktop-09-staging-quickstart.png`](2026-12-15-customer-journey-staging-proof/desktop-09-staging-quickstart.png) | [`mobile-09-staging-quickstart.png`](2026-12-15-customer-journey-staging-proof/mobile-09-staging-quickstart.png) |

### Milestones Blocked on Deployed Staging (Not Demonstrated End-to-End)

1. **Fresh-account email verification & magic-link sign-in completion**: Blocked — no synthetic email inbox / Resend capture / staging DB credentials in this VM.
2. **Authenticated workspace journey** (project wizard without accidental equipment selection, uploading equipment info/photos/manuals, grounded troubleshooting + opening citations to exact manual pages, sign-out & return work recovery): Blocked — no staging test-account credentials in this VM, and our 3 code fixes on `fix/customer-journey-magic-citation-wizard` are not yet deployed to staging.
3. **Stripe test-mode purchase, paid entitlement activation, and subscription cancellation**: Blocked — `STRIPE_PRICE_SOLO_MONTHLY` and `STRIPE_PRICE_PLANT_MONTHLY` are unset on staging (pricing buttons render `Talk to us` and `/api/checkout/session` redirects 303 to `/pricing?checkout=error`), and `fix/launch-readiness-5patch-stack` is not yet merged/deployed.

---

## 3. Local Candidate Repairs (`fix/customer-journey-magic-citation-wizard`, UN-DEPLOYED)

All 13 modified/added code and test files stay strictly within open canonical/capability/API/audited-lib paths (zero guarded legacy UI files touched).

1. **Magic-link client resilience & observability**:
   - `mira-hub/src/factorylm-ui/usePrivateLinkToken.ts`: Per-path in-memory cache so Suspense/StrictMode remounts after `history.replaceState` strips `#token=...` still recover the token.
   - `mira-hub/src/capabilities/magic-link-return.ts`: Per-document `WeakMap` + in-flight single-flight deduplication, `waitForActiveDocument` (defers prerender/hidden prefetches), and `isAutomatedLinkScanner` UA guard.
   - `mira-hub/src/lib/users.ts`: Privacy-safe `console.warn` when `redeemLoginToken` refuses due to `CredentialReviewRequiredError` (`password_provenance = 'unknown'` security policy preserved intact).
   - Regression suite: `mira-hub/src/capabilities/__tests__/magic-link-lifecycle.test.ts` (15 tests).
2. **Document-metadata citation grounding (Micro810 title + publication number)**:
   - `mira-hub/src/capabilities/document-metadata-grounding.ts`: Classifies manual title / publication-number asks, extracts printed front-matter title & pub number, rejects unsupported body/troubleshooting citations (e.g. p.38), and deterministically repairs citations to exact supporting pages (p.1/p.2).
   - `mira-hub/src/lib/manual-rag.ts`: Adds tenant/node/doc/approval-scoped `/* front-matter */` lane (pages 1–3) and preserves cover lexemes for metadata asks.
   - `mira-hub/src/app/api/equipment-notebooks/[id]/chat/route.ts`: Wires metadata directive + pre-display support gate.
   - Regression suites: `document-metadata-grounding.test.ts` (14 tests) + `document-metadata-grounding.route.test.ts` (2 end-to-end `POST` route tests).
3. **Project wizard (`NewProjectSetup`) layout stability & stale-name cleanup**:
   - `mira-hub/src/factorylm-ui/NewProjectSetup.tsx`: Moves async loading/error/empty notices below `General (no machine)` and top-anchors dialog (`margin: "min(6vh, 48px) auto auto"`).
   - `mira-hub/src/factorylm-ui/new-project-setup-logic.ts`: Tracks `suggestedName` so switching back to `General` clears untouched auto-filled machine names while preserving manually typed names (superset of historical `cursor/fix-5611-wizard-name-autofill-4b29`).
   - Regression suites: `NewProjectSetup.test.tsx` (18 tests) + `new-project-setup-logic.test.ts` (78 tests).

**Local Build & Test Verification Receipts:**
- `cd mira-hub && npm run build`: **PASS** (exit 0, Turbopack + TypeScript clean).
- Targeted Vitest regression matrix (7 files): **353/353 passed** in 5.46s (earlier expanded run: 17/17 files, 2,097/2,097 passed).
- ESLint on all touched files: **0 errors, 0 warnings**.
- `tsc --noEmit` on touched files: **0 errors**.
- `git diff --check`: **clean (exit 0)**.
- `python3 tools/verify_agent_symbols.py --base origin/main`: **clean (exit 0)**.

---

## 4. Independent Codex Hyper Serial Review & Release-Train Coordination

- **Codex CLI status in this VM:** `codex` binary not installed; no OpenAI/ChatGPT Codex auth in environment (per `docs/adversarial-review-workflow.md`, Codex runs locally on a developer host such as CHARLIE or BRAVO; no OpenAI keys in repo/CI).
- **Required trusted-base command once a PR is opened with owner approval:**
  ```bash
  PR=<pr-number>
  BASE_SHA="$(gh pr view "$PR" --json baseRefOid --jq .baseRefOid)"
  git fetch origin "$(gh pr view "$PR" --json baseRefName --jq .baseRefName)"
  git show "$BASE_SHA:scripts/adversarial-review-trusted.sh" | bash -s -- "$PR"
  ```
- **Overlap with `#5232` release-train branches (no duplicate work):**
  - `origin/fix/launch-readiness-5patch-stack` (`2aa00b19`, BRAVO Codex Desktop): Does **not** contain our magic-link, metadata-citation, or wizard fixes; shares 3 files (`chat/route.ts`, `manual-rag.ts`, `users.ts`) for clean rebase sequencing.
  - `origin/test/5232-staging-surface-evidence` (`460a5885`, BRAVO Codex Desktop): Independently corroborated the exact `/api/health/` and `/fault-sheet/` 301-to-production staging defect re-confirmed above.
- Raw machine-readable capture artifacts: [`results.json`](2026-12-15-customer-journey-staging-proof/results.json), [`extras.json`](2026-12-15-customer-journey-staging-proof/extras.json).
