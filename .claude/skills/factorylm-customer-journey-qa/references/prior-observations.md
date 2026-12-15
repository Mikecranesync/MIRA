# Prior Customer-Journey Observations (Reverify — Not Current Proof)

> **Important:** The notes below are **historical prior observations** from a single live Chrome session on `2026-12-14` (~7:30–7:37 p.m. ET, `app.factorylm.com`, UI build `v3.500.1` / `c1351f8`) on an existing account. They are **starting hypotheses to reverify**, never proof of current product state, new-customer onboarding, payment, deployment, or field acceptance.

## 1. Auth & Signup Observations

| Area | Prior Observation (2026-12-14) | Reverification Focus |
|---|---|---|
| **Email magic link (`/login` -> `/magic/`)** | Reproduced twice: two fresh links requested from `/login` arrived by email and were each clicked once within ~15 seconds, yet both `/magic/` pages reported `"Link expired or already used"` despite emails stating 15-minute validity. No workspace was reached. Cause unknown (email-scanner prefetch vs token handling not yet isolated). | Reverify with an authorized test mailbox; inspect whether `/magic/` consumes tokens on `GET` vs explicit `POST` (compare with `mira-hub/src/app/magic/page.tsx` and `mira-hub/scripts/verify-free-technician-http.py`). |
| **Signup for existing address** | Returned a neutral eligibility message; no setup email appeared in mailbox search. Existing-account behavior and delivery failures can both be masked. | Do not report existing-address signup as a new-user defect. Test genuinely fresh onboarding only with an authorized throwaway/test address on staging or approved target. |
| **Google OAuth** | User previously reported Google OAuth failing; after explicit sign-out, Google sign-in succeeded into the existing workspace in Chrome. | Reverify on existing account; note that existing-workspace OAuth still leaves **new-user OAuth** untested. |
| **Password sign-in** | Reached the existing workspace cleanly. | Use as control baseline when authorized; never store or print passwords. |

## 2. Workspace, Wizard & Upload Observations

| Area | Prior Observation (2026-12-14) | Reverification Focus |
|---|---|---|
| **New-Project wizard reflow & stale name** | Observed once: machine list initially showed only `General`, then loaded more choices and reflowed under the pointer so a click intended for `General` landed on `GS10`. Switching back to `General` left the auto-filled `GS10` suggested project name intact. | Reverify under normal and throttled network timing: confirm whether async option loading shifts layout and whether switching machine resets/updates the suggested name. |
| **PDF upload vs duplicate source** | Selecting a local 2.8 MB copy of the existing ABB ACS150 manual in a new `General` project (`QA PDF Upload Journey`) opened with one selected source and answered title/doc number citing p. 2. Because the file duplicated an existing workspace source, it did **not** prove new-document isolation or fresh-customer onboarding. | To claim new-document upload isolation, test a genuinely unseen synthetic PDF in a fresh project and confirm retrieval comes from the newly uploaded source, not a pre-existing workspace source. |
| **Unconfirmed fictitious component** | Saving a fictitious `QA-VFD` component as unconfirmed caused MIRA to decline answering from its manuals until identity confirmation. No physical identity or repair was confirmed. | Reverify that unconfirmed synthetic components still gate manual-grounded asset-specific claims without blocking safe general guidance (ADR-0040 I2/I3/I5). |

## 3. Explicitly Untested Scope (Keep Marked `UNVERIFIED` Until Proven)

- Genuinely new-customer signup, email delivery, and first-time OAuth onboarding.
- Payment, post-purchase access provisioning, and cancellation (never run real purchases).
- Real technician physical inspection, repair verification, and shift passdown approval.
