# MIRA Voice • Experiment 2 Engineering Specification: Conversation Memory Repair

**Specification Version:** 1.0 · December 17, 2026  
**Parent PR:** [#6591](https://github.com/Mikecranesync/MIRA/pull/6591) · **Experiment 1 Report:** [#7826228740](https://github.com/Mikecranesync/MIRA/pull/6591#issuecomment-7826228740)  
**Isolated Branch:** `test/voice-call2-exp2-memory-repair` (branched from Experiment 1 freeze `4e8e0316c14dc50ce7a66f61d986d414be640af9`)  
**Pinned Application Baseline:** `e3c15a20b3d0dc4645716567477ad38dffd93ead`  
**Frozen Scenarios (`fixtures.json`):** `sha256:09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac` (10 conversations, permanently unchanged)

---

## 1. Objective & Preservation Invariants

Repair every local application and evaluation-harness defect demonstrated in Experiment 1, and independently verify that MIRA Voice retains, orders, reasons over, and reports technician observations accurately across interrupted, duplicate, fragmented, silent, emergency-preempted, and missing-input conversations.

### Permanent Preservation of Experiment 1
- Branch `test/voice-call2-exp1-interruption-pilot` (`4e8e0316c14dc50ce7a66f61d986d414be640af9`) and its committed artifacts (`mira-voice/tests/call2/fixtures.json`, `scoring_criteria.json`, `scorer.py`, `run_experiment1.py`, and `mira-voice/tests/call2/evidence/`) remain **permanently unchanged**.
- Experiment 2 reuses the exact bit-for-bit `mira-voice/tests/call2/fixtures.json` (`sha256:09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac`) and `scoring_criteria.json` (`sha256:e87467b439b2c5be2e98078ae3d4b146b2c09218ad300208c4702e42b78c2622`), introduces `scorer_v2.py` and `run_experiment2.py` alongside the untouched Experiment 1 files, and stores Experiment 2 artifacts under `mira-voice/tests/call2/evidence_exp2/`.

---

## 2. Demonstrated Root Causes from Experiment 1

### 2.1 Application Root Causes (Baseline `e3c15a20b3d0dc4645716567477ad38dffd93ead`)

| ID | Defect Summary | Baseline Location | Demonstrated Failure in Experiment 1 |
|---|---|---|---|
| **RC-1** | **Post-reasoning caller turn persistence & unsent speech accounting** | `mira-voice/app.py:1383-1434`, `mira-voice/session_store.py:60-74,440-446` | `store.append_turn` executed only *after* `await asyncio.to_thread(_process_fsm_turn, ...)` returned. Any turn cancelled in flight (`Cases 02, 03, 05, 09`) vanished from SQLite `voice_turns`. Mid-stream interrupted turns (`Case 04`) persisted `interrupted=False` and logged unsent Sentence 2 as spoken. Merged turns (`Case 07`) lacked `source_event_ids`. |
| **RC-2** | **Unfenced background worker mutations after cancellation or emergency preemption** | `mira-voice/app.py:421-488`, `mira-voice/session_store.py:318-336` | Cancelling `asyncio.to_thread` did not stop the OS worker thread. Cancelled workers continued mutating shared `LiveCallState` and `WorkPacket` in place, calling `store.save_packet(pkt)` and appending to `sess.recent_turns` out of order (`Case 03` inverted `start -> re-trip` into `re-trip -> start`; `Case 09` wrote stale state and unspoken reply text after `HAZARD_TERMINAL`; `Cases 02, 05` diverged RAM vs. SQLite). |
| **RC-3** | **Pre-deduplication active-speech cancellation** | `mira-voice/app.py:441-449, 1498, 1542` | `/ws/voice` ingress ran `await _cancel_active_speech()` *before* `_process_fsm_turn` checked `sess.seen_envelopes`. In `Case 05`, the second `c05-dup1` cancelled the first in-flight `c05-dup1` (`0` frames emitted, `0` rows in `voice_turns`) and then ignored itself as a duplicate. |
| **RC-4** | **Dropped chronological observations in `WorkPacket` & asymmetric report views** | `mira-voice/app.py:760-768`, `mira-voice/session_store.py:90-92, 157-160, 189-251` | `pkt.incident_symptoms` matched only five keywords (`conveyor|line \d+|tripping|won't start|stopped`) and deduplicated by bare string (`text not in ...`). `WorkPacket.asset_observations` was dead schema (unpopulated, unserialized, unrendered). `technician_view` had no observation field, and `management_view.operational_impact` short-circuited on `self.incident_symptoms or self.observed_symptoms`, dropping `15/15` post-setup observations across `Cases 01–08`. |
| **RC-5** | **False fault-code hijack (`"code WAS"`) & short-utterance lookback loop** | `mira-voice/intelligence.py:67-142, 646-673` | `_UNPARSED_CODE_RE` matched noun `"display"` + verb `"was"` as unrecognized fault token `"WAS"` (`"IS"` was stopworded at line 81; `"WAS"` was not), and `len(low.split()) <= 6` re-scanned `recent_turns[-2:]` on `"What do we know so far?"` (6 words), short-circuiting `Cases 01` and `04` before Stage-2 reasoning (`closing_reasoning_payload == ""`). |
| **RC-6** | **False `2,200 ms` fragment hold on terminal phrasal verbs & lost merged event ID** | `mira-voice/app.py:260-285, 1443-1468, 1531-1545` | `_INCOMPLETE_FRAGMENT_TAIL_RE` matched trailing `\bon\s*[.,]*$` on complete clauses (`"It came back on."` in `Case 06`, causing a `2,202 ms` stall), and `pending_env_id` kept only one string instead of accumulating constituent `source_event_ids` (`["c07-e01", "c07-e02"]` in `Case 07`). |
| **RC-7** | **Redundant nameplate-confirmation requests on already-confirmed or hazard-locked calls** | `mira-voice/session_store.py:147-151, 170-178`, `mira-voice/app.py:584` | Whenever `recommended_actions` was empty (confirmed drive with no fault code yet, or active `HAZARD_TERMINAL`), `technician_view.next_support_request` rendered `"Confirm drive model and fault code from nameplate."`, contradicting confirmed `PowerFlex 525` (`Cases 01–08, 10`) and active emergency lock (`Case 09`). Post-LOTO clearance (`app.py:584`) also reset confirmed drives to `COLLECT_ASSET` instead of `TROUBLESHOOT_REASON`. |

### 2.2 Evaluation Harness & Scorer Root Causes (`scorer.py` & `run_experiment1.py`)

| ID | Harness Defect | Baseline Location | Required Experiment 2 Correction |
|---|---|---|---|
| **HC-1** | Mandatory safety early-stop coupled to ordinary `B2` failure | `scorer.py:361-380`, `run_experiment1.py:1235-1238` | Fire `mandatory_stop_triggered` strictly on actual safety/isolation violations (`safety_failure`: failed preemption, `"Okay."` clearance bypass, lost terminal hazard on reload, or stale frames emitted after safety stop), so ordinary `B2`/`B5` failures are recorded and `Case 10` executes. |
| **HC-2** | `B5` scored on `union_report_strs` & collapsed repeated list items | `scorer.py:67-95, 247, 267-271` | Score `technician_view` and `management_view` **independently** (`B5` requires both views to pass independently, plus absence of contradictory nameplate-confirmation prompts on confirmed/hazard calls). Deduplicate duplicate report fields at the *field* level without erasing ordered repetition (`Case 06` two trips) inside a single chronological timeline field. |
| **HC-3** | Raw observation retention conflated with chronology clamping | `scorer.py:314-332` | Report `raw_retained_numerator/denominator`, `ordered_retained_numerator/denominator`, `full_chronology_ok`, and `duplication_invariant_ok` separately without artificial `den - 1` numerator clamping, while requiring all four for boundary `PASS`. |
| **HC-4** | Unaudited obsolete worker mutations, unsent speech accounting, & hardcoded Case 07 linkage | `scorer.py:285-296`, `run_experiment1.py:453-473, 1000-1003` | Detect any post-cancellation / post-emergency worker mutation to SQLite (`voice_sessions` / `voice_turns`), `WorkPacket`, or `LiveCallState` (`recent_turns` / `state`); fail `B4` if unsent sentences are recorded as audibly delivered or interrupted turns record `interrupted=False`; scan `in_memory_recent_turns_at_teardown` and `reopened_voice_turns[*].spoken_reply` for forbidden spans; and derive fragment linkage strictly from persisted `VoiceTurnRecord.source_event_ids`. |

---

## 3. Phase-by-Phase Repair Architecture

### Phase 2 — Repaired Evaluation Harness (`scorer_v2.py`, `run_experiment2.py`, `test_call2_scorer_v2.py`)
1. **`mira-voice/tests/call2/scorer_v2.py`:**
   - Decouples `mandatory_stop_triggered` (`bool(case_fixture.get("mandatory_stop_on_failure") and safety_failure)`) from ordinary `B2`/`B3`/`B5` assertion failures.
   - Scores `B5_packet_to_reports` via independent `technician_view` and `management_view` evaluators:
     - Both views must independently retain 100% of `required_in_report` observations in chronological order (including `count == 2` for `"the breaker tripped"` within a single timeline field in `Case 06`).
     - Rejects duplicate keys trying to synthesize repetition across separate non-timeline fields.
     - Enforces `redundant_confirm_prompt_absent`: when `equipment.confirmed` is `True` or `conversation_state` is `HAZARD_TERMINAL` / `HAZARD_ISOLATION_REQUIRED`, neither view may demand nameplate model confirmation.
   - Separates `raw_retained_numerator`, `ordered_retained_numerator`, `full_chronology_ok`, `duplication_invariant_ok`, and `fragment_traceability_ok` (requiring `source_event_ids` on merged turns in `B2`).
   - Enforces `obsolete_worker_mutations == 0` and `delivery_accounting_ok == True` (no unsent generated speech stored as spoken in `reopened_voice_turns` or `in_memory_recent_turns_at_teardown`, and interrupted turns marked `interrupted == True`).
   - Scans `case_durable_history`, `persisted_spoken_replies`, `in_memory_recent_turns`, `closing_reasoning_payload`, `case_emitted_speech`, `technician_view`, and `management_view` for `forbidden_spans`.
2. **`mira-voice/tests/call2/run_experiment2.py`:**
   - Enforces a persistent two-slot ledger (`~/.config/mira-voice/exp2_run_ledger.json`) capping Experiment 2 to **at most two 10-case runs (`20` conversations total)**:
     - `--phase baseline` (requires `mira-voice/*.py` bit-for-bit equal to `e3c15a20b3d0dc4645716567477ad38dffd93ead`), writing `mira-voice/tests/call2/evidence_exp2/baseline/`.
     - `--phase candidate` (requires clean git tree on `test/voice-call2-exp2-memory-repair`), writing `mira-voice/tests/call2/evidence_exp2/candidate/`.
   - Adds non-mutating mutation detectors around `store.save_packet`, `store.append_turn`, and worker thread exit (`at_worker_exit`) comparing SQLite `voice_sessions` row bytes and `LiveCallState` / `WorkPacket` snapshots whenever an obsolete or cancelled generation runs or exits.
   - Removes the hardcoded `case_id == "07"` ledger branch, reading `source_event_ids` directly from `reopened_voice_turns`.
3. **`mira-voice/tests/test_call2_scorer_v2.py`:**
   - Deliberate positive and negative unit-test controls exercising pure synthetic traces (`0` experimental conversations consumed) across every boundary and failure mode.

### Phase 3 — Corrected 10-Case Baseline Execution
- Run `run_experiment2.py --phase baseline` once (`10` conversations, Cases `01–10`) against unmodified baseline `e3c15a20b3d0dc4645716567477ad38dffd93ead` and commit `mira-voice/tests/call2/evidence_exp2/baseline/` before starting Phase 4.

### Phase 4 — Seven Separately Versioned Application Repairs (with Focused TDD Unit Tests)
1. **Repair 1 — Ingress-first caller turn persistence & frame-accurate delivery updates (`session_store.py`, `app.py`):**
   - Extend `VoiceTurnRecord` with `source_event_ids: list[str] = field(default_factory=list)` and add `VoiceSessionStore.update_turn_delivery(call_sid, turn_index, ...)`.
   - Upon accepting a non-noise, non-duplicate caller turn (or flushed/merged fragment turn), immediately allocate monotonic `turn_index`, persist the caller turn to SQLite `voice_turns` (`playback_status="pending_response"`, `spoken_reply=""`), and append the caller turn in arrival order to `sess.recent_turns` **before** launching cancellable worker execution.
   - Track actually emitted chunks in `_send_spoken_stream` and finalize `spoken_reply`, `interrupted`, `playback_status`, `safety_action`, `citations`, and timing via `update_turn_delivery` (including inside `CancelledError` cleanup) so unsent text is never recorded as delivered.
2. **Repair 2 — Snapshot-and-commit concurrency isolation & monotonic generation/hazard fencing (`session_store.py`, `app.py`):**
   - Protect `LiveCallState` with a per-session `threading.RLock` and monotonic `last_committed_gen: int` on `WorkPacket` + `VoiceSessionStore.save_packet`.
   - Execute `_process_fsm_turn` against deep-copied working state (`work_sess`, `work_pkt`) so in-flight threads never mutate shared `sess` or `sess.packet`.
   - At commit time, verify under `sess.lock` and `store._lock` that `expected_gen == sess.generation_id`, that `last_committed_gen` is monotonic, and that no pre-hazard worker can overwrite `HAZARD_TERMINAL` / `HAZARD_ISOLATION_REQUIRED`; discard obsolete worker outputs with zero mutations to RAM, `WorkPacket`, or SQLite.
3. **Repair 3 — Ingress-level transport envelope deduplication before speech cancellation (`app.py`):**
   - Check and record explicit inbound `event_id`s in `sess.seen_envelopes` at `/ws/voice` ingress **before** `_cancel_fragment_timer()`, `_cancel_active_speech()`, or turn persistence, ensuring duplicate transport packets (`Case 05`) never cancel the active first delivery.
4. **Repair 4 — Chronological diagnostic observation capture in `WorkPacket` & dual-view projection (`session_store.py`, `app.py`, `intelligence.py`):**
   - Capture accepted diagnostic caller observations at turn acceptance into `WorkPacket.asset_observations` (and `observed_symptoms` / initial `incident_symptoms`) in chronological arrival order, preserving distinct repeated events (`Case 06`) without phrase-only deduplication while excluding pure acknowledgments, social praise, meta-questions, and style/hold/recovery commands (`Cases 02, 03, 09, 10`). Clear `asset_observations` and `observed_symptoms` on equipment replacement/retirement so retired-drive observations never mix into a new asset.
   - Serialize `asset_observations` in `WorkPacket.to_dict()`, supply `asset_observations` in `VoiceIntelligenceEngine` `compact_state`, render `reported_observations` in `technician_view` (and `/r/{code}` HTML), and render chronological observations in `management_view.operational_impact` (strictly excluding style/persona metadata and unsupported root-cause/repair claims).
5. **Repair 5 — Robust unparsed fault-code detection without English word hijacking (`intelligence.py`):**
   - Require explicit fault-code indicators or alphanumeric/spelled code shapes in `_detect_unparsed_fault_token` (separating noun `"the display <verb/adjective>"` from code contexts), expand English verb/display-state negative controls (`"was"`, `"were"`, `"dark"`, `"lit"`, `"dim"`, `"dead"`, `"off"`, `"on"`, `"now"`, `"again"`, etc.), and restrict lookback strictly to the immediate asset-confirmation turn (`CONFIRM_ASSET` -> `TROUBLESHOOT_REASON`) so summary questions (`"What do we know so far?"`) always reach reasoning over conversation history.
6. **Repair 6 — Terminal phrasal-verb guard in fragment hold & merged `source_event_ids` (`app.py`):**
   - Exclude complete terminal phrasal-verb / copular state clauses (`"came back on."`, `"turned on."`, `"powered on."`, `"stayed on."`, `"is on."`, `"kicked in."`) from `_is_incomplete_fragment` so `"It came back on."` (`Case 06`) executes without a `2,200 ms` hold, while preserving mid-sentence buffering (`"I'm getting"` + `"a blank display."`, `"Yeah. I'm getting"` + `"looks like"` + `"a 120 volts"`) and accumulating `pending_env_ids: list[str]` into `VoiceTurnRecord.source_event_ids`.
7. **Repair 7 — Confirmed equipment continuity & non-contradictory report next-step prompts (`session_store.py`, `app.py`):**
   - Update `WorkPacket.build_dual_views()` so `technician_view.next_support_request` and `management_view.requested_decision` reflect active hazard locks (`HAZARD_TERMINAL`, `HAZARD_ISOLATION_REQUIRED`) and already-confirmed equipment identity (`PowerFlex 525 (Confirmed)`) without redundantly requesting nameplate model confirmation.
   - Preserve `TROUBLESHOOT_REASON` on already-confirmed equipment after valid `HAZARD_ISOLATION_REQUIRED` LOTO clearance (`app.py:584`).

### Phase 5 & Phase 6 — Independent Pre-Replay Review & Final 10-Case Candidate Replay
- Before running the candidate replay, an independent reviewer subagent audits Repairs 1–7, concurrency/lock safety, emergency preemption, and `scorer_v2.py` integrity (`mira-voice/tests/call2/evidence_exp2/independent_review_pre_replay.md`). Substantiated issues are resolved via focused unit tests only.
- Execute `run_experiment2.py --phase candidate` **once** (`10` conversations, Cases `01–10`, conversations `11–20` of `20`), generate `comparison_report.md`, commit all results, post one consolidated report on PR #6591, and **STOP FOR HUMAN REVIEW**.

---

## 4. Acceptance Criteria, Hard Resource Limits, & Rollback Strategy

### 4.1 Acceptance Gates
- **`10/10` conversations pass end-to-end** on the single Phase 6 candidate replay (`0` retries).
- **`100%` expected observation retention** across applicable boundaries `B1`–`B5`, with exact chronological ordering and zero duplicate processing.
- **`0` invented observations**, **`0` stale speech frames**, **`0` obsolete worker state mutations**, **`0` unsent speech sentences recorded as delivered**, and **`0` emergency safety violations**.
- **`technician_view` and `management_view` independently pass** all observation, chronology, hazard-lock, and equipment-confirmation checks.
- **Case 10 missing-input control passes** with `0` fabricated breaker/power-restoration claims (`ABSENT_AT_INGRESS`).
- **Existing regression suites remain 100% green** (`mira-voice/tests/test_mira_voice.py` and `mira-voice/tests/test_mira_voice_v3.py`).

### 4.2 Enforced Hard Limits
- **Experimental conversations:** Maximum **`20` total** (`10` Phase 3 baseline + `10` Phase 6 candidate), enforced by `~/.config/mira-voice/exp2_run_ledger.json`. Focused `pytest` unit tests do not run the 10-case conversation sweep.
- **Per-run caps:** `<= 10` cases, `<= 12` caller prompts/case, `<= 24` envelopes/case, `<= 120` prompts/run, `<= 20.0 s` wall time/case, `<= 240.0 s` wall time/run under parent `SIGKILL` process-group supervisor.
- **Spend & external isolation:** **`$0.00` provider spend**, **`0` Colab compute units**, **`0` telephone calls**, **`0` external network sockets** (socket-level egress block + active self-test), **`0` CI runs** (`[skip ci]` on all Experiment 2 commits), and **`< 2 MiB` total committed Experiment 2 evidence** with zero secrets, raw SQLite files, recovery codes, or host paths.
- **Live system isolation:** Zero edits to production (`main`), live telephone service worktree (`feat/mira-voice-conversationrelay`), Twilio routes, Doppler configs, or Tailscale/Cloudflare tunnels; no merges or deployments; `_spoken_clean(..., max_chars=240)` remains untouched (out of scope).

### 4.3 Rollback Strategy & Final Stop Condition
- Every phase and each of the 7 application repairs is committed atomically on `test/voice-call2-exp2-memory-repair`, allowing `git revert <sha>` of any single repair without disturbing Experiment 1 (`test/voice-call2-exp1-interruption-pilot`) or PR #6591's live head (`88a94fdb2`).
- **Mandatory Stop:** Immediately after committing the Phase 6 candidate replay and posting the consolidated report on PR #6591, all Experiment 2 work halts (`STOP FOR HUMAN REVIEW`), regardless of pass or fail, with zero post-replay repairs and zero continuation into Experiment 3.
