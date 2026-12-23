# MIRA Voice — Twilio Devpost Track 1 Judging Rubric & Automated Regressions

This document permanently codifies the **5 official Twilio Devpost Track 1 judging criteria**, every finding surfaced during the clean-room Human Judge Evaluation (`#92`), the automated regression tests guarding each fix, and the exact remaining live-only / owner-gated deliverables required to exceed **8.5+/10** in Presentation and overall.

---

## 1. Official Twilio Devpost Track 1 Judging Rubric

All 5 criteria carry **equal weight (20% each)**. Ties are broken in the listed order:

| # | Category (Weight) | What Judges Evaluate | Offline `G1` Foundation | Live + Submission Target (`8.5+/10`) |
|---:|---|---|---|---|
| 1 | **Technological Implementation (20%)** | Real Twilio ConversationRelay integration, fail-closed signature validation, low-latency LLM orchestration, deterministic safety enforcement, clean architecture | Fail-closed `X-Twilio-Signature`, 6-hash `/health` parity, `<1 ms` monotonic `HAZARD_TERMINAL` + zero verbal unlock, verified `ABB ACS150 F0001` OEM lookup, SSE + instant revocation | Live Twilio ConversationRelay + direct OpenAI `gpt-5.4-mini` (`store: false`, `fallback: none`) with real barge-in on a public dial-in number |
| 2 | **Design (20%)** | Intuitive shop-floor UX on mobile (`390x844`) and desktop (`1280x800`), plain field terminology, zero dead-ends, clear safety/privacy states | Plain shop-floor UI (zero internal spec jargon), live Management Summary preview + Management Reader Code, accurate mobile withdrawal copy, 1-command local demo script | Live phone-to-mobile pairing demo showing real-time SSE updates, safety hold, and instant role revocation |
| 3 | **Potential Impact (20%)** | High-stakes industrial maintenance value (3 AM downtime, LOTO safety, shift-handoff continuity), zero app install, plant-floor trust | Orthogonal private-vs-shift-vs-management privacy model, zero restart authority, 20-entry verified OEM pack | Live dial-in proof showing immediate value for an industrial technician with only a phone |
| 4 | **Innovation & Idea (20%)** | Differentiation from generic "voice wrappers": deterministic safety lattice, mid-call equipment correction retiring wrong asset, voice-to-cookie SSE pairing | Monotonic safety lattice, 3-scope observation retirement, single-sender `P5→P1` gate, per-audience SSE revocation | Real barge-in mid-sentence correction + live OpenAI reasoning under strict safety guardrails |
| 5 | **Presentation (20%)** | Reproducible 60-second setup, transparent governance/IP docs, live dial-in number, `<3 min` public demo video, OSI-approved public `LICENSE` | 1-command `scripts/demo_local_call.py` walkthrough, `README.md` 60-second quickstart, `PRE_EXISTING_COMPONENTS.md`, `RIGHTS_AND_ATTRIBUTION.md`, `DEPLOYMENT_AND_ROLLBACK.md` | Live dial-in number (`G2`–`G6`), unedited `<3 min` public YouTube demo video, committed MIT/Apache-2.0 `LICENSE` (`D5`), `TJ-6` & `TJ-9` cleared |

---

## 2. Human Judge Findings (`#92`) & Permanent Automated Regressions

Every offline-fixable finding from Human Judge Evaluation `#92` is fixed in code and permanently guarded in [`tests/test_judge_experience_regressions.py`](../tests/test_judge_experience_regressions.py):

| # | Judge Finding (`#92`) | Fix Implemented | Permanent Automated Regression Test |
|---|---|---|---|
| 1 | **Flagship Demo Bug (`incident_controller.py:434`):** Speaking *"It is actually an ABB ACS150 showing F0001 and the drive display went dark before the trip"* triggered `unreadable_code = True` and silently wiped `F0001`, leaving the Companion UI with *"No verified manual citation yet"*. | `incident_controller.py` only sets `unreadable_code = True` when **no explicit fault code** is extracted, and never wipes an already-confirmed `confirmed_code` on historical symptom phrases like `"display went dark"`. | `test_flagship_sentence_preserves_f0001_and_followup_dark_display_never_wipes_code` + `test_flagship_e2e_chromium_dejargon_mgmt_preview_reader_code_and_mobile_copy` |
| 2 | **First-Time Judge Dead-End at `/companion/join`:** `README.md` started `uvicorn` without any CLI helper to simulate a call or obtain a 6-digit pairing code. | Added 1-command `$0` walkthrough [`scripts/demo_local_call.py`](../scripts/demo_local_call.py) (`--serve` interactive and `--oneshot` CI mode) and updated [`README.md`](../README.md) for a `<60 s` walkthrough. | `test_demo_local_call_oneshot_produces_redeemable_code_and_verified_citation` |
| 3 | **Robotic Offline Voice Stubs (`openai_adapter.py`):** `OfflineOpenAIDouble` repeated identical `"Acknowledged turn..."` stubs across turns regardless of equipment correction or verified OEM citation. | Upgraded `OfflineOpenAIDouble` default replies to reference confirmed equipment, fault code, verified OEM manual publication/page/summary when present, or unreadable-code guidance cleanly. | `test_offline_openai_double_is_equipment_and_oem_aware` |
| 4 | **Internal Spec Jargon Leaked into User UI:** Visible buttons/headings/pills showed `E12`, `E13a`, `E13b`, `§8.1.1`, `§8.1.2`, and `D7`. | Replaced all visible rendered labels with plain shop-floor English (*Confirm Passdown*, *Share with Next Shift*, *Approve Management Summary*, *Technician Passdown*, *Management Report*, *Verified OEM Manual*) while keeping DOM `id` selectors intact. | `test_flagship_e2e_chromium_dejargon_mgmt_preview_reader_code_and_mobile_copy` (asserts zero spec jargon in rendered `document.body.innerText` across Owner & Management views) |
| 5 | **Management Summary Unviewable from UI:** No owner preview and no Management Reader Code button in the Companion UI. | Added `management_preview` to owner snapshots (`reporting.py`), `POST /api/field/sheets/{job_id}/management-reader-code` (`403` before approval, `200` after approval), `#owner-management-preview`, and `#btn-management-reader-code` with live SSE revocation. | `test_flagship_e2e_chromium_dejargon_mgmt_preview_reader_code_and_mobile_copy` |
| 6 | **Mobile Withdrawal Copy Mismatch:** On `390x844` mobile, withdrawal banner said *"Use the confirmed equipment above"*, though Confirmed Equipment renders below Technician Passdown. | Updated `C1_D1_RETIRED_EQUIPMENT_NOTE` in `cmms_bridge.py` to *"Earlier drive identification withdrawn. Use the confirmed equipment shown in Confirmed Equipment."* and verified `390x844` & `1280x800` overflow. | `test_flagship_e2e_chromium_dejargon_mgmt_preview_reader_code_and_mobile_copy` |

---

## 3. Remaining Live-Only & Owner-Gated Items (Required for `8.5+/10` Submission)

These items intentionally remain **blocked on explicit owner approval / live credentials** (`$0.00` offline boundary preserved):

1. **Live Hosting & Dial-In Proof (`G2`–`G6`):**
   - Deploy standalone `mira-voice-twilio` on a dedicated single-instance host (`--workers 1`, HTTPS/WSS, `MIRA_OFFLINE_ONLY=0`, `OPENAI_API_KEY`, `TWILIO_AUTH_TOKEN`) per [`docs/DEPLOYMENT_AND_ROLLBACK.md`](DEPLOYMENT_AND_ROLLBACK.md).
   - Provision a public Twilio ConversationRelay dial-in number with verified upstream Twilio DID-pause cutoff and `$20.00` ring-fenced judging reserve per [`docs/RUNBOOK_G6.md`](RUNBOOK_G6.md).
   - Verify live `gpt-5.4-mini` (`store: false`, `fallback: none`) reasoning and real mid-sentence barge-in on an actual phone call.
2. **Public `<3 min` Unedited YouTube Demo Video (`G5`):**
   - Film a live phone call within the first 10–15 seconds showing: wrong PowerFlex 525 → mid-sentence barge-in correction to ABB ACS150 `F0001` (`3AFE68576032 Rev D, p. 130`) → phone Companion pairing → smoke emergency hold + rejected verbal unlock → shift passdown & management summary isolation + instant SSE revocation.
3. **Owner Rights & License Sign-Off (`D5`, `TJ-6`, `TJ-9`):**
   - Commit the owner-approved MIT or Apache-2.0 `LICENSE` file (`D5` held until owner sign-off).
   - Clear `TJ-6` (Twilio TTS voice commercial/competition terms) and `TJ-9` (trademark nominative-use review) in [`RIGHTS_AND_ATTRIBUTION.md`](../RIGHTS_AND_ATTRIBUTION.md).
