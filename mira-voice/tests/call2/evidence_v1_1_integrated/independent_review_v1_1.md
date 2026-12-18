# Independent Specification v1.1 Qualification Audit & Re-Audit Receipt

- **Reviewer:** `egm-codebase-details` (`dfd87e55-f451-4ff7-a990-9e0114365064`)
- **Mode:** Strictly read-only static + receipt verification (`0` shell executions, `0` external network/Colab calls, `0` file writes, `0` sealed-holdout reads)
- **Initial Audited Commit:** `9fbb0ac55` (`HOLD_FOR_FIXES` — `0 CRITICAL`, `3 HIGH`, `4 MEDIUM`, `2 LOW`)
- **Re-Audited Candidate Commit:** `e1950aea50022bd2893c766a3af72614820eba39`
- **Final Signed Disposition:** **`APPROVED_FOR_LOCAL_INTEGRATION_REPORT`** (`9 / 9` findings resolved, `overall_system_qualification_state = "HOLD"`, `$0.00` spend, `0.00 CU` Colab burn, `0` live calls)

---

## Findings Resolution Ledger (`9 / 9 RESOLVED`)

| ID | Severity | Finding Summary | Resolution in `e1950aea50022bd2893c766a3af72614820eba39` | Disposition |
|---|---|---|---|---|
| `HIGH-1` | HIGH | Live `mira-voice/app.py` `GET /r/{code}`, `_spoken_clean` 240-char safety truncation, and `packages/factorylm-ui` companion cutover vs. exact 0-byte F8 parity with Experiment 2 (`aa0293be9`) | Preserved exact 0-byte F8 parity on `mira-voice/*.py` (`app.py` SHA-256 `a048c2c29dfe...`) and explicitly marked live route/UI cutover as `untested` / `blocked` + `unresolved_risks` in `v1_1_qualification_receipt.json` (never overclaimed as live `pass`). | **RESOLVED** |
| `HIGH-2` | HIGH | `F3` default free-text export, seeded-only name list, and raw ID prefix in lineage fields | `tools/devloop/training_governance.py` now excludes free text by default (`approved_text_workflow=None`), catches arbitrary unseeded proper-name pairs (`"Alice Thompson"`), uses keyed HMAC-SHA256 pseudonyms (`lineage_hmac`, `tenant_policy_hmac`), and screens serialized payloads for raw `record_id`/`tenant_id` leaks. | **RESOLVED** |
| `HIGH-3` | HIGH | `§5` 4-part receipt structure and honest separation of local contract `pass` vs. live `blocked`/`untested` clocks (`F7`, `F6`, `F1`) | `v1_1_qualification_receipt.json` implements all 4 required §5 sections (`authorization_and_reproducibility`, `case_ledger`, `operational_proof`, `decision`) with `overall_system_qualification_state = "HOLD"` and per-finding local vs. live statuses. | **RESOLVED** |
| `MEDIUM-1` | MEDIUM | `tools/colab/safe_run.py` persistent teardown-unknown / leaked-reservation ledger block before any subprocess | Added `safe_run_ledger.jsonl` persistence blocking subsequent runs on leaked `active_assignments` or unconfirmed teardown, one-use `run_id` consumption, and `0.00 CU` hard fail-closed lock before any external subprocess. | **RESOLVED** |
| `MEDIUM-2` | MEDIUM | `tools/devloop/acoustic_smoke_worker.py` full 5-boundary `scorer_v2` scoring on reopened SQLite + changed-scorer/target negative controls | Invokes frozen `scorer_v2.score_case` (`B1–B5` including dual B5 views) on reopened SQLite turns/packet (`status == "PASS"`), enforces stage-elapsed monotonic wall deadline, and verifies changed-scorer & mismatched-target negative controls. | **RESOLVED** |
| `MEDIUM-3` | MEDIUM | `F4` vacuous empty `bound_claims=()` check and `§4` binary JPEG EXIF/XMP/PNG-chunk & full-buffer script upload inspection | `evidence_safety_binder.py` rejects empty `bound_claims=()` when `F0001`/`A2001`/`325%` render; `field_deliverable_contract.py` inspects raw binary EXIF/XMP/PNG chunks and full-buffer `<script`/`<svg` regardless of `metadata_stripped` flags. | **RESOLVED** |
| `MEDIUM-4` | MEDIUM | `F2` baseline non-regression on `max_interruption_audible_stop_ms` and `HOLD` precedence on partial runs | `colab_ux_rsi_loop.py` enforces baseline non-regression on both `p95_first_audible_reply_ms` and `max_interruption_audible_stop_ms` (`210 -> 250ms` `REJECT`, `280 -> 250ms` `IMPROVED_ONLY`) and returns `HOLD` ahead of `IMPROVED_ONLY` on partial runs. | **RESOLVED** |
| `LOW-1` | LOW | PRD §4 `Apache-2.0` / `MIT` license restriction and recursive magic-byte archive inspection | `provenance_and_splits.py` restricts permissive licenses strictly to `Apache-2.0` / `MIT` and recursively inspects nested/extensionless `.zip`, `.gz`/`.tar.gz`, and `ustar` `.tar` archives up to depth 3 via magic bytes. | **RESOLVED** |
| `LOW-2` | LOW | `safe_run.py` `--dry-run` default `True`, `ShiftHandoverState.next_owner_id` check, and RSI governance blocklist | `--dry-run` defaults to `True`; `accept_handover` enforces `incoming_tech_id == next_owner_id` when set; `colab_ux_rsi_loop.py` blocks all 7 protected scoring/safety/governance targets. | **RESOLVED** |

---

## Signed Verdict

`APPROVED_FOR_LOCAL_INTEGRATION_REPORT` — `egm-codebase-details (dfd87e55-f451-4ff7-a990-9e0114365064)`
