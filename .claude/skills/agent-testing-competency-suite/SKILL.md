---
name: agent-testing-competency-suite
description: "Execute and verify FactoryLM's 9-competency autonomous agent testing suite (browser navigation, clicking, typing, authentication, file uploads, screenshots, error detection, citation navigation, and authorized Android staging device manipulation) plus controlled fault-injection RED->GREEN proof. Use when verifying autonomous QA readiness, running staging+Android competency checks, proving defect detection via fault injection, or checking release-gate test evidence."
---

# Agent Testing Competency Suite (C1–C9)

> **Guidance loads automatically; actions ask first.** Running the hermetic local-fixture suite, fault-injection proof, and read-only production health/surface checks is safe when testing is requested. State-changing staging runs (`--mode staging`), Android device runs (`com.factorylm.mira.staging`), and opening/updating draft PRs require explicit authorization naming the environment/device.

Reusable, executable verification suite proving that an agent (Antigravity, Codex, or Claude Code) can operate and verify FactoryLM autonomously without human hand-holding — reusing existing repo tools (`mira-hub/node_modules/playwright`, `tools/qa/lib.mjs`, `tools/mobile-e2e/device.py`, `mira-hub/tests/e2e/vv-surface-acceptance.spec.ts`) with zero redundant frameworks.

## Trigger

Use this skill when asked to:
- Prove or re-verify autonomous agent testing competencies (C1–C9).
- Run live staging verification with designated synthetic accounts (`dana@synthetic.test`, `carlos@synthetic.test` via Doppler `factorylm/dev`) and/or authorized Android staging verification (`com.factorylm.mira.staging`).
- Run controlled fault-injection verification (RED defect detection -> GREEN repair pass).
- Produce machine-readable competency receipts for a draft PR or release gate.

## Prerequisites

1. **Node & existing Playwright install:** Reuse `mira-hub/node_modules/playwright` (no `npm install` needed). On macOS use `/opt/homebrew/bin/node` and Python 3.11+ (`/opt/homebrew/bin/python3` or `python3.12`).
2. **Staging credentials (state-changing web runs only):** Load from Doppler `factorylm/dev` (`SYNTHETIC_DANA_PASSWORD` or `SYNTHETIC_CARLOS_PASSWORD`) via `doppler run --project factorylm --config dev -- ...`. Never print or commit passwords or session cookies.
3. **Android device (C9 only):** Check `adb devices -l`. Target ONLY `com.factorylm.mira.staging` (`MIRA_PKG=com.factorylm.mira.staging`). If no ADB device is attached, C9 reports `UNVERIFIED` honestly — never fake a pass.

## The 9 Executable Competencies

| ID | Competency | Observable Success Criteria | Evidence Retained |
|---|---|---|---|
| **C1** | Browser navigation | `/api/health/` 200 + `status=ok` + 40-hex `gitSha`; `/v3/` redirects unauth -> `/login/`. | `summary.json` health & landed URL |
| **C2** | Clicking | Real click reveals hidden password form / triggers UI state change. | `01-*-login.png` + DOM visibility |
| **C3** | Typing | Real `.fill()` on login + notebook composer echoes typed query into transcript. | `summary.json` typed echo |
| **C4** | Authentication | Real credentials submit issues `session-token` cookie + `/api/me/` 200 + lands on `/v3/`. | `02-*-authenticated.png` + redacted `/api/me/` |
| **C5** | File uploads | Real `<input type="file">` `setInputFiles` uploads synthetic PDF -> HTTP 2xx + listed in UI. | `03-*-upload.png` + HTTP status |
| **C6** | Screenshots | All stage PNGs exist, `> 1 KB`, and pass PNG magic-byte verification (`89 50 4E 47`). | PNG files + byte sizes in `summary.json` |
| **C7** | Error detection | Positive control catches unauth `/api/documents` `401`; zero uncaught `pageerror`/5xx on happy path. | `console.json` + `network-failures.json` |
| **C8** | Citation navigation | Clicking citation chip opens viewer to exact cited page with claim & safety warnings verified. | `04-*-citation*.png` + viewer DOM state |
| **C9** | Android manipulation | `tools/mobile-e2e/device.py` preflight -> launch `com.factorylm.mira.staging` -> foreground focus guard -> safe read-only About UI click + `BACK` -> `restore`. | `android/*.png` + device/version/16KB compat report |

## Safe Executable Workflow

```bash
# 1. Hermetic local-fixture + controlled fault-injection RED->GREEN proof (CI / release gate, no secrets)
/opt/homebrew/bin/node tools/qa/agent_competency_suite.mjs --mode fault-injection-proof

# 2. Single clean local-fixture run (or inject one controlled defect: citation-wrong-page | console-error | upload-500 | missing-safety)
/opt/homebrew/bin/node tools/qa/agent_competency_suite.mjs --mode local-fixture --defect none
/opt/homebrew/bin/node tools/qa/agent_competency_suite.mjs --mode local-fixture --defect citation-wrong-page

# 3. Full live Staging + Android staging tablet competency run (uses designated synthetic manager account)
doppler run --project factorylm --config dev -- \
  /opt/homebrew/bin/node tools/qa/agent_competency_suite.mjs --mode staging

# 4. Live Staging only (headless CI / no Android attached)
doppler run --project factorylm --config dev -- \
  /opt/homebrew/bin/node tools/qa/agent_competency_suite.mjs --mode staging --skip-android

# 5. Validate shared skill discovery across Claude Code, Codex, and Antigravity
/opt/homebrew/bin/python3 tools/skills_lint.py
```

## Stop Conditions (Hard Boundaries)

- **Never run `--mode staging` against production (`app.factorylm.com`)** — the runner refuses non-staging/non-loopback hosts.
- **Never target `com.factorylm.mira` (prod) on Android** — use `com.factorylm.mira.staging` only, always check `device.guard()`, never sign out or alter user data, and always run `device.restore()` in `finally`.
- **Never claim physical repair, save fictitious verified passdowns, bypass auth, install software, purchase, deploy, or merge.**
- **Never commit raw screenshots containing real account emails/PII or session cookies/passwords.** Commit only redacted JSON/Markdown receipts.

## Evidence & Release-Gate Integration

- Hermetic `--mode fault-injection-proof` runs in CI without secrets to prove the verifier detects controlled regressions (`citation-wrong-page`, `console-error`, `upload-500`, `missing-safety`) and passes when repaired.
- Pair with `factorylm-customer-journey-qa` (public/auth/wizard/upload journey) and `technician-manual-citation-safety-qa` (source-page claim & safety-warning completeness audit).
- Retain redacted run receipts under `docs/qa-evidence/<YYYY-MM-DD>-<slice>/` on a draft PR branch.
