# Customer Journey QA Evidence Template (Redacted)

> Copy this template for each QA run. Never include passwords, session cookies, magic-link URLs/tokens, API keys, or private tenant/customer PII.

```markdown
## FactoryLM Customer Journey QA Receipt

- **Date / Time (UTC):** YYYY-MM-DDTHH:MM:SSZ
- **Environment:** production (read-only) | staging | local dev
- **Target URLs:** `<WEB_URL>`, `<HUB_URL>`
- **Live Build (`/api/health/`):** `status=<ok>`, `version=<X.Y.Z>`, `gitSha=<40-hex>`, `builtAt=<ISO-8601>`, `approvedRetrievalEnforced=<true|false>`
- **Verification Scope:** public-unauth UI | authenticated existing-account UI | local/offline automated | fresh-customer onboarding (NEVER claim real field verification from a UI run)
- **Tools / Infrastructure Used:** <browser agent / Playwright spec / Vitest / Pytest>
- **Auth State:** unauthenticated | authorized test session (`<role>`, redacted)

### Step-by-Step Results

| # | Area / Route | Action Taken | Status | Evidence (path / screenshot / count) | Notes / Reverification vs Prior Observations |
|---|---|---|---|---|---|
| 1 | `<HUB_URL>/api/health/` | Read JSON | VERIFIED / FAILED | `<response fields>` | Matches expected SHA? |
| 2 | `<WEB_URL>/` | Load public home | VERIFIED / FAILED | `<screenshot path; 0 console errors; overflow check>` | Entry CTAs visible |
| 3 | `<HUB_URL>/v3/` -> `/login/` | Check auth gate & login UI | VERIFIED / FAILED | `<landed URL; screenshot path; 0 console errors>` | Auth options visible |
| 4 | `<HUB_URL>/signup/` | Check signup UI (unsubmitted) | VERIFIED / FAILED | `<screenshot path; 0 console errors>` | Policy/eligibility copy checked |
| 5 | Magic link / OAuth / Password | `<reverified or skipped>` | VERIFIED / FAILED / UNVERIFIED | `<redacted receipt>` | If auth-blocked, state why |
| 6 | New-Project wizard | Check async reflow & stale name | VERIFIED / FAILED / UNVERIFIED | `<screenshot / trace>` | Reverify `General` vs `GS10` name behavior |
| 7 | Manual upload & isolation | Fresh synthetic PDF vs duplicate | VERIFIED / FAILED / UNVERIFIED | `<source count + query check>` | Distinguish duplicate from fresh upload |
| 8 | Component identity gate | Unconfirmed synthetic component | VERIFIED / FAILED / UNVERIFIED | `<reply excerpt>` | Never confirm fictitious physical identity |
| 9 | Billing / real field handoff | Not executed (policy boundary) | UNVERIFIED / NOT_RUN | n/a | Requires separate authorized flow |

### Limitations & Unverified Items
- List every blocked/auth-gated/untested area explicitly as `UNVERIFIED`.
- State explicitly: simulated/UI checks do not establish real physical repair, real customer onboarding, or verified shift passdowns.

### Safety & Secret-Hygiene Confirmation
- [ ] No real customer data altered
- [ ] No authentication bypassed
- [ ] No fictitious physical repair or verified passdown saved
- [ ] No purchases, deploys, pushes, installs, or product-code changes made
- [ ] Zero secrets, tokens, cookies, or private tenant PII in this receipt

### Next Action
- One concrete, bounded next step (and owner/authorization needed if auth-gated).
```
