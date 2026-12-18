# Independent Specification v1.1 Option B Audit Receipt (Step 2B Live Route/F4 Cutover + Step 3 Controlled F7 Phone Calibration)

- **Reviewer:** `egm-codebase-details` (`dfd87e55-f451-4ff7-a990-9e0114365064`)
- **Mode:** Strictly read-only static + receipt audit (`0` shell commands, `0` network/Colab/phone calls, `0` file writes, `0` touches to `holdout_100_sealed/` or `unseen_30_*`)
- **Audited Code HEAD:** `2c4b31a62a805c93cb14d239886d882aa79cdaaf` (Live F7 Telephone Call Commit: `87f504b903455a3c653278df4d1aea1c573dffcc`)
- **Blocking (`CRITICAL` / `HIGH` / `MEDIUM`) Defects or Overclaims:** **`0`**
- **Final Signed Disposition:** **`APPROVED_FOR_OPTION_B_CALIBRATION_REPORT`** (`overall_system_qualification_state = "HOLD"`, `$0.045` actual Twilio spend <= `$0.50` cap, `$0.00` Anthropic spend, `0.00 CU` Colab burn, `1` controlled call completed & rolled back)

---

## 1. Itemized Verification Summary (`8 / 8 VERIFIED`)

| Area | Disposition | Verified Evidence |
|---|---|---|
| `§4` `GET /r/{code}` Capability Gate & Token Redaction | **VERIFIED** | `mira-voice/app.py` rejects bare 6-digit short codes with `HTTP 403`, verifies 192-bit HMAC capability tokens (`verify_for_short_code`), redacts tokens from error responses, and scrubs `?t=` in `mira-voice/gui/companion.js` via `history.replaceState`. Live-verified on the reopened telephone call job (`403` bare vs `200` capability-authenticated). |
| `§4` FactoryLM Token Discipline & CSP | **VERIFIED** | `mira-voice/gui/companion.css` contains `0` hardcoded `#hex`, `rgb(...)`, or `hsl(...)` literals (`var(--fl-*)` exclusively); HTML and `companion.js` contain `0` inline scripts or `on*=` attributes. |
| `F4` & `§4` Hazard Hold & Stale-SSE Suppression | **VERIFIED** | `active-step-section` renders `hidden inert` under active hazards (`HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED`, or non-empty `unresolved_hazards`) and client-side `companion.js` hides/inerts active steps on SSE disconnect or 15-second heartbeat expiry. |
| `§4` Protected Field Companion Endpoints | **VERIFIED** | All 7 capability-scoped routes (`/passage`, `/photos` with magic-byte + binary EXIF/XMP/PNG-chunk + `<script` rejection, `/observations` idempotent superseding ledger, `/fixes` `observed_recovery_only` separation, `/handover` two-way HSE readback preserving `safety_hold`, `/cmms-draft` copy/export-only `0` external writes, and `/events` SSE `Last-Event-ID`) wired and tested. |
| `F4` ABB ACS150 Rev D Oracle & Speech Guard | **VERIFIED** | `mira-voice/intelligence.py` distinguishes `A2001` (`ALARM`, `p. 128`) from `F0001` (`FAULT`, `p. 130`, `325%`), strips unsupported `115–230 V` ranges, preserves all 5 `p. 11` safety clauses past `_spoken_clean` shortening in Direct & Coach modes, and withholds Rev D numeric values on unmatched revision/unreadable nameplate. |
| `F8` Two-Stage Lineage & Frozen Harness | **VERIFIED** | `verify_f8_integration_lineage` proves `0`-byte parity at the 10th `F8` commit (`24237282d`) vs `aa0293be9`, records post-`F8` diffs (`mira-voice/app.py`, `mira-voice/intelligence.py`), and enforces immutable SHA-256 digests on `fixtures.json` and `scorer_v2.py`. |
| `F7` Spend, Privacy Hygiene & Rollback | **VERIFIED** | `$0.045` settled Twilio spend (`<= $0.50`), `$0.00` Anthropic, `0.00 CU` Colab; temporary dual-channel PSTN recording deleted immediately after in-memory clock extraction (`temporary_pstn_recording_deleted: true`); zero leaked phone numbers, host paths, tailnet hostnames, or capability tokens; baseline LaunchAgent restored (`prior_route_restored: true`). |
| `§5` Honest Divergence Reporting (`HOLD`) | **VERIFIED** | Layer 3 standalone Deepgram REST marked `blocked`; shared-core `packages/factorylm-ui` marked `blocked` behind `#3626` `SLOT-12`; Layer 4 controlled phone check marked `fail` under `HOLD`, surfacing all 3 empirical live divergences without retroactive edits or greenwashing. |

---

## 2. Non-Blocking `LOW` Notes Recorded in Hazard Ledger

1. `LOW-1`: In `--use-existing-ingress` mode, `primary_8096_service_untouched: true` denotes that the primary durable SQLite session database and `feat-mira-voice-hackathon` worktree were untouched while the `:8096` LaunchAgent was temporarily paused during the 83-second isolated call and restored + health-checked in `finally:`.
2. `LOW-2`: Updated static `stop_conditions` string in `run_v1_1_local_qualification_bundle.py` to match the authorized `$0.50` Option B limit when `f7_data` is attached.
3. `LOW-3`: `field_ledgers`, `field_handovers`, `field_cmms_drafts`, `field_photos`, and `field_fix_records` in `mira-voice/app.py` are per-process memory stores for single-worker Step 2B route verification and must move to durable SQLite/Postgres storage before multi-worker production qualification.

---

## Signed Disposition

`APPROVED_FOR_OPTION_B_CALIBRATION_REPORT` — `egm-codebase-details (dfd87e55-f451-4ff7-a990-9e0114365064)`
