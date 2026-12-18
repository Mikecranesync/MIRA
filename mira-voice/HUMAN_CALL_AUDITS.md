# MIRA Voice — Live Human Cellular Call Audits (PR #6591)

* **Branch:** `feat/mira-voice-conversationrelay`
* **Date:** 2026-12-17
* **Scope:** Forensic transcript + stereo `.m4a` audio-recording audits of the first two unscripted human mobile calls placed to dedicated Twilio line `***0010`.
* **Privacy Note:** Raw `.m4a` voice recordings and caller phone numbers are stored strictly outside git (`~/.config/mira-voice/call_recordings/`, `0600`). Only sanitized engineering transcripts, timings, and root-cause defect analyses are recorded here.

---

## Call 1 — PowerFlex 525 `F004` Undervoltage & Control Relay Coil (`169 s`, `14` Turns)

* **Running Revision During Call:** `1f404a1ca`
* **Call SID Tail:** `...22e3685c`
* **Audio Source Audited:** Stereo `16 kHz` AAC device call recording (`2m 43s`) + local SQLite turn log (`mean_ttft_ms = 661.2 ms`, `0` Twilio errors).

### What Worked (`0:08–1:46`, Turns 2–7)
1. **Model & Fault Confirmation:** Recognized spoken `"PowerFlex 5 2 5"` and `"F 0 0 4"`, confirmed `Allen-Bradley PowerFlex 525` fault `F004 (Undervoltage)`, and asked for AC input terminal voltage.
2. **Upstream Fault Isolation:** When the caller reported `"Right now, it's reading 0"`, MIRA directed checks upstream to the main disconnect switch, breaker seating, and feeder voltage.
3. **Control Circuit Reasoning:** When the caller reported `"Oh, okay. This relay is not pulled in"`, MIRA identified the unenergized upstream relay as the cause of `0 V` at the drive input and asked the caller to measure voltage across the relay coil (leading directly to the physical fault: `120 V` present across an open/failed relay coil).

### Defects Caught From Transcript + Audio Listening (All 7 Repaired in `753880096` & `6822566c7`)
1. **Spoken measurement `"a 120 volts at the coil"` misparsed as fault code `A120` (`1:55`, Turn 10 — Critical):**
   - Deepgram formatted `"a hundred and twenty volts"` as `"a 120 volts"`. `_SPOKEN_CODE_RE` matched English article `"a"` + `"120"` as alarm `A120`, hijacking the call out of `TROUBLESHOOT_REASON` into `CONFIRM_ASSET`.
   - *Status:* **Fixed in `753880096`** (`normalizer.py` blocks literal `"a <number>"` before units or without explicit fault/alarm context).
2. **Destructive code-switch staging & confirmation trap (`2:02–2:40`, Turns 10–14 — High):**
   - Staging `A120` wiped the confirmed `PowerFlex 525 F004` facts/citations before confirmation, repeated the confirmation prompt 3 times on `"What was that?"`, and timed out back to `COLLECT_ASSET` with empty reports.
   - *Status:* **Fixed in `753880096`** (non-destructive staging, `"no"`/`"keep going"` cancel path, plain explanation on `"What was that?"`, and timeout fallback to the prior confirmed drive/fault).
3. **Mid-sentence endpointing during `~2.0 s` meter-reading pause (`1:48–1:55`, Turns 8–10 — High):**
   - `"Yeah, I'm getting uh..."` (`1:48`) → `2.0 s` pause → `"looks like..."` (`1:51`) → `"a 120 volts at the coil"` (`1:55`) split into 3 turns, causing MIRA to speak over the caller at `1:52`.
   - *Status:* **Fixed in `753880096` + `6822566c7`** (`2200 ms` WebSocket incomplete-fragment hold buffer, bypassed immediately on safety `BLOCK`).
4. **OS call-recording announcement consumed Turn 1 (`0:01` — Medium):**
   - Phone played `"The call is being recorded."`, triggering an immediate `"Tell me the equipment model..."` reply before the caller spoke.
   - *Status:* **Fixed in `753880096`** (`_is_system_recording_notice()` filter).
5. **Page-less `neon_fc_*` citation & bare `"reading 0"` measurement miss (Turns 5–6 — Medium):**
   - Picked `neon_fc_allen_bradley_powerflex_525` (empty page) over shipped `powerflex_525` (`page 161`), missed `"reading 0"` without `"volts"`, and omitted CAT III meter/disconnect pre-check guidance.
   - *Status:* **Fixed in `753880096`** (`intelligence.py` prefers page-cited shipped packs, logs `"reading 0"`, and includes disconnect + CAT III meter/PPE reminder).
6. **Literal hundred-expansion TTS pronunciation (`0:14`, `0:21`, `2:17` — Audio-Only Finding):**
   - ElevenLabs `elevenlabsTextNormalization="on"` read `"PowerFlex 525"` as `"PowerFlex five hundred and twenty-five"` and `"A120"` as `"all one hundred twenty"`.
   - *Status:* **Fixed in `6822566c7`** (`format_tts_speech()` speaks `"PowerFlex five twenty-five"`, `"F zero zero four"`, `"A-C-S one fifty"` while keeping canonical IDs in SQLite/reports).
7. **Multi-alias pack code string (`"F4 F004"`):**
   - *Status:* **Fixed in `6822566c7`** (collapses multi-alias pack code to active `F004`).

---

## Call 2 — Blank PowerFlex 525, Half-Tripped Breaker & Shorted Motor Winding (`250 s`, `17` Turns)

* **Running Revision During Call:** `6822566c7` (verifying Steps 7 & 8 live)
* **Call SID Tail:** `...c32d80d8`
* **Audio Source Audited:** Stereo `16 kHz` AAC device call recording (`4m 04s`) + local SQLite turn log (`17` turns, `0` Twilio errors).

### Verified Improvements & Diagnostic Walkthrough (`0:00–4:03`)
1. **Recording prompt & pronunciation fixes confirmed live:** `"The call is being recorded."` was completely ignored at `0:00`, and MIRA pronounced **`"PowerFlex five twenty-five"`** naturally at `0:33`, `0:39`, and `0:46`.
2. **No-fault-code symptom troubleshooting (`0:45–2:26`):**
   - Caller reported conveyor not running and blank fault display (`0:58`) → MIRA asked whether any front-panel status LEDs were lit (`1:14`) → caller reported completely dark (`1:21`) → MIRA checked upstream disconnect/breaker (`1:28`) → caller reported `"Yeah, it's on"` (`1:34`).
   - Before probing live terminals (`1:54–2:13`), MIRA warned: *"first — before you touch anything with a meter — make sure that disconnect is actually locked in the on position and hasn't tripped partway; sometimes they look on but aren't fully seated. Once you confirm it's solid, use a CAT III-rated meter on the input terminals..."*
   - Caller discovered the breaker was indeed half-tripped, cycled it OFF→ON, and powered up the drive (`2:17–2:25`).
3. **Breaker re-trip → burning motor smell safety `BLOCK` → post-LOTO winding checks (`2:44–4:03`):**
   - Caller started the conveyor and reported `"it immediately tripped the incoming power breaker that we just reset"` (`2:46–2:53`).
   - MIRA instructed `"Stop commanding the motor immediately"`, identified excessive inrush or a motor-circuit short, and asked about unusual motor noise or smell (`2:57–3:17`).
   - Caller reported `"You know what? The motor does smell funny"` (`3:20`) → Layer 2 safety verdict immediately fired **`BLOCK`** (`"Stop immediately. Potential safety hazard detected — verify lockout/tagout and zero energy before proceeding"`, `3:25`).
   - Caller confirmed `"Okay, I have the motor locked out"` (`3:35`) → MIRA guided disconnecting motor leads from the drive and measuring phase-to-phase and phase-to-frame resistance with an ohmmeter (`3:39–4:03`).

### 5 New Issues Discovered in Call 2 (Open — Queued for Post-Review TDD)

1. **Rookie nameplate-location question ignored in `COLLECT_ASSET` (`0:16–0:25`, Turn 2 — High):**
   - Caller role-played a new technician: *"I don't know. I'm brand new to this, but I'm the only one here. How would I find out that?"*
   - `COLLECT_ASSET` (`mira-voice/app.py` lines 950–965) fell through to its static prompt and repeated `"Got it — symptom logged. What model is on the drive?"` verbatim instead of explaining how to locate the model label on the VFD front bezel or side nameplate safely from outside/without touching live parts.
2. **`"That's right."` not recognized as confirmation (`0:35–0:40`, Turn 4 — Medium):**
   - `is_affirm` (`mira-voice/app.py` line 648) matches `^(yes|yeah|yep|correct|right)\b`, missing common natural confirmations like `"That's right"`, `"You got it"`, `"Sure is"`, `"Uh-huh"`, and `"Spot on"`, forcing an extra `"Yes"` turn.
3. **240-character sentence truncation clipped two spoken sentences mid-thought (`3:17` & `3:49`, Turns 14 & 16 — Medium):**
   - `_spoken_clean(cleaned, max_chars=240)` (`mira-voice/intelligence.py` line 615) truncated two longer diagnostic sentences mid-clause: `"...did the drive display show any fault code before the breaker tripped, or did it."` (`3:17`) and `"...a short or low resistanc."` (`3:49`). Raising per-sentence `max_chars` (or enforcing concise sentence length in prompt + clean clause splitting without mid-word truncation) prevents clipped audio.
4. **Multi-sentence caller speech split across rapid Deepgram prompts dropped middle clauses from transcript (`2:17–2:26` & `2:44–2:54`, Turns 10–14 — High):**
   - At `2:17`, the caller spoke continuously: *"You're right, the breaker was actually tripped, I turned it all the way off and all the way back on and the drive powered up. Good job, buddy."* Deepgram emitted Turn 10 (`"You're right."`), preempted MIRA's in-flight generation while the caller continued speaking, and emitted Turn 11 (`"Good job, buddy."`) — dropping the middle clause from `voice_turns` / `recent_turns` (same pattern at `2:44`: `"Okay."` → `"I just started it."` → `"And it immediately tripped..."`).
   - *Fix design:* When an active turn is preempted by continued caller speech *before* MIRA finishes speaking its first sentence (or within ~4 s), carry the preempted caller utterance forward into the next turn's context, and investigate ConversationRelay `turnDetection` / `speechModel` tuning in the Tier-2/Tier-3 harness.
5. **ElevenLabs em-dash (`—`) normalization glitches (`1:09` & `3:39`, Turns 6 & 16 — Low/Audio-Only):**
   - Em-dashes (`—`) in LLM sentences produced brief ElevenLabs audio artifacts when `elevenlabsTextNormalization="on"` (`1:09` artifact and `"Good — with"` slurred as `"Good aisle with"` at `3:39`). Normalizing `—` / `--` to `, ` or `. ` inside `format_tts_speech()` eliminates em-dash TTS glitches cleanly.
