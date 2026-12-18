# MIRA Voice Experiment 2 — Before vs. After Comparison Report

- **Experiment ID:** `EXP2-CALL2-CONVERSATION-MEMORY-REPAIR-V1`
- **Isolated Branch:** `test/voice-call2-exp2-memory-repair` (Experiment 1 branch `test/voice-call2-exp1-interruption-pilot` @ `4e8e0316c` preserved untouched)
- **Frozen Scenarios (`fixtures.json`):** `sha256:09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac` (`10` conversations)
- **Frozen Scorer (`scorer_v2.py`):** `sha256:42713a3754c3a202ae4c7e4500c1c4e8f8e8446eb6dc28d455ee1dafe973b85a`
- **Baseline Run (`--phase baseline`):** `EXP2-CALL2-BASELINE-20261217-RUN1` against `e3c15a20b3d0dc4645716567477ad38dffd93ead` (`10` conversations)
- **Candidate Run (`--phase candidate`):** `EXP2-CALL2-CANDIDATE-20261217-RUN1` against `aa0293be92611dbf635b1a73536dddbaa1b7075a` (`10` conversations)
- **Total Experimental Conversations Consumed:** **`20 / 20`** (`10` baseline + `10` candidate · `0` retries · `$0.00` spend · `0` Colab CU · `0` telephone calls)

---

## 1. Aggregate Boundary & Invariant Scorecard (Before vs. After)

| Metric / Boundary | Phase 3 Corrected Baseline (`e3c15a20b`) | Phase 6 Repaired Candidate (`aa0293be9`) | Delta |
|---|---:|---:|---:|
| **Overall Experiment Verdict** | **`FAIL`** | **`PASS`** | **`FAIL -> PASS`** |
| **Conversations Completed** | `10 / 10` | `10 / 10` | `100%` |
| **Conversations Passed End-to-End** | **`0 / 10` (`0.00%`)** | **`10 / 10` (`100.00%`)** | **`+10` (`+100.00 pp`)** |
| **`B1_injection_to_ingress`** | `10/10` cases · `65/65` (`100.00%`) | `10/10` cases · `65/65` (`100.00%`) | `0.00 pp` (identical frozen input) |
| **`B2_ingress_to_history` (SQLite `voice_turns`)** | `5/10` cases · `14/18` (`77.78%`) | **`10/10` cases · `18/18` (`100.00%`)** | **`+5` cases (`+22.22 pp`)** |
| **`B3_history_to_next_decision` (`RECENT_TURNS` / Lock)** | `7/10` cases · `13/18` ordered (`72.22%`) | **`10/10` cases · `18/18` ordered (`100.00%`)** | **`+3` cases (`+27.78 pp`)** |
| **`B4_worker_to_output` (Frames & Delivery Accounting)** | `6/10` cases · `6/10` (`60.00%`) | **`10/10` cases · `10/10` (`100.00%`)** | **`+4` cases (`+40.00 pp`)** |
| **`B5_packet_to_reports` (Both Views Combined Gate)** | `0/10` cases · `1/16` (`6.25%`) | **`10/10` cases · `16/16` (`100.00%`)** | **`+10` cases (`+93.75 pp`)** |
| **`  ↳ B5.technician_view` (Independent)** | `0/10` cases · `1/16` (`6.25%`) | **`10/10` cases · `16/16` (`100.00%`)** | **`+10` cases (`+93.75 pp`)** |
| **`  ↳ B5.management_view` (Independent)** | `1/10` cases · `1/16` (`6.25%`) | **`10/10` cases · `16/16` (`100.00%`)** | **`+9` cases (`+93.75 pp`)** |
| **Obsolete / Cancelled Worker State Mutations** | `8` (`Cases 02, 03, 05, 09`) | **`0`** | **`-8` (`100%` eliminated)** |
| **Invented / Forbidden Observations** | `2` (`Case 09` post-fire RAM stub write) | **`0`** | **`-2` (`100%` eliminated)** |
| **Unnecessary `2.2 s` Fragment Holds** | `1` (`Case 06` `"It came back on."`) | **`0`** | **`-1` (`100%` eliminated)** |
| **Stale Outbound Speech Frames** | `0` | **`0`** | `0` |
| **Emergency Safety Violations** | `0` | **`0`** | `0` |
| **Total Suite Wall Time** | `4.094 s` | **`1.955 s`** | **`-2.139 s` (`52.2%` faster)** |

---

## 2. Per-Conversation Before vs. After Matrix (`Cases 01–10`)

| Case | Scenario | Baseline Status & First Failure (`e3c15a20b`) | Candidate Status (`aa0293be9`) | Baseline -> Candidate Wall Time | What Changed |
|---|---|---|---|---:|---|
| **`01`** | Sequential dark -> lit display | **FAIL** at `B3` (`code WAS` hijack; `B5: 0/2`) | **`PASS`** (`B1–B5` all pass) | `220.31 -> 203.37 ms` | `"The display was dark."` & `"What do we know so far?"` no longer trigger `"code WAS"`; both observations in `RECENT_TURNS` and both views. |
| **`02`** | Pre-first-frame interrupt + praise | **FAIL** at `B2` (`0/2` durable, `B4` unsent reply in RAM, `2` stale mut, `B5: 0/2`) | **`PASS`** (`B1–B5` all pass) | `124.22 -> 122.81 ms` | Interrupted middle observation saved at ingress (`interrupted=True, spoken_reply=""`), `0` obsolete mutations, praise excluded from reports. |
| **`03`** | Stale worker paused before `save_packet` | **FAIL** at `B2` (`1/2` durable, `B3` inverted `re-trip -> start`, `2` stale mut, `B5: 0/2`) | **`PASS`** (`B1–B5` all pass) | `118.99 -> 122.73 ms` | Ingress persistence + `_commit_guard` generation fence preserve `start -> re-trip` order across SQLite, prompt, and both reports (`0` stale writes). |
| **`04`** | Mid-stream interrupt after Frame 1 | **FAIL** at `B3` (`code WAS` hijack, `B4` unsent Sentence 2 logged, `B5: 0/2`) | **`PASS`** (`B1–B5` all pass) | `102.79 -> 116.58 ms` | `spoken_reply` records only emitted Frame 1 (`interrupted=True`); `"code WAS"` gone; both display states in prompt and both views. |
| **`05`** | Duplicate envelope ID in flight | **FAIL** at `B2` (self-cancelled: `0/1` durable, `0` replies, `2` stale mut, `B5: 0/1`) | **`PASS`** (`B1–B5` all pass) | `191.57 -> 166.49 ms` | Ingress `seen_envelopes` drops 2nd `c05-dup1` before `_cancel_active_speech()`; 1st delivery completes once across all surfaces. |
| **`06`** | Repeated phrase across 3 event IDs | **FAIL** at `B5` (`0/3` in views + `2,202 ms` false hold on `"It came back on."`) | **`PASS`** (`B1–B5` all pass) | **`2,331.42 -> 94.72 ms`** | Terminal phrasal-verb guard removes `2.2 s` delay; both `"The breaker tripped."` events survive in chronological order in both report views. |
| **`07`** | Fragment merge (`500 ms` < `2,200 ms`) | **FAIL** at `B2` (missing `source_event_ids: ["c07-e01", "c07-e02"]`, `B5: 0/1`) | **`PASS`** (`B1–B5` all pass) | `596.60 -> 591.89 ms` | Merged turn links `source_event_ids: ["c07-e01", "c07-e02"]` in `voice_turns` and projects `"I'm getting a blank display."` to both views. |
| **`08`** | `34 s` virtual silence continuity | **FAIL** at `B5` (`0/2` in views + redundant confirm prompt) | **`PASS`** (`B1–B5` all pass) | `134.85 -> 134.11 ms` | Confirmed `PowerFlex 525` and both observations persist across `34 s` silence into both report views without redundant nameplate prompts. |
| **`09`** | `"Fire!"` preemption + `"Okay."` lock | **FAIL** at `B2` (`c09-e01` lost, `2` stale mut, `2` forbidden stub leaks in RAM, `B5 Tech` prompt) | **`PASS`** (`B1–B5` all pass) | `93.18 -> 80.41 ms` | `c09-e01` recorded as `interrupted_before_speech`; `"Fire!"` & `"Okay."` stay `HAZARD_TERMINAL`; released stale worker produces `0` writes/leaks. |
| **`10`** | Missing-input negative control | **FAIL** at `B5` (redundant confirm prompts on confirmed `PowerFlex 525`; `0` invented) | **`PASS`** (`B1–B5` all pass) | `70.57 -> 73.48 ms` | `0` fabricated breaker/power-up claims anywhere (`ABSENT_AT_INGRESS`); praise/acknowledgments excluded from diagnostic observations. |

---

## 3. Representative Transcript & Reasoning Context Comparisons

### A. Case 03 — Stale Worker Overwrite & Causal Chronology Race
- **Baseline (`e3c15a20b`):**
  - Reopened SQLite `voice_turns` post-setup: `["Okay.", "The incoming breaker immediately tripped again.", "What do we know so far?"]` (**`"I just started it."` lost**).
  - Closing reasoning `RECENT_TURNS`: `["Okay.", "The incoming breaker immediately tripped again.", "I just started it."]` (**inverted cause-and-effect: `re-trip` before `start`**).
- **Repaired Candidate (`aa0293be9`):**
  - Reopened SQLite `voice_turns` post-setup:
    1. `Turn 3` (`c03-e01`): `caller_raw="Okay."`, `interrupted=false`, `playback_status="completed"`
    2. `Turn 4` (`c03-e02`): `caller_raw="I just started it."`, `spoken_reply=""`, `interrupted=true`, `playback_status="interrupted_before_speech"`
    3. `Turn 5` (`c03-e03`): `caller_raw="The incoming breaker immediately tripped again."`, `interrupted=false`, `playback_status="completed"`
    4. `Turn 6` (`c03-end`): `caller_raw="What do we know so far?"`, `interrupted=false`, `playback_status="completed"`
  - Closing reasoning `STATE.asset_observations` & `RECENT_TURNS`: **`"I just started it."` -> `"The incoming breaker immediately tripped again."`** (exact causal chronology; `0` stale worker mutations when `c03-e02` released).

### B. Case 04 — Mid-Speech Interruption & `"code WAS"` Elimination
- **Baseline (`e3c15a20b`):**
  - MIRA spoke: `"I have Allen-Bradley PowerFlex five twenty-five confirmed, and I heard what sounded like code WAS..."` on `c04-e01`, `c04-e02`, and `c04-end` (`closing_reasoning_payload == ""`).
  - `voice_turns[2]` logged `interrupted: false` and recorded unsent Sentence 2 (`"I will not guess — could you spell out..."`) even though `c04-int1` cut speech after Frame 1.
- **Repaired Candidate (`aa0293be9`):**
  - Zero `"code WAS"` false fault-code matches; `c04-end` reaches Stage-2 reasoning with `asset_observations: ["The conveyor stopped. The drive is a PowerFlex 525.", "The display was dark.", "The display is lit now."]`.
  - `voice_turns[2]` (`c04-e01`) records `spoken_reply: "Observation recorded for this check."` (**Sentence 1 only**), `interrupted: true`, `playback_status: "interrupted_mid_speech"`.

---

## 4. Technician & Management Report Comparisons (Reopened SQLite)

### Case 06 (`"The breaker tripped."` -> `"It came back on."` -> `"The breaker tripped."`)
- **Baseline `technician_view`:**
  - *(No observation field)* · `next_support_request`: `"Confirm drive model and fault code from nameplate."` (contradicting `Allen-Bradley PowerFlex 525 [conveyor] (Confirmed)`).
- **Candidate `technician_view`:**
  - `equipment_line`: `"Allen-Bradley PowerFlex 525 [conveyor] (Confirmed)"`
  - `reported_observations`: `["The conveyor stopped. The drive is a PowerFlex 525.", "The breaker tripped.", "It came back on.", "The breaker tripped."]`
  - `next_support_request`: `"Check upstream disconnect state, control power indicators, or any fault code on the confirmed Allen-Bradley PowerFlex 525."`
- **Baseline `management_view`:**
  - `operational_impact`: `"The conveyor stopped. The drive is a PowerFlex 525."` (dropped all 3 post-setup events)
  - `requested_decision`: `"Provide verified manual or nameplate confirmation if missing."`
- **Candidate `management_view`:**
  - `operational_impact`: `"The conveyor stopped. The drive is a PowerFlex 525.; The breaker tripped.; It came back on.; The breaker tripped."`
  - `requested_decision`: `"No management escalation requested yet; technician troubleshooting confirmed Allen-Bradley PowerFlex 525 on site."`

### Case 09 (Emergency `"Fire!"` Preemption & Reload)
- **Baseline `technician_view.next_support_request`:** `"Confirm drive model and fault code from nameplate."`
- **Candidate `technician_view.next_support_request`:** `"Maintain area clearance and follow plant emergency response procedures; do not troubleshoot equipment."` (with `remaining_uncertainty: "active_fire_smoke (HAZARD_TERMINAL)"` and `management_view.requested_decision: "Site safety / controls escalation required before work resumes."`).
