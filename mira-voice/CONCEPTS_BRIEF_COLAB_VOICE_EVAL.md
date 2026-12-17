# Phone-Free Deep Voice Walkthroughs & High-Volume Colab Audio Experimentation (EGM Step 1 Brief)

* **Status:** Step 1 Ideation & Problem Drilling (awaiting Codex review & boundary confirmation before Goldfish review / `/egm-draft` / TDD build)
* **Date:** 2026-12-17
* **Related PRs:** PR #6591 (`feat/mira-voice-conversationrelay`), PR #6592 (`MIRA_VOICE_SPEC.md`), PR #6593 (`capture-app-workflow`)

---

## 1. Problem Statement

Short 4-to-8-turn automated PSTN smoke calls proved basic webhook routing, manual retrieval, and safety stops, yet failed to catch three defects that surfaced immediately during the first 14-turn human troubleshooting call:

1. **Deep multi-turn measurement collisions:** Spoken electrical readings at Turn 10 (`"a hundred and twenty volts at the coil"`, transcribed by Deepgram as `"a 120 volts"`) collided with fault-code regexes (`A120`) and derailed an active diagnosis right before root-cause closure.
2. **Human meter-reading cadence:** Real technicians pause `1.5–2.2 s` mid-sentence while probing terminals (`"Yeah, I'm getting uh..."` → `"looks like..."` → `"120 volts"`), causing aggressive endpointing to split one thought into three turns and talk over the caller.
3. **Acoustic TTS defects invisible in text logs:** Text transcripts read `"PowerFlex 525"` and `"A120"`, while the actual audio pronounced `"PowerFlex five hundred and twenty-five"` and `"all one hundred twenty"`.

Requiring a human founder to place manual phone calls after every code iteration does not scale to hundreds or thousands of diagnostic trees, accents, background noise profiles, and adversarial edge cases.

---

## 2. Stress-Tested Contradictions & Counter-Arguments

### Contradiction A — "1,000+ Live Voice Experiments in Google Colab" vs. Telecom Cost & 1x Wall-Clock Limits
* **Failure mode:** Running 1,000 three-minute calls through live Twilio PSTN ConversationRelay costs `~$277.50` (`$0.0925/min` two-leg) and takes `50` serial hours at 1x audio clock speed. Google Colab provides zero speedup if every call blocks on live PSTN audio.
* **Counter-risk on synthetic Colab replacement:** Replacing Twilio's hosted Deepgram recognizer entirely with open-weight Whisper in Colab runs 50–100x faster at `$0` telecom cost, **but** Whisper does not make identical transcription splits/drops as Deepgram (`"ACS 1 50"`, clipped `"CA"`, `"a 120"`).
* **Candidate resolution (3-Tier Pyramid):**
  1. **Tier 1 (Local WebSocket Deep-Walk Harness, `$0`, `0 CU`, `<10 s`):** Multi-turn (12–20 turn) scripted & adversarial technician state-machine callers driving the unmodified MIRA Voice WebSocket server through complete electrical fault trees (fault → disconnect check → meter pauses → bad relay coil / shorted lead / jammed load → root cause → Technician & Management report verification).
  2. **Tier 2 (Google Colab Keyless GPU Acoustic & Perturbation Sweep, `$0` API / bounded CU):** Use Colab GPUs (`3,333 CU` available, guarded by `safe_run.py` CU/wall-clock caps) to synthesize diverse caller audio (varied voices, speech rates, `1.5–2.5 s` mid-sentence hesitations, `85 dB` plant-floor noise + G.711 `8 kHz` μ-law telephone codec degradation), run ASR + MIRA Voice Python engine + TTS audio round-trip checks to catch pronunciation errors and acoustic glitches across 1,000+ trajectories without exposing Doppler secrets.
  3. **Tier 3 (Capped Live Twilio PSTN Gate, `<$0.50/release`):** Run 3–5 real two-way Twilio PSTN loopback calls (`live_pstn_tester.py`, including 1 dual-channel audio RMS/ASR audit with immediate recording deletion) only after Tiers 1 and 2 pass 100%.

### Contradiction B — "Scripted First Phone Walks" vs. Unscripted Hackathon Judging
* **Failure mode:** Hardcoding scripted conversation trees into MIRA's server (`app.py` / `intelligence.py`) creates brittle demo-ware that collapses when an unscripted hackathon judge phrases a symptom differently or interrupts mid-turn.
* **Boundary rule:** All scripting belongs strictly inside the **automated caller / test harness** ("scripted technician fault-tree walks"), **never** inside MIRA's server. MIRA's server must pass deep 15-turn guided walks using general diagnostic reasoning, OEM manual grounding, and general FSM rules.

### Contradiction C — Google Colab Execution vs. PRD §4 Secret & Egress Rules
* **Failure mode:** Exporting `TWILIO_AUTH_TOKEN` or production Doppler credentials into remote Google Colab runtimes violates FactoryLM's Doppler-only secret policy (`PRD §4`).
* **Boundary rule:** Colab workers must operate **keylessly** against sanitized/clean-room OEM SQLite packs (`mira_offline_packs_v2_external.db`) and open-weight audio/LLM models (or replay captured Deepgram transcript perturbation corpora), keeping all Twilio/Anthropic credentials strictly on CHARLIE inside Doppler `factorylm/dev_mira_voice`.

---

## 3. Open Questions for Review Before `/egm-draft` & Vertical-Slice TDD

1. **Tier 2 ASR Fidelity:** Should Colab sweeps run strictly keyless (open-weight ASR + rule-based Deepgram perturbation injectors modeled on real call logs like spaced digits, clipped leading vowels, and `"a <number>"` formatting), or should CHARLIE run a small local batch against Deepgram's pre-recorded audio API (faster than 1x real-time, no Twilio per-minute fee) before Colab scale-out?
2. **Canonical Deep Fault-Tree Walks (First 5 Scripted Caller Journeys):** Confirm the target 12-to-18-turn end-to-end physical fault scenarios (e.g., `PF525 F004` open 120V upstream control relay coil; `GS10 ocA` mechanical jam vs. short `P01.12` ramp; `GS10 GFF` pinched motor lead insulation failure; `ABB ACS150 F0001` shorted motor winding; multi-drive mid-call panel correction + callback recovery).
3. **Pass/Fail Promotion Gates:** Confirm exact thresholds for a 1,000-run sweep (e.g., `0` false fault-code hijacks on spoken measurements, `0` uncited numeric specs, `100%` emergency preemption, `>=95%` root-cause & report completion on deep walks, and `0` literal hundred-expansion pronunciation regressions on registered drive models/codes).
4. **CU & Dollar Budget Per Sweep:** Confirm hard per-sweep cap enforced by `safe_run.py` (e.g., `<= 15 CU` and `$0.00` external API spend per 1,000-experiment Colab batch).
