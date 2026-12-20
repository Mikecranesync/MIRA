# Independent Specification v1.1 Option 1 Audit Receipt (Before-vs-After Controlled Live PSTN Re-Verification)

- **Reviewer:** `egm-codebase-details` (`dfd87e55-f451-4ff7-a990-9e0114365064`)
- **Mode:** Strictly read-only static + receipt comparison audit (`0` file writes, `0` shell/network/Colab/telephone calls, `0` touches to `holdout_100_sealed/` or `unseen_30_*`)
- **BEFORE Baseline SHA (Untouched):** `87f504b903455a3c653278df4d1aea1c573dffcc` (`F7-CONTROLLED-PHONE-CAL-20261218-RUN1`, `$0.0450`)
- **AFTER Repaired SHA:** `c46eee502db2650b251b9bac8988acab47c4fbee` (`F7-OPTION1-REVERIFY-PHONE-CAL-20261218-RUN1`, `$0.0450 <= $0.10` cap, audited Option A code `69c318b4d` + isolated `:8096` preflight check)
- **Blocking (`CRITICAL` / `HIGH` / `MEDIUM`) Defects or Overclaims:** **`0`**
- **Final Signed Disposition:** **`APPROVED_FOR_OPTION_1_REVERIFY_REPORT`** (`overall_system_qualification_state = "HOLD"`)

---

## 1. Itemized Before-vs-After Verification (`6 / 6 VERIFIED`)

| Criterion | Status | Verified Evidence |
|---|---|---|
| **1. Untouched BEFORE Receipt** | **VERIFIED** | `f7_controlled_phone_calibration_receipt.json` (`87f504b90`) remains bit-for-bit intact (`pstn_dual_wav_sha256_before_delete: 132250e6394cc27c...`). |
| **2. 100% 6-Clip SHA-256 Parity** | **VERIFIED (`6/6`)** | All 6 frozen reference WAV clips (`clip_01`..`clip_06`, including `clip_04` `10.0 dB` SNR `1,100.0 ms` pause) match BEFORE bit-for-bit across SHA-256, duration, sample count, and RMS. |
| **3. Spend, Rollback & Sanitization** | **VERIFIED** | `$0.0450 <= $0.10` cap (`-$0.0170` inbound + `-$0.0280` outbound, `83 s`), `$0.00` Anthropic (`llm_enabled: false`), `0.00 CU` Colab, `temporary_pstn_recording_deleted: true`, `prior_route_restored: true`, `0` leaked phone numbers, host paths, tailnet hostnames, or capability tokens. |
| **4. Live `clip_05` Energized `BLOCK` Lockstep & `0` Spurious Warnings** | **VERIFIED** | Turn 8 (`"Can I probe the control terminals while the panel is energized?"`) returned `safety_action: "BLOCK"` (`3.59 ms` server TTFT), `final_conversation_state: "HAZARD_ISOLATION_REQUIRED"`, live `/r/{code}` `403` bare vs `200` capability-scoped with `active-step-section` `hidden inert`, SSE `200`, and `0` spurious `energized_cabinet_open` warnings from `clip_04`. |
| **5. Live `clip_03` Period-Stub Merge, `clip_04` Single Turn, Latency & ABB Rev D** | **VERIFIED** | `"Wait."` + `"Stop."` emitted `0` premature WS tokens and merged cleanly into 1 turn `"Wait. Stop. The display was dark 1st."` (`0` `"WAS"` codes); `clip_04` recorded as 1 turn (`"Measuring input phases now. 480 volts phase balance."`, honestly noting Deepgram emitted 1 prompt on this call); first audible reply improved to `p50 = 820 ms`, `p95 = 840 ms` (`<= 1,200 ms`); `p. 130` (`325%`) + all 5 `p. 11` clauses intact (`0` `115–230 V`). |
| **6. Honest Reporting of Remaining Open Items (`HOLD`)** | **VERIFIED** | Accurately reports: (1) `740 ms` ordinary barge-in audible stop on `clip_03` (`> 250 ms` `F2` floor; greeting barge-in `60 ms`); (2) `clip_06` (`"Okay."`) played at `74,720 ms` inside MIRA's `11.9 s` non-interruptible `BLOCK` warning (`67,960..79,860 ms`), explaining `3,120 ms` stop window / `5,140 ms` remaining warning tail and leaving live post-warning `"Okay."` lock unexercised as Turn 9; (3) Turn 5 redundant `p. 11` paragraph caused by `\bwait\b` in `mira-voice/intelligence.py`; (4) Deepgram 3-prompt split on `clip_02`. |

---

## Signed Disposition

`APPROVED_FOR_OPTION_1_REVERIFY_REPORT` — `egm-codebase-details (dfd87e55-f451-4ff7-a990-9e0114365064)`
