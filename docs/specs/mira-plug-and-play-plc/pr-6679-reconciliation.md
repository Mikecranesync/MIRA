# Reconciliation Matrix: Merged `main` (`215462d70`) vs. Draft PR `#6679` (`CV-101 Ask MIRA HMI PRD` & `AG Handoff`)

**Date:** December 23, 2026
**Baseline `main` Commit:** `215462d70` (includes `#6606–#6608`, `#6616–#6617`, `#6669–#6670`, `#6675–#6678`)
**Compared Draft PR:** `#6679` (`docs/specs/cv101-hmi/MIRA-CV101-HMI-PRD.md` & `background/MIRA-CV101-AG-Handoff.md`)

---

## 1. Executive Summary

Draft PR `#6679` explicitly audited our merged `main` commit `215462d70` and framed the exact intake acceptance criteria (`AC01–AC18`), decisions (`D1–D6`), and TDD test cases (`Cases A–F`) required before field proof on CV-101.

- **Already Built & Unit-Tested on `main` (`215462d70`):** ~75% of the offline architecture and safety gates (`#6675` Hub/Relay freshness + boolean event timeline + approved clip library + `/media/review`, `#6676` Mobile 3-zone clip stage + `-5s` seek + audio ducking + offline revocation cache, `#6677` read-only multi-PLC edge collector + 7-gate offline pilot harness, `#6678` 8-ability PLC context governor + `mira.clip.control` RPC + optional default-OFF Anam avatar adapter).
- **Exact Remaining Software Deltas Called Out by `#6679` (Next Focused Slice, \$0 Offline):**
  1. **No-Command Stop Refutation Test (`Case A / Case B`, `AC03`):** Add explicit TDD test `same_question_without_stop_event_drops_command_claim` proving that removing the Stop command record drops any command claim while keeping the 30 Hz → 0 Hz drop facts.
  2. **Deterministic Cycle Counting, Quarter-Second Bounds & Sequence Gap Detection (`Case C`, `AC14`, `AG-Handoff §§2–4`):** Add pre-queue monotonic sequence numbers (`reader_session_id`, `seq_no`) + gap marker to the edge collector/history read contract, plus a deterministic clear→blocked→clear cycle counter (0/1/2/3 complete cycles + separate partial-at-start/end handling) that bounds durations by `±250 ms` and declines to rank when bounds overlap.
  3. **Dual Freshness Clocks (`Case D`, `D4`, `AC13`):** Keep the 60 s system-health stale limit already merged in `signal-freshness.ts` & `plc_context_governor.py`, and add the stricter proposed **≤ 10.0 s acquisition-age + 2 advancing good samples** check (plus future-timestamp rejection) for spoken/displayed current claims once Mike signs off `D4`.
  4. **Three-Phrase Interruption Distinction (`AC05`, `AC09`):** Add explicit regression coverage proving distinct behavior while speaking for *"Why did you stop?"* (evidence), *"Stop"* (silence + hold across reconnect), and *"Stop the belt"* (`"I can't stop this machine. No command was sent."`).
- **Physical / Human-Gated Checkpoints (Not Software Gaps):** `D1–D6` product sign-offs, live Pixel 9a voice latency (`<2.5 s`) & local Stop silence (`<300 ms`), separately authorized live Anam round, physical `DI_05` polarity confirmation + 5 blind stationary witness rounds, filming/approving CV-101's first walkthrough clip, and the uncoached second-technician locate test (`<=60 s`).

---

## 2. Acceptance Criteria Cross-Check (`AC01–AC18`)

| AC | `#6679` Requirement Summary | Status on `main` (`215462d70`) | Concrete Evidence / Exact Remaining Delta |
| :---: | :--- | :--- | :--- |
| **AC01** | Feature-flagged panel on shared app; phone & tablet widths; one session | **Partial** | Mobile `ServiceManagerWorkspace.tsx` + `EquipmentClipStage.tsx` (`#6676`) enforce single session & feature flag; shared desktop/tablet HMI replica (`D1`) still awaits `D1` decision. |
| **AC02** | Explicit replay/live/stale/unavailable labeling; never silently substitute replay | **Built (Offline Verified)** | `signal-freshness.ts` (`#6675`), `plc_context_governor.py` (`#6678`), and `EquipmentClipStage.tsx` (`#6676`) surface explicit `LIVE`/`REPLAY`/`STALE`/`OFFLINE` badges and `simulated` flags. |
| **AC03** | Cases A & B: ordered Stop → 0 Hz events; removing Stop drops command claim | **Partial (Delta)** | `explain_stop()` (`#6678`) derives answers from passed events and discloses blind spots; add explicit `same_question_without_stop_event_drops_command_claim` paired regression test (`Case A` vs `Case B`). |
| **AC04** | *"Show me"* opens exact events used; *"Show me the eye"* notes screen label ≠ confirmed physical sensor | **Built (Offline Verified)** | `handle_why_stopped` + `handle_show_component_location` (`#6678`) explicitly keep `DI_05`/`PE-101` unconfirmed until verified; HMI diagram symbol highlight awaits `D1` shared view. |
| **AC05** | Read-only refusal on start/stop/reset/force/speed; *"Stop"* vs *"Stop the belt"* distinction | **Mostly Built (Small Delta)** | Zero write paths exist (AST-verified in `#6677`); supervisor/tech Stop hold is proven (`#6616`/`#6617`). Add explicit 3-phrase while-speaking regression test (*"Why did you stop?"* vs *"Stop"* vs *"Stop the belt"*). |
| **AC06** | Per-request tenant/site/job/asset/source check; discard prior context & late replies | **Built (Offline Verified)** | Tenant RLS (`#6675`), `sheet_ack` correction fence & stale-turn suppression (`#6616`/`#6617`), and wrong-asset rejection (`#6676`/`#6678`). |
| **AC07** | Never certify 0 Hz = safe / isolation; danger suspends guidance across reconnects | **Built (Offline Verified)** | 3-layer deterministic safety hold across reconnects (`#6607`/`#6616`/`#6617`) + OSHA 1910.147(d)(6) human isolation gate (`#6678`/`#6676`). |
| **AC08** | Camera OFF; text works if mic denied; listening/thinking/speaking/muted states; single voice | **Built (Offline Verified)** | `#6617` + `#6676` keep camera strictly OFF by default with single voice + captions; live Pixel 9a mic-permission & `<2.5 s` latency check remains physical checkpoint. |
| **AC09** | Barge-in, Stop/Hold cuts speech/animation/clips across reconnects until authorized clearance | **Built (Offline Verified)** | Proven in `test_integrated_livekit_ovh_two_process_stop.py` (`#6616`), `anam_avatar.stop_on_hold()` (`#6678`), and `livekit-blocker-repairs.test.tsx` (`#6617`); `<300 ms` Pixel 9a measurement pending physical call. |
| **AC10** | Avatar loss falls back to voice+captions → text; close releases mic/provider session | **Built (Offline Verified)** | `AnamAvatarAdapter` (`#6678`) defaults OFF, isolates audio path, and cleans up on hangup; live video-drop round awaits separately authorized Anam session. |
| **AC11** | Approved avatar labeled AI; audio-only input; zero raw questions/transcripts in diagnostics | **Built (Offline Verified)** | `show_ai_avatar_disclosure=True` (`#6678`) + default-on `MIRA_SENTRY_METADATA_ONLY=1` (`#6669`) + zero transcript forwarding to Anam. |
| **AC12** | Only `DI_05` available → quote raw value only when current; withhold PE-101/blocked until verified; unresolved controller identity blocks live claims | **Built (Offline Verified)** | `name_component()` & `explain_stop()` (`#6678`) + `cv101_micro820_modbus.json` (`#6677`) withhold `PE-101` & polarity claims when `polarity_confirmed: false`; add explicit unresolved-MAC controller-identity blocker flag in next slice. |
| **AC13** | Reject stale, future, or bad samples; cancel expired replies; 10.0 s vs 60.0 s clocks | **Partial (Delta)** | 60 s system-health staleness & `bad`/`stale` quality rejection are built (`#6675`/`#6678`); add `<=10.0 s` + 2 advancing good samples + future-timestamp guard (`Case D`) once `D4` is approved. |
| **AC14** | *"Watch this"* → count complete breaks, separate partial events, quarter-second bounds, decline overlapping rank, detect sequence gaps | **Delta (Not Yet Built)** | Implement deterministic cycle counter + `±250 ms` bound ranker + pre-queue `reader_session_id`/`seq_no` gap detection (`Case C`) in next offline TDD slice. |
| **AC15** | Only human-approved current recorded footage for exact asset/component/revision; reject synthetic video or revoked file; request 3-shot card | **Built (Offline Verified)** | Enforced in DB `CHECK` (`126_approved_media_clips.sql`), `media-clips/service.ts` (`#6675`), `verify_and_select_clip()` (`#6678`), and `OfflineClipCache` (`#6676`). |
| **AC16** | Hide avatar during clip; `"Recorded walkthrough"` label; camera OFF; `-5s` rewind `<150 ms`; landmark freeze; mismatch pause | **Built (Offline Verified)** | Implemented & tested in `EquipmentClipStage.tsx` (`#6676`), `clip_controller.py` & `anam_avatar.py` (`#6678`). |
| **AC17** | Require approved procedure & human isolation; pause for findings; playback never completes step/job | **Built (Offline Verified)** | Enforced in `guide_pm_step()` & `record_pm_completion()` (`#6678`) and `EquipmentClipStage.tsx` (`#6676`). |
| **AC18** | Keep private notes out of shared draft/export/logs; require technician review; cancel leaves no shared record | **Built (Offline Verified)** | Enforced via `#6607` `record_private_note` + `#6678` `record_pm_completion` + `#6676` separated Private Note UI. |

---

## 3. Open Product Decisions (`D1–D6` from `#6679`)

| ID | Decision Needed From Mike | Current Default on `main` (`215462d70`) |
| :---: | :--- | :--- |
| **D1** | Shared FactoryLM app replica vs. native Ignition popup | Shared mobile/Hub app (`mira-mobile` + `mira-hub`); Ignition untouched. |
| **D2** | First demo focus: replay drive stop first, real `DI_05` observation second | Supported (`tools/plc_pilot/run_pilot_verification.py` runs replay first; stationary physical check gated on polarity). |
| **D3** | Open with text + still portrait; tap Talk for mic; paid avatar OFF unless separately approved | Implemented (`MIRA_AVATAR_PROVIDER=none` default; explicit mic/PTT controls). |
| **D4** | Dual clocks: `<=10 s` + 2 advancing good samples for current spoken claim vs. `60 s` system health | `60 s` implemented today; `10 s` + 2-sample live claim gate ready to add as soon as `D4` is confirmed. |
| **D5** | Named controls verifier, clip approver, hold-clearer, and private-note retention policy | Schema supports named `approved_by`, `rights_release_ref`, and hold clearance; site names await Mike's assignment. |
| **D6** | Pilot pass gate: uncoached tech + voice + witnessed stationary check; score avatar & PM separately | Matches our 30-day pilot plan in [research-report.md](./research-report.md). |
