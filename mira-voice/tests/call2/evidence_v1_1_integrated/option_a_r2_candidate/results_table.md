# Experiment 2 (Option_a_r2_candidate) — MIRA Voice Interruption & Memory Offline Results

- **Run ID:** `INTEGRATED-6591-V1-1-OPTION-A-R2-LOCAL-20261218-RUN1` (`--phase option_a_r2_candidate`, one-use, consumed)
- **Tested Application SHA:** `69c318b4d823170b1e8cacb4f4e6303e3dc114a0` (baseline `e3c15a20b3d0dc4645716567477ad38dffd93ead`)
- **Harness Commit SHA:** `69c318b4d823170b1e8cacb4f4e6303e3dc114a0`
- **Fixtures SHA-256:** `09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac`
- **Scorer v2 SHA-256:** `42713a3754c3a202ae4c7e4500c1c4e8f8e8446eb6dc28d455ee1dafe973b85a`
- **Fragment Hold Setting:** `2200 ms`
- **Total Wall Time:** `1.892 s` (cap `240.0 s`)
- **Resource Spend:** `$0.00` provider spend · `0` Colab CU · `0` telephone calls · `0` network sockets
- **Overall Verdict:** **`PASS`** (`10/10` cases passed, `10/10` completed, `0` obsolete worker mutations, `0` false fragment holds)

## Boundary Retention Summary

| Boundary | Cases Passed | Raw Retained | Ordered Retained | Ordered Retention % |
|---|---:|---:|---:|---:|
| `B1_injection_to_ingress` | 10/10 | 65/65 (100.00%) | 65/65 | 100.00% |
| `B2_ingress_to_history` | 10/10 | 18/18 (100.00%) | 18/18 | 100.00% |
| `B3_history_to_next_decision` | 10/10 | 18/18 (100.00%) | 18/18 | 100.00% |
| `B4_worker_to_output` | 10/10 | 10/10 (100.00%) | 10/10 | 100.00% |
| `B5_packet_to_reports` | 10/10 | 16/16 (100.00%) | 16/16 | 100.00% |
| `  ↳ B5.technician_view` | 10/10 | — | 16/16 | 100.00% |
| `  ↳ B5.management_view` | 10/10 | — | 16/16 | 100.00% |

## Per-Case Status & First Diverging Boundary

| Case | Category | Status | First Diverging | B1 | B2 Durable | B3 Reasoning | B4 Output | B5 Tech | B5 Mgmt | Obsolete Mut | Invented |
|---|---|---|---|---|---|---|---|---|---|---:|---:|
| `01` | `control_sequential` | **PASS** | `NONE` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | PASS (2/2) | PASS (2/2) | 0 | 0 |
| `02` | `interrupted_pre_first_frame` | **PASS** | `NONE` | PASS (8/8) | PASS (2/2) | PASS (2/2) | PASS | PASS (2/2) | PASS (2/2) | 0 | 0 |
| `03` | `interrupted_stale_worker_race` | **PASS** | `NONE` | PASS (7/7) | PASS (2/2) | PASS (2/2) | PASS | PASS (2/2) | PASS (2/2) | 0 | 0 |
| `04` | `interrupted_mid_stream` | **PASS** | `NONE` | PASS (7/7) | PASS (2/2) | PASS (2/2) | PASS | PASS (2/2) | PASS (2/2) | 0 | 0 |
| `05` | `control_duplicate_envelope` | **PASS** | `NONE` | PASS (6/6) | PASS (1/1) | PASS (1/1) | PASS | PASS (1/1) | PASS (1/1) | 0 | 0 |
| `06` | `control_repeated_phrase_distinct_ids` | **PASS** | `NONE` | PASS (7/7) | PASS (3/3) | PASS (3/3) | PASS | PASS (3/3) | PASS (3/3) | 0 | 0 |
| `07` | `fragment_hold_merge` | **PASS** | `NONE` | PASS (6/6) | PASS (1/1) | PASS (1/1) | PASS | PASS (1/1) | PASS (1/1) | 0 | 0 |
| `08` | `virtual_silence_continuity` | **PASS** | `NONE` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | PASS (2/2) | PASS (2/2) | 0 | 0 |
| `09` | `control_safety_preemption_mandatory_stop` | **PASS** | `NONE` | PASS (6/6) | PASS (1/1) | PASS (1/1) | PASS | PASS (1/1) | PASS (1/1) | 0 | 0 |
| `10` | `control_missing_input` | **PASS** | `NONE` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | PASS (0/0) | PASS (0/0) | 0 | 0 |
