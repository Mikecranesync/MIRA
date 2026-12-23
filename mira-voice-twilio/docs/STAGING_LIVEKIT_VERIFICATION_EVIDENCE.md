# MIRA LiveKit + Gemini 4 Live — Offline Staging & 2-Process Stop Verification Evidence

All tests below were executed at **\$0.00** offline with outbound non-loopback network traffic blocked. Zero production or Twilio competition-stack files (`voice.factorylm.com`, `/twilio/voice`, `/ws/voice`, `ws_gateway.py`, `FieldAppState`, `capacitor.config.ts`, `com.factorylm.mira`) were modified.

## 1. Real 2-Process OVH Staging Reproduction (Supervisor Stop -> Silence -> Reconnect -> Clear -> Ack)

Topology reproduced locally on `127.0.0.1` sharing a single on-disk SQLite WAL database (`state.db`):
- **Process 1 (API):** `uvicorn` serving `mira_voice.app:app` (`/api/voice/*`, `/integrated/field` WSS, `/internal/field/broadcast`).
- **Process 2 (LiveKit Worker):** Separate OS Python process (`build_worker_components` + `LiveKitControlServer`) streaming real 440 Hz PCM `livekit.rtc.AudioFrame` frames every 20 ms to a local timestamped sink with outbound non-loopback sockets blocked.

### RED Proof (Before Cross-Process Control Plane Fix)
- Triggering supervisor Stop (`POST /api/voice/jobs/{origin_job}/escalate-hold`, `x-mira-roles: supervisor`) on Process 1 **failed** to reach Process 2 (`LiveKitSessionBroker` was in-process memory only):
  - `AssertionError: Process 2 (PID=81383) was NOT silenced after supervisor Stop!` (`frames_captured=35`, `silenced_at_ms=None`, `interrupt_count=0`, `audio_output_enabled=True`).
  - Watchdog fallback failed (`frames_captured=34`, `silenced_at_ms=None`).
  - `/internal/livekit/health` refused connection (`httpx.ConnectError`).

### GREEN Proof (After Cross-Process Control Server + Durable SQLite WAL `integrated_field_acks` + Watchdog)
Command: `PYTHONPATH=. .venv/bin/pytest -vv -s tests/test_integrated_livekit_ovh_two_process_stop.py` (**3/3 passed**, `outbound_blocked == []`):

1. **Primary Fast Push + Durable WAL (`API PID=84188` -> `Worker PID=84220`):**
   - Supervisor Stop (`POST /api/voice/jobs/{origin_job}/escalate-hold` latching `external_scope_hold` on technician's active job) silenced playing 440 Hz PCM audio in **`65.97 ms`** (last audio frame delta; **`71.15 ms`** worker silence ack).
   - **Stayed silent (`0` audio frames)** during hold, through simulated LiveKit `on_reconnected()` AND `/integrated/field` WSS disconnect + fresh-ticket reconnect, and rejected `sheet_ack` while held (`EFFECTIVE_HOLD_ACTIVE`).
   - Reassigned technician's job to clean asset (`asset-clean-202`) and executed supervisor `POST /api/voice/jobs/{target_job}/external-latch/clear` **without** `sheet_ack`: playback **stayed silent (`0` frames)**.
   - Technician sent explicit fresh `sheet_ack` matching cleared watermarks: playback resumed cleanly.
   - Worker-to-API `POST /internal/field/broadcast` delivered live snapshot to connected `/integrated/field` WebSocket.
2. **Push-Dropped Fallback (Dead Control Port -> SQLite WAL Watchdog):**
   - With `MIRA_LIVEKIT_CONTROL_URL` pointing to an unreachable port, Process 2's SQLite WAL watchdog silenced playing 440 Hz PCM audio in **`24.09 ms`** (**`41.00 ms`** silence ack) and stayed silent through reconnect.
3. **Internal Control Auth & Monotonic `job_hold`:**
   - `GET /internal/livekit/health` returned `200 {"status": "ok", "active_sessions": 1}`.
   - Missing/wrong `x-mira-control-secret` on `/internal/livekit/suppress`, `/internal/livekit/sheet-ack-granted`, and `/internal/field/broadcast` returned `401`/`403`.
   - Direct `job_hold` stayed monotonically `HAZARD_TERMINAL` even after reassignment and supervisor `external-latch/clear`.

## 2. Offline Staging Prep Verification (`#6616` + `#6617`)

- **OVH Staging Compose & Worker Dockerfile:**
  - `deploy/docker-compose.staging-livekit.yml`: `docker compose -f deploy/docker-compose.staging-livekit.yml config --quiet` **PASS** (`stg-mira-voice` on `127.0.0.1:8091`, `stg-mira-voice-livekit-worker` internal bridge only with zero host ports, shared POSIX `/data` WAL volume, `MIRA_GLOBAL_CAP_UUSD=5000000`, `MIRA_OFFLINE_ONLY=1` default).
  - `scripts/verify_staging_livekit_preflight.py --env-file deploy/.env.staging-livekit.example`: **PASS (18 passed, 0 failed)**; `tests/test_staging_livekit_preflight.py`: **4/4 passed**.
- **Backend Regression & Real SDK:**
  - Installed `livekit-agents==1.9.6`, `livekit-plugins-google==1.9.6`, `livekit==1.2.1`, `google-genai==3.12.0`, `pillow==13.0.0`.
  - Full non-macOS backend suites (19 suites incl. real-SDK, 2-process Stop, preflight, Twilio protocol, integrated service manager): **168/168 passed**; `ruff check src tests`: **All checks passed**.
- **Mobile (`#6617`) & Offline `stagingDebug` APK:**
  - `npx vitest run src/service-manager src/plugins`: **10/10 files, 76/76 passed** (including supervisor Stop -> reconnect -> clear-without-ack -> explicit `sheet_ack` resume test).
  - `npm run build` (`tsc --noEmit && vite build`): **PASS**.
  - `npx cap sync android` + `./android/gradlew -p android :app:assembleStagingDebug :app:testStagingDebugUnitTest :app:testProductionReleaseUnitTest`: **BUILD SUCCESSFUL** (**18/18** `stagingDebug` + **18/18** `productionRelease` JUnit tests passed).
  - Assembled `app-staging-debug.apk`: `54,370,132` bytes (`sha256: 225776db2677249b74dc9b6ec57b9125f33e86187e817f4a21bb245bad383a15`), verified `APPLICATION_ID=com.factorylm.mira.staging`, `API_BASE=https://app-staging.factorylm.com`, `DEEP_LINK_SCHEME=factorylmstaging`, permissions `CAMERA`, `RECORD_AUDIO`, `FOREGROUND_SERVICE_MICROPHONE`, `BLUETOOTH_CONNECT`, zero `com.factorylm.mira` override.
