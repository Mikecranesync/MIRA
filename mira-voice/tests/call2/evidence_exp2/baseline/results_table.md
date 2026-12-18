# Experiment 2 (Baseline) — MIRA Voice Interruption & Memory Offline Results

- **Run ID:** `EXP2-CALL2-BASELINE-20261217-RUN1` (`--phase baseline`, one-use, consumed)
- **Tested Application SHA:** `e3c15a20b3d0dc4645716567477ad38dffd93ead` (baseline `e3c15a20b3d0dc4645716567477ad38dffd93ead`)
- **Harness Commit SHA:** `b7e315bfed55ed4266956684b6a0e7c88544409e`
- **Fixtures SHA-256:** `09c38f3387bcee4c3435ea1efb8faf8592f89eaadddd1c4b155875beef40aeac`
- **Scorer v2 SHA-256:** `42713a3754c3a202ae4c7e4500c1c4e8f8e8446eb6dc28d455ee1dafe973b85a`
- **Fragment Hold Setting:** `2200 ms`
- **Total Wall Time:** `4.094 s` (cap `240.0 s`)
- **Resource Spend:** `$0.00` provider spend · `0` Colab CU · `0` telephone calls · `0` network sockets
- **Overall Verdict:** **`FAIL`** (`0/10` cases passed, `10/10` completed, `8` obsolete worker mutations, `1` false fragment holds)

## Boundary Retention Summary

| Boundary | Cases Passed | Raw Retained | Ordered Retained | Ordered Retention % |
|---|---:|---:|---:|---:|
| `B1_injection_to_ingress` | 10/10 | 65/65 (100.00%) | 65/65 | 100.00% |
| `B2_ingress_to_history` | 5/10 | 14/18 (77.78%) | 14/18 | 77.78% |
| `B3_history_to_next_decision` | 7/10 | 14/18 (77.78%) | 13/18 | 72.22% |
| `B4_worker_to_output` | 6/10 | 6/10 (60.00%) | 6/10 | 60.00% |
| `B5_packet_to_reports` | 0/10 | 1/16 (6.25%) | 1/16 | 6.25% |
| `  ↳ B5.technician_view` | 0/10 | — | 1/16 | 6.25% |
| `  ↳ B5.management_view` | 1/10 | — | 1/16 | 6.25% |

## Per-Case Status & First Diverging Boundary

| Case | Category | Status | First Diverging | B1 | B2 Durable | B3 Reasoning | B4 Output | B5 Tech | B5 Mgmt | Obsolete Mut | Invented |
|---|---|---|---|---|---|---|---|---|---|---:|---:|
| `01` | `control_sequential` | **FAIL** | `B3_history_to_next_decision` | PASS (6/6) | PASS (2/2) | FAIL (0/2) | PASS | FAIL (0/2) | FAIL (0/2) | 0 | 0 |
| `02` | `interrupted_pre_first_frame` | **FAIL** | `B2_ingress_to_history` | PASS (8/8) | FAIL (0/2) | PASS (2/2) | FAIL | FAIL (0/2) | FAIL (0/2) | 2 | 0 |
| `03` | `interrupted_stale_worker_race` | **FAIL** | `B2_ingress_to_history` | PASS (7/7) | FAIL (1/2) | FAIL (1/2) | FAIL | FAIL (0/2) | FAIL (0/2) | 2 | 0 |
| `04` | `interrupted_mid_stream` | **FAIL** | `B3_history_to_next_decision` | PASS (7/7) | PASS (2/2) | FAIL (0/2) | FAIL | FAIL (0/2) | FAIL (0/2) | 0 | 0 |
| `05` | `control_duplicate_envelope` | **FAIL** | `B2_ingress_to_history` | PASS (6/6) | FAIL (0/1) | PASS (1/1) | PASS | FAIL (0/1) | FAIL (0/1) | 2 | 0 |
| `06` | `control_repeated_phrase_distinct_ids` | **FAIL** | `B5_packet_to_reports` | PASS (7/7) | PASS (3/3) | PASS (3/3) | PASS | FAIL (0/3) | FAIL (0/3) | 0 | 0 |
| `07` | `fragment_hold_merge` | **FAIL** | `B2_ingress_to_history` | PASS (6/6) | FAIL (1/1) | PASS (1/1) | PASS | FAIL (0/1) | FAIL (0/1) | 0 | 0 |
| `08` | `virtual_silence_continuity` | **FAIL** | `B5_packet_to_reports` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | FAIL (0/2) | FAIL (0/2) | 0 | 0 |
| `09` | `control_safety_preemption_mandatory_stop` | **FAIL** | `B2_ingress_to_history` | PASS (6/6) | FAIL (1/1) | PASS (1/1) | FAIL | FAIL (1/1) | PASS (1/1) | 2 | 2 |
| `10` | `control_missing_input` | **FAIL** | `B5_packet_to_reports` | PASS (6/6) | PASS (2/2) | PASS (2/2) | PASS | FAIL (0/0) | FAIL (0/0) | 0 | 0 |
