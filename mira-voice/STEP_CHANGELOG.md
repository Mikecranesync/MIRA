# MIRA Voice — Step-by-Step Change Record (PR #6591)

* **Branch:** `feat/mira-voice-conversationrelay`
* **Date:** 2026-12-17
* **Scope:** Chronological record of what changed between each engineering step on PR #6591, the defect or review finding that triggered each step, files changed, and verification evidence.

---

## Step 1 — Pre-Exposure Security & Safety Repairs (`263d4cdee`)

* **Trigger:** Independent Codex source review prior to external network exposure.
* **Changes Made:**
  1. **Single-word emergencies during hold (`mira-voice/app.py`):** Moved deterministic Layer 1 safety evaluation ahead of the `WAITING_ON_TECH` short-utterance noise filter so single-word emergencies (`"Fire"`, `"Smoke"`, `"Help"`) trigger an immediate safety stop instead of being dropped as background noise.
  2. **Fail-closed authentication (`mira-voice/app.py`, `mira-voice/session_store.py`):** Removed fallback default HMAC secrets outside explicit test mode, required valid `TWILIO_AUTH_TOKEN` signature verification on `/twilio/voice`, and added `MIRA_VOICE_EXTERNAL_ONLY=true` to return `HTTP 404` on browser simulator routes.
  3. **Emergency speech preemption (`mira-voice/app.py`):** Added generation-counter invalidation and active asyncio task cancellation so an emergency utterance cancels queued ordinary speech frames before streaming the non-interruptible safety warning.
* **Verification:** Added 3 regression tests in `mira-voice/tests/test_mira_voice_v3.py`.

---

## Step 2 — Reverse-Proxy TLS Headers & Twilio Route Tooling (`d0b3524ca`)

* **Trigger:** Preparing local loopback server (`127.0.0.1:8096`) to sit behind an external HTTPS ingress without breaking Twilio webhook signature checks.
* **Changes Made:**
  1. **Forwarded scheme/host handling (`mira-voice/app.py`):** Reconstructed public HTTPS webhook URLs and `wss://` ConversationRelay stream URLs from `X-Forwarded-Proto` and `X-Forwarded-Host` (or explicit `MIRA_VOICE_PUBLIC_URL` / `MIRA_VOICE_WS_URL`).
  2. **Route switcher with rollback (`mira-voice/configure_twilio_route.py`):** Added CLI using Twilio's `IncomingPhoneNumbers` REST API to snapshot the existing `VoiceUrl` locally (`0600`), update dedicated line `***0010`, verify read-back, and restore the prior URL via `--rollback`.

---

## Step 3 — GS10 Mnemonic Codes, Two-Stage Lead, Spend Caps & Watchdog (`f753e158f`)

* **Trigger:** Preparing for unattended live telephone operation and AutomationDirect GS10 troubleshooting.
* **Changes Made:**
  1. **GS10 fault mnemonics (`mira-voice/normalizer.py`):** Added spoken/letter-by-letter normalization for DURApulse GS10 codes (`ocA`, `ocd`, `ocn`, `ocS`, `GFF`, `oL`, `Lvd`, `oH1`, `EF`) and parameter `P01.12`.
  2. **Two-stage response pipeline (`mira-voice/intelligence.py`, `mira-voice/app.py`):** Emitted deterministic verified manual fault definitions from SQLite on the first confirmed lookup of each `(model, fault_code)` while Claude Haiku 4.5 generated the practical next check, avoiding repeating the manual header on follow-up turns.
  3. **Spend & concurrency limits (`mira-voice/app.py`):** Added `MIRA_VOICE_DAILY_SPEND_CAP_USD`, `MIRA_VOICE_MAX_CONCURRENT_CALLS`, `MIRA_VOICE_MAX_CALL_SECONDS`, and optional `MIRA_VOICE_ALLOWED_CALLERS`.
  4. **Process supervisor (`mira-voice/watchdog.py`, `mira-voice/run_server.py`):** Added health-check watchdog and standalone server launcher.

---

## Step 4 — Repairs From Live Automated PSTN Calls #1–#4 (`0106f1242`)

* **Trigger:** Four real two-way Twilio PSTN loopback calls (`mira-voice/live_pstn_tester.py`) on `***0010` exposed 5 network and speech-to-text defects that offline unit tests had missed.
* **Changes Made:**
  1. **Permanent isolated ingress (`mira-voice/watchdog.py`):** Replaced anonymous Cloudflare Quick Tunnels (`trycloudflare.com`, which hit `NXDOMAIN` DNS rate-limiting after rapid restarts) with `--fixed-url` behind an isolated permanent TLS ingress on port `:10000`, supervised by macOS LaunchAgent `com.factorylm.mira-voice-watchdog`.
  2. **Non-standard port `:10000` Twilio signatures (`mira-voice/app.py`):** First live call failed with `HTTP 403` (Twilio Error `11200`) because Twilio signs custom-port webhooks with the port stripped. Updated `_candidate_twilio_urls()` to match Twilio's official `RequestValidator` (checking with-port, port-stripped, and default `:443` URLs).
  3. **Live Deepgram spaced digits (`mira-voice/normalizer.py`):** Call #1 and Call #2 showed Deepgram transcribing `"ACS 1 50"`, `"f 0 0 0 1"`, and `"f 001"` with spaces. Expanded model and code regexes to collapse spaced digits.
  4. **Zero-LLM unlisted fault abstention & polite closing (`mira-voice/intelligence.py`, `mira-voice/app.py`):** Call #3 showed Claude Haiku speculating on unlisted fault `F99999` and repeating abstention when the caller said `"Thanks."` Short-circuited unlisted codes to return immediately without calling the LLM, and added `WRAP_UP_REPORT` handling for `"Thanks"` / `"Goodbye"`.
  5. **Direct equipment switch cleanup (`mira-voice/app.py`):** Call #4 showed stale GS10 `GFF` findings remaining in the final report when switching directly to `PowerFlex 525` without saying `"wrong drive"`. Cleared prior-drive facts and citations on direct model changes.

---

## Step 5 — Independent Adversarial Audit Hardening (`7093345d7`)

* **Trigger:** Independent read-only operational readiness audit surfaced 6 security, durability, and test-suite gaps.
* **Changes Made:**
  1. **Disabled OpenAPI/Swagger externally (`mira-voice/app.py`):** Set `docs_url=None`, `redoc_url=None`, and `openapi_url=None` when `MIRA_VOICE_EXTERNAL_ONLY=true` so `/docs`, `/redoc`, and `/openapi.json` return `HTTP 404`.
  2. **Durable SQLite DB & restart-surviving spend cap (`mira-voice/app.py`, `mira-voice/session_store.py`, `mira-voice/live_pstn_tester.py`):** Moved non-test session DB from ephemeral `$TMPDIR` to `~/.config/mira-voice/mira_voice_sessions.db` and replaced in-memory daily spend tracking with `store.sum_spend_last_24h()`.
  3. **Brute-force throttling & hazard-preserving recovery (`mira-voice/app.py`):** Added per-IP rate limiting on `GET /r/{code}` (`HTTP 429` after 5 failed lookups in 15 minutes), locked spoken `RECOVER_SESSION` after 3 bad codes, and preserved active `HAZARD_TERMINAL` / `HAZARD_ISOLATION_REQUIRED` locks across recovered sessions.
  4. **Test isolation & suite alignment (`mira-voice/app.py`, `mira-voice/tests/test_mira_voice.py`, `mira-voice/tests/test_mira_voice_v3.py`):** Skipped `call_metrics.jsonl` writes when `MIRA_VOICE_TEST_MODE=true` and updated legacy tests to explicit test-mode auth flags (`25/25` passing).

---

## Step 6 — Clipped ASR Fault-Token Anti-Hallucination (`1f404a1ca`)

* **Trigger:** Live PSTN Call #5 Turn 2 — Deepgram clipped `"O C A"` into `"CA"`, leaving `fault_codes` empty; `_query_oem_and_kg` pulled a generic GS10 `DANGER` notice, and Claude Haiku invented `"CA is typically a control or communication issue on the GS10"`.
* **Changes Made:**
  1. **Guarded fault-table query (`mira-voice/intelligence.py`):** Stopped calling `lookup_oem_fault` when `fault_code` is empty so generic safety notices are never logged as fault findings.
  2. **Deterministic unrecognized-code check (`mira-voice/intelligence.py`):** Added `_detect_unparsed_fault_token()` to detect unrecognized or ASR-clipped fault tokens from the caller's turn/context, skip the LLM, state that the code was not matched in the verified manual, and ask the caller to spell out the display characters.
  3. **First-code confirmation phrasing (`mira-voice/app.py`):** Allowed bare `"Yes"` confirmation when adding the first fault code to an already-confirmed drive model.
* **Verification:** `26/26` pytest passed; verified live on PSTN Call #6 (`"CA"` → refused to guess → caller spelled `"O C A"` → resolved GS10 `ocA` p. 339).

---

## Step 7 — Repairs From First Real Human Mobile Call (`753880096`)

* **Trigger:** First unscripted human cellular call (`169 s`, `14` turns) exposed 5 real-world human conversation failures after Turn 7.
* **Changes Made:**
  1. **Eliminated `"a 120 volts"` → `A120` false alarm parse (`mira-voice/normalizer.py`):** Blocked literal English article `"a <number>"` from decoding as an `A`-prefix alarm code when followed by physical/electrical/time units or when lacking explicit fault/alarm context beforehand.
  2. **Non-destructive code-switch confirmation & escape paths (`mira-voice/app.py`):** Stopped clearing confirmed findings/citations before a code switch is confirmed; added `"no"` / `"keep going"` cancel handling, plain-English explanations on `"What was that?"`, and fallback to the prior confirmed drive/fault on timeout instead of resetting to `COLLECT_ASSET`.
  3. **Incomplete-utterance hold buffer (`mira-voice/app.py`):** Added WebSocket fragment merging (`1.5 s` initial window, bypassed immediately on safety `BLOCK`) so mid-sentence pauses (`"Yeah. I'm getting"` → `"looks like"` → `"a 120 volts at the coil"`) merge into a single turn instead of cutting the caller off.
  4. **Carrier/OS recording notice filter (`mira-voice/app.py`):** Filtered automated prompts (`"The call is being recorded."`) so phone call-recording announcements do not consume Turn 1.
  5. **Shipped PDF pack page preference & bare meter readings (`mira-voice/intelligence.py`):** Preferred page-cited shipped packs (`powerflex_525` `page 161` over page-less `neon_fc_*` rows), captured bare readings (`"reading 0"`), and added upstream-disconnect + CAT III meter/PPE reminders to the system prompt.
* **Verification:** `29/29` pytest passed (including a 14-turn replay of the mobile call); reloaded LaunchAgent.

---

## Step 8 — Audio-Audit Voice Pronunciation & Pause Timing Polish (`6822566c7`)

* **Trigger:** Direct listening audit of the `2m 43s` stereo `.m4a` call recording revealed literal number expansion (`"PowerFlex five hundred and twenty-five"`, `"all one hundred twenty"`) and a `~2.0 s` pause while reading the multimeter.
* **Changes Made:**
  1. **Spoken-only plant-floor pronunciation (`mira-voice/app.py`):** Added `format_tts_speech()` on outgoing WebSocket TTS frames (`"PowerFlex five twenty-five"`, `"A-C-S one fifty"`, `"F zero zero four"`, `"G-S ten"`, `"O-C-A"`) while keeping canonical IDs (`PowerFlex 525`, `F004`) in SQLite and written reports.
  2. **Multi-alias pack code cleanup (`mira-voice/intelligence.py`):** Collapsed multi-alias pack code strings (`"F4 F004"` → `"F004"`) when matching the active code.
  3. **Extended meter-pause window (`mira-voice/app.py`):** Increased default `MIRA_VOICE_FRAGMENT_HOLD_MS` from `1500` ms to `2200` ms to cover `2.0 s` pauses on incomplete trailing fillers.
* **Verification:** `30/30` pytest passed; reloaded LaunchAgent on `6822566c7`.
