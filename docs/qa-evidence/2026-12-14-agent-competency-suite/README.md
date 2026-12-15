# Agent Testing Competency Suite — Empirical Verification Receipts (2026-12-14 / 2026-12-15 UTC)

> **Verification Boundary:** All results below document software UI, API, citation-viewer, offline-fixture, and Android staging-app verification only. No physical equipment inspection, live electrical measurement, physical repair, real customer data mutation, purchase, deployment, or verified technician shift passdown was performed. All receipts are redacted (zero passwords, cookies, tokens, or real customer PII).

## 1. Exact Application Revisions & Devices Audited

| Target | URL / Device | Build / Version | Exact Git SHA / Fingerprint |
|---|---|---|---|
| **Production (read-only public check)** | `https://factorylm.com`, `https://app.factorylm.com` | `mira-hub v3.500.1` (built `2026-12-14T21:38:59Z`) | `c1351f8f7ade6e1796069f44f7545c02e94aed12` (`approvedRetrievalEnforced: true`) |
| **Staging (state-changing synthetic QA)** | `https://app-staging.factorylm.com` | `mira-hub v3.500.1` (built `2026-12-14T09:04:01Z`) | `c1351f8f7ade6e1796069f44f7545c02e94aed12` (`approvedRetrievalEnforced: true`, `environment: staging`) |
| **Android Tablet (authorized staging APK)** | Samsung Galaxy Tab S9 FE (`SM-X510`, serial `R52Y20E7ZYB`, USB ADB) | `com.factorylm.mira.staging` `1.2.0` (`versionCode=16`, `debuggable=true`) | Native fingerprint `96ed29ecccc964e2`, active bundle `packaged` |

## 2. Reusable Executable Competency Suite (C1–C9) — Unified Live Staging + Android Run

Executed `tools/qa/agent_competency_suite.mjs --mode staging` against `https://app-staging.factorylm.com` (designated synthetic manager account `dana@synthetic.test` via Doppler `factorylm/dev`) + `com.factorylm.mira.staging` on `R52Y20E7ZYB`: **9/9 PASS (0 failed, 0 unverified)** — see [staging-9of9-receipt.json](staging-9of9-receipt.json).

| ID | Competency | Status | Observable Proof |
|---|---|---|---|
| **C1** | Browser navigation | **PASS** | `/api/health/` 200 `status=ok`, `version=3.500.1`, exact 40-hex `gitSha`; unauth `/v3/` redirected cleanly to `/login/?callbackUrl=%2Fv3%2F`. |
| **C2** | Clicking | **PASS** | Clicked `"Sign in with password"` on `/login/`; hidden password input became visible. |
| **C3** | Typing | **PASS** | Filled credentials form and typed/submitted technician question into `QA 5724 ABB 121940` composer. |
| **C4** | Authentication | **PASS** | Real credentials login issued session cookie; `/api/me/` returned `200` (`role=manager`, synthetic tenant `00000000-0000-0000-0000-000000000099`); landed on `/v3/`. |
| **C5** | File uploads | **PASS** | Created synthetic notebook (`201`), opened `+ Attach` menu, triggered native Playwright `filechooser`, attached freshly generated 2-page `synthetic-competency-vfd.pdf`, confirmed visible in UI. |
| **C6** | Screenshots | **PASS** | 4 live web PNGs (`88 KB–457 KB`) + 3 Android PNGs (`174 KB–211 KB`), all verified valid PNG headers (`89 50 4E 47`). |
| **C7** | Error detection | **PASS** | Positive control caught unauth `GET /api/documents` `401`; zero uncaught `pageerror` and zero `5xx` responses across authenticated happy path. |
| **C8** | Citation navigation | **PASS** | Clicked live citation `[1]` in `QA 5724 ABB 121940` (`EN_ACS355_UM_E_A5.pdf`); PDF viewer drawer opened directly to `p. 2` with rendered PDF iframe (also verified on `S7-1200-SM1232-CM1241-spec-excerpt.pdf` p. 1 and `MicroLogix-1400-1766-UM001P-battery-excerpt.pdf` p. 2 in prior runs). |
| **C9** | Android device manipulation | **PASS** | `tools/mobile-e2e/device.py` preflight -> launched `com.factorylm.mira.staging` -> verified foreground focus guard -> clicked `"About & updates"` via WebView CDP -> verified `App version 1.2.0 (16)` & native fingerprint `96ed29ecccc964e2` -> hardware `BACK` recovery -> `device.restore()` reset rotation & stay-awake. |

## 3. Controlled Fault-Injection Proof (RED -> GREEN)

See [fault-injection-proof.json](fault-injection-proof.json):
- **Automated 4-defect gate (`--mode fault-injection-proof`):**
  - `citation-wrong-page` -> **RED** (exit 1, caught by `C8`)
  - `console-error` -> **RED** (exit 1, caught by `C7`)
  - `upload-500` -> **RED** (exit 1, caught by `C5`, `C7`)
  - `missing-safety` -> **RED** (exit 1, caught by `C8`)
  - Repaired (`none`) -> **GREEN** (exit 0, 8/8 web competencies PASS)
- **Live source-file mutation proof on `tools/qa/competency_fixture_server.mjs`:**
  - Mutated `targetViewerPage` to always open cover page `1` instead of cited page `2`.
  - Ran `--mode local-fixture --defect none` -> **RED (`EXIT_CODE=1`, `C8: FAIL — Cited page mismatch in viewer`, `viewerPageBadge: "Page 1 (p. 1)"` vs expected `"2"`)**.
  - Repaired `competency_fixture_server.mjs` and re-ran identical command -> **GREEN (`EXIT_CODE=0`, 8/8 PASS)**.

## 4. Independent Blind Technician Agent Proof (No Implementation Details Given)

A separate subagent given **only** `.claude/skills/factorylm-customer-journey-qa/SKILL.md` and `.claude/skills/technician-manual-citation-safety-qa/SKILL.md` independently signed into `https://app-staging.factorylm.com` as `carlos@synthetic.test` (technician role), navigated to `QA 5724 ABB 121940` (`ABB ACS355`, `EN_ACS355_UM_E_A5.pdf`, 440 pp.), asked an unhinted `0016 EARTH FAULT` diagnostic + safety query, opened all 3 cited PDF pages (`p. 363`, `p. 18`, `p. 19`), and verified claims against the actual rendered source pages — see [blind-technician-receipt.md](blind-technician-receipt.md).

## 5. Actual Product / Build Findings Observed (Not Fixed — Out of QA Scope)

1. **Systemic Safety-Page Omissions on `EN_ACS355_UM_E_A5.pdf` p. 18 (Staging `v3.500.1`):** When citing p. 18 for `0016 EARTH FAULT` safety checks, MIRA included the 5-minute capacitor discharge wait and terminal voltage checks, but omitted p. 18's explicit multimeter requirement (`impedance at least 1 Mohm`), externally supplied control-circuit voltage warning, and insulation/voltage-withstand test prohibition — matching the same defect class observed earlier on ACS150 p. 11.
2. **Diagnostic/Safety Omissions on `EN_ACS355_UM_E_A5.pdf` pp. 363 & 19:** Omitted p. 363's internal-fault replacement branch (`0001` -> `Replace the drive`) and p. 19's `"The drive is not field repairable"` + temporary output-to-PE grounding step.
3. **PDF Viewer Slide-Over Transparency Defect (`/v3/`):** On initial desktop drawer open (`1440x900`), the `WORKSPACE FILE` PDF viewer background rendered semi-transparently, letting underlying chat text bleed through the manual page (observed independently by both the competency suite on `S7-1200` and the blind agent on `ACS355` pp. 363 & 18).
4. **Android 15+ 16 KB ELF Alignment Compatibility Dialog (`com.factorylm.mira.staging` `1.2.0 (16)`):** First launch on Galaxy Tab S9 FE surfaced Android's 16 KB page-size alignment warning citing `libmira_llama.so` (`LOAD segment not aligned`), `libsqlcipher.so`, `libc++_shared.so`, `libsurface_util_jni.so`, and `libimage_processing_util_jni.so`.
5. **Android Staging APK OTA Channel Label:** `com.factorylm.mira.staging` `1.2.0 (16)` reports `Channel: production` on its `About & updates` screen.
6. **Stale `"Sources"` UI Copy & HTTP 409 on `/observations/`:** Prior MIRA text in `QA 5724 ABB 121940` instructed the technician to `"turn it on in Sources"`, though no `"Sources"` toggle is visible in `/v3/`; `/observations/` also logged `409` responses during the blind run.
7. **Unverified Production Auth Flows (`UNVERIFIED`):** Production (`app.factorylm.com`) authenticated flows (magic-link redemption, New-Project wizard reflow, ACS150 F0001 turn-1 vs A2001) remain `UNVERIFIED` on production because no production test credentials were used and production mutations are out of bounds.
