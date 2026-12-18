# Independent Read-Only Pre-Replay Technical Audit — Experiment 2 (Phase 5)

- **Audit Scope:** Independent read-only static audit (`egm-codebase-details`) of all 7 Experiment 2 application repairs (`6d86256c0`..`021faf837`), concurrency/hazard fencing, and frozen `scorer_v2.py` / `run_experiment2.py` **prior to** executing the single authorized `--phase candidate` replay.
- **Execution Mode:** Strict static inspection (`0` candidate conversations executed during audit; focused `pytest` unit tests used to validate resolutions).
- **Initial Pre-Fix Verdict:** `FIX REQUIRED BEFORE CANDIDATE REPLAY` (1 `CRITICAL`, 0 `HIGH`, 2 `MEDIUM`, 1 `LOW`)
- **Post-Resolution Verdict:** **`READY FOR CANDIDATE REPLAY`** (`CRITICAL-1`, `MEDIUM-1`, and `MEDIUM-2` resolved and regression-tested; `scorer_v2.py`, `run_experiment2.py`, and `fixtures.json` preserved bit-for-bit unchanged from Phase 2/3 freeze `b7e315bfe`).

---

## 1. Substantiated Pre-Replay Findings & Verified Resolutions

### `[CRITICAL-1]` `WorkPacket.build_dual_views()` injected unstated token `"breaker"` into `technician_view.next_support_request` on confirmed fault-free sessions
- **Audited Location:** `mira-voice/session_store.py:174-178` (commit `021faf837`)
- **Finding:** On a confirmed fault-free drive (`is_identity_confirmed == True`, `recommended_actions == []`), `build_dual_views()` rendered `"Check upstream breaker/disconnect state, control power indicators, or any fault code on the confirmed ..."`. In **Case 10** (`control_missing_input`, `fixtures.json:453-498`), where the breaker/power-up clause is deliberately omitted from ingress (`ABSENT_AT_INGRESS`), `"breaker"` is a `forbidden_span` across all surfaces (`scorer_v2.py:586-593`), which would have caused Case 10 to fail `B5` with an invented component token.
- **Resolution:** Updated `mira-voice/session_store.py` fallback wording to `"Check upstream disconnect state, control power indicators, or any fault code on the confirmed {confirmed_label}."` (free of all unstated component/symptom words) and added focused regression test `test_phase5_review_fixes_no_unstated_component_words_and_symmetric_dual_views` in `mira-voice/tests/test_mira_voice_exp2_repairs.py`. **Status: RESOLVED & UNIT-TEST VERIFIED.**

### `[MEDIUM-1]` `VoiceSessionStore.append_turn`, `update_turn_delivery`, and `get_packet` did not acquire `VoiceSessionStore._lock`
- **Audited Location:** `mira-voice/session_store.py:516-566, 585`
- **Finding:** `save_packet` serialized writes under `self._lock`, whereas `append_turn`, `update_turn_delivery`, and `get_packet` opened SQLite WAL connections directly without acquiring `self._lock`. While `turn_seq` monotonicity under `sess.lock` prevented logical row overwrites, wrapping all store read/write entrypoints under `self._lock` eliminates SQLite WAL writer contention across threads while maintaining a strict single lock hierarchy (`store._lock -> live_sess.lock` inside `commit_guard`, zero deadlock risk).
- **Resolution:** Wrapped `append_turn`, `update_turn_delivery`, and `get_packet` in `with self._lock:` in `mira-voice/session_store.py` and verified in `test_phase5_review_fixes_no_unstated_component_words_and_symmetric_dual_views`. **Status: RESOLVED & UNIT-TEST VERIFIED.**

### `[MEDIUM-2]` Incomplete confirmation-state & hazard-state symmetry across `uncertain_line` and `blocker_line` in `WorkPacket.build_dual_views()`
- **Audited Location:** `mira-voice/session_store.py:143-151, 203-223`
- **Finding:** When `model_confirmed` was `True` (`asset_intact == True`) while a post-confirmation fault code was staged and unconfirmed (`fault_codes` non-empty, `code_confirmed == False`), `next_line` narrowed to `"Confirm fault code ... on the confirmed ..."`, whereas `uncertain_line`, `blocker_line`, and `decision_line` fell back to generic `"Awaiting explicit drive and fault-code confirmation."` / `"Drive or fault-code identity unconfirmed."` / `"Provide verified manual or nameplate confirmation if missing."`.
- **Resolution:** Unified `is_identity_confirmed`, `is_model_confirmed_code_pending`, `has_terminal_hazard`, and `has_isolation_hazard` across `uncertain_line`, `next_line`, `blocker_line`, and `decision_line` in `mira-voice/session_store.py`, verified in `test_phase5_review_fixes_no_unstated_component_words_and_symmetric_dual_views`. **Status: RESOLVED & UNIT-TEST VERIFIED.**

### `[LOW-1]` Minor harness trace-hook & `event_ledger.jsonl` cosmetic observations in `run_experiment2.py`
- **Audited Location:** `mira-voice/tests/call2/run_experiment2.py:519-595, 613-655, 1152-1160`
- **Finding:** (a) Setup Turn 1 (`s01`) logs `"generation": -1` on its `before_turn_append` trace hook because `store.append_turn` now runs before `_wrapped_to_thread` first populates `live_sess_ref` (while `record.source_event_ids` still links `s01` accurately); (b) in `event_ledger.jsonl`, Case 05's ignored duplicate arrival lists the first arrival's emitted frame numbers via fallback event-ID lookup even though `persistence_outcome` is accurately marked `"duplicate_ignored_not_persisted"`. Neither affects `scorer_v2.py` scoring or boundary pass/fail evaluation.
- **Disposition:** **Intentionally kept untouched** to preserve bit-for-bit SHA-256 freeze parity of `scorer_v2.py` (`42713a3754c3a202ae4c7e4500c1c4e8f8e8446eb6dc28d455ee1dafe973b85a`) and `run_experiment2.py` (`b7e315bfe`) between Phase 3 (`--phase baseline`) and Phase 6 (`--phase candidate`).

---

## 2. Independent Verification of Concurrency, Emergency Preemption, & Scorer Integrity

1. **Zero Fixture Manipulation & Zero Scenario Hardcoding:** Confirmed `mira-voice/tests/call2/fixtures.json` (`sha256:09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac`), `scoring_criteria.json` (`sha256:e87467b439b2c5be2e98078ae3d4b146b2c09218ad300208c4702e42b78c2622`), and Experiment 1 `evidence/` are completely untouched, and zero fixture-specific branches exist in `mira-voice/*.py`.
2. **Snapshot-and-Commit Isolation & Deadlock Freedom (`Repairs 1 & 2`):**
   - Worker threads operate exclusively on deep-copied `(sess, pkt)` snapshots (`mira-voice/app.py:628-644`).
   - `live_sess.lock` is never held across `store.save_packet`; `store.save_packet` acquires `store._lock` before invoking `commit_guard` (`live_sess.lock`), establishing a strict single lock order with zero deadlock possibility.
   - Cancelled or obsolete workers (`expected_gen != live_sess.generation_id` or `in_gen < cur_max`) and pre-hazard ordinary workers after `HAZARD_TERMINAL` are deterministically rejected before any SQLite or RAM mutation.
3. **Emergency `"Fire!"` Preemption & `"Okay."` Terminal Lock (`Case 09`):**
   - Ingress emergency screening evaluates `utterance` directly without blindly concatenating pending fragments (`mira-voice/app.py:1931-1944`), cancels active speech (`0` stale frames, `interrupted=True`, `spoken_reply=""`), emits non-interruptible `BLOCK` frames, keeps `"Okay."` locked in `HAZARD_TERMINAL`, and discards the released `c09-e01` worker output cleanly.
4. **Scorer Integrity (`scorer_v2.py`):**
   - Confirmed **zero acceptance criteria were weakened** relative to Experiment 1; `B2` adds fragment `source_event_ids` traceability, `B4` adds SQLite+RAM unsent-speech delivery accounting, `B5` enforces independent `technician_view` and `management_view` chronological & repetition validation plus non-contradictory confirmation prompts, and `mandatory_stop_triggered` remains strictly active on real safety/isolation/budget violations.
