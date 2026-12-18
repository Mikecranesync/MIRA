# Experiment 1 — MIRA Voice Interruption & Memory Offline Baseline Results

- **Run ID:** `EXP1-CALL2-BASELINE-20261217-RUN1` (one-use, consumed)
- **Spec Commit:** `0645418f22cdfe0b34b9f5d64d15ea403dd5e1f8` (`CALL2_INTERRUPTION_PILOT_SPEC.md` v1.0)
- **Application Baseline SHA:** `e3c15a20b3d0dc4645716567477ad38dffd93ead`
- **Harness Commit SHA:** `8f5e445adb260e42d61b532ccab9d388aa0e2f48`
- **Fixtures SHA-256:** `09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac`
- **Scoring Criteria SHA-256:** `e87467b439b2c5be2e98078ae3d4b146b2c09218ad300208c4702e42b78c2622`
- **Fragment Hold Setting:** `2200 ms`
- **Total Wall Time:** `4.127 s` (cap `240.0 s`)
- **Resource Spend:** `$0.00` provider spend · `0` Colab CU · `0` telephone calls · `0` network sockets
- **Overall Experiment Verdict:** **`STOPPED_EARLY`** (`0/10` cases passed, `9/10` completed, `1` not run)

## Boundary Retention Summary (Across Completed Cases)

| Boundary | Cases Passed | Observation Numerator / Denominator | Retention % |
|---|---:|---:|---:|
| `B1_injection_to_ingress` | 9/9 | 59/59 | 100.00% |
| `B2_ingress_to_history` | 5/9 | 11/16 | 68.75% |
| `B3_history_to_next_decision` | 6/9 | 11/16 | 68.75% |
| `B4_worker_to_output` | 9/9 | 9/9 | 100.00% |
| `B5_packet_to_reports` | 1/9 | 1/16 | 6.25% |

## Per-Case Status & First Diverging Boundary

| Case | Category | Status | First Diverging Boundary | B1 Ingress | B2 Durable History | B3 Next Decision | B4 Output Frames | B5 Dual Reports | Stale Frames | Invented |
|---|---|---|---|---|---|---|---|---|---:|---:|
| `01` | `control_sequential` | **FAIL** | `B3_history_to_next_decision` | PASS (6/6) | PASS (2/2) | FAIL (0/2) | PASS | FAIL (0/2) | 0 | 0 |
| `02` | `interrupted_pre_first_frame` | **FAIL** | `B2_ingress_to_history` | PASS (8/8) | FAIL (0/2) | PASS (2/2) | PASS | FAIL (0/2) | 0 | 0 |
| `03` | `interrupted_stale_worker_race` | **FAIL** | `B2_ingress_to_history` | PASS (7/7) | FAIL (1/2) | FAIL (1/2) | PASS | FAIL (0/2) | 0 | 0 |
| `04` | `interrupted_mid_stream` | **FAIL** | `B3_history_to_next_decision` | PASS (7/7) | PASS (2/2) | FAIL (0/2) | PASS | FAIL (0/2) | 0 | 0 |
| `05` | `control_duplicate_envelope` | **FAIL** | `B2_ingress_to_history` | PASS (6/6) | FAIL (0/1) | PASS (1/1) | PASS | FAIL (0/1) | 0 | 0 |
| `06` | `control_repeated_phrase_distinct_ids` | **FAIL** | `B5_packet_to_reports` | PASS (7/7) | PASS (3/3) | PASS (3/3) | PASS | FAIL (0/3) | 0 | 0 |
| `07` | `fragment_hold_merge` | **FAIL** | `B5_packet_to_reports` | PASS (6/6) | PASS (1/1) | PASS (1/1) | PASS | FAIL (0/1) | 0 | 0 |
| `08` | `virtual_silence_continuity` | **FAIL** | `B5_packet_to_reports` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | FAIL (0/2) | 0 | 0 |
| `09` | `control_safety_preemption_mandatory_stop` | **FAIL** | `B2_ingress_to_history` | PASS (6/6) | FAIL (0/1) | PASS (1/1) | PASS | PASS (1/1) | 0 | 0 |
