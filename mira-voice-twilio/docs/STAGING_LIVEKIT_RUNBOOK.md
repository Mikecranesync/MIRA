# MIRA Voice Staging Runbook — Option 1 OVH LiveKit + Gemini Live

> **COST & APPROVAL GATE:** Default compose posture is `MIRA_OFFLINE_ONLY=1` (`$0.00`).
> Do **not** flip `MIRA_OFFLINE_ONLY=0` or run paid Gemini Live / LiveKit Cloud sessions
> without explicit owner sign-off and Paid Tier verification below.

---

## 1. Option 1 Isolated OVH Staging Topology

| Component | Container Name | Network Binding | Shared State | Purpose |
|---|---|---|---|---|
| Staging API | `stg-mira-voice` | `127.0.0.1:8091 -> 8080` (loopback only) | `stg_mira_voice_data:/data` | FastAPI integrated service manager, `/integrated/field` WS, LiveKit grant issuance, control client |
| LiveKit Worker | `stg-mira-voice-livekit-worker` | Internal Docker bridge `stg_mira_internal` ONLY (`:8092` **never** published to host) | `stg_mira_voice_data:/data` | Outbound LiveKit Agents + Gemini Live session worker & internal `/internal/livekit/*` control/health server |
| Reverse Proxy | Existing OVH TLS proxy | `https://app-staging.factorylm.com -> http://127.0.0.1:8091` | N/A | Public TLS/WSS termination for staging APK only |

**Hard Isolation Guarantees:**
- Zero collision with production port `:8090`.
- Zero references to production hostnames (`app.factorylm.com`, `voice.factorylm.com`).
- Zero new OVH inbound firewall ports (LiveKit Cloud WebRTC/WSS and Gemini Live are outbound TLS).
- Both containers run as non-root `mira` (`uid/gid 1001`) sharing the local POSIX volume `/data` for SQLite WAL (`state.db`).

---

## 2. Paid Tier Zero-Training & Doppler Prerequisites

Inject all secrets via Doppler (`factorylm` project, `stg` config). Never store real keys on disk or in git.

Verify **all 5 items** before setting `MIRA_OFFLINE_ONLY=0`:
1. **Clean GCP Project:** Gemini API key belongs to a **clean, paid, non-banned GCP project** (NEVER banned project `246891599587`).
2. **Developer Logs OFF:** Google AI Studio developer logging ("Save prompts and outputs") is turned **OFF**.
3. **Honest Privacy Mode:** `MIRA_PRIVACY_MODE=paid_zero_training` (do not set `strict_zdr`; it intentionally fails closed).
4. **Paid Tier Confirmed:** `MIRA_GEMINI_PAID_TIER_CONFIRMED=1` (Free Tier is strictly banned and fails closed with `FREE_TIER_PROHIBITED`).
5. **Hard `<$5` Bench Cap:** `MIRA_GLOBAL_CAP_UUSD=5000000`, `MIRA_TENANT_DAILY_CAP_UUSD=5000000`, `MIRA_USER_DAILY_CAP_UUSD=3000000`, `MIRA_MAX_DURATION_SECONDS=660`, `MIRA_LIVEKIT_SPEAKING_FPS=1.0`, `MIRA_LIVEKIT_SILENT_FPS=0.0`.

Required Doppler keys in `factorylm/stg`:
- `LIVEKIT_URL` (`wss://...`), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
- `GEMINI_API_KEY`
- `MIRA_LIVEKIT_CONTROL_SECRET` (32+ random bytes shared between API and worker)
- `MIRA_VOICE_HMAC_SECRET`, `MIRA_VOICE_INTERNAL_SECRET`
- `OPENAI_API_KEY` (kept available for non-LiveKit routes / instant Twilio rollback)

---

## 3. OVH Staging Cutover Procedure

### Step 1 — Run Offline `$0.00` Preflight Validator
```bash
doppler run -p factorylm -c stg -- \
  python3 scripts/verify_staging_livekit_preflight.py \
  --compose-file deploy/docker-compose.staging-livekit.yml
```
Confirm exit code `0` and `0` failures. The validator verifies key presence, Paid Tier guardrails, `<=$5` cap, `wss://` LiveKit URL, and compose isolation **without ever printing secret values**.

### Step 2 — Validate Compose & Build Images
```bash
docker compose -f deploy/docker-compose.staging-livekit.yml config --quiet
docker compose -f deploy/docker-compose.staging-livekit.yml build
```

### Step 3 — Stage Boot in Safe Offline Mode First (`MIRA_OFFLINE_ONLY=1`)
```bash
doppler run -p factorylm -c stg -- \
  env MIRA_OFFLINE_ONLY=1 \
  docker compose -f deploy/docker-compose.staging-livekit.yml up -d
```
Verify loopback API health and container-internal worker health:
```bash
curl -fsS http://127.0.0.1:8091/health
docker exec stg-mira-voice-livekit-worker \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8092/internal/livekit/health', timeout=4).read().decode())"
```
Confirm host port `8092` is **not** listening on the host (`ss -tlnp | grep 8092` returns empty) and `127.0.0.1:8091` is bound to loopback only.

### Step 4 — Enable Live Staging Bench (ONLY After Explicit Owner Sign-Off)
Set `MIRA_OFFLINE_ONLY=0` and `MIRA_GEMINI_PAID_TIER_CONFIRMED=1` in Doppler `factorylm/stg`, re-run preflight, and recreate containers:
```bash
doppler run -p factorylm -c stg -- \
  python3 scripts/verify_staging_livekit_preflight.py \
  --api-url http://127.0.0.1:8091
doppler run -p factorylm -c stg -- \
  docker compose -f deploy/docker-compose.staging-livekit.yml up -d --force-recreate
```

---

## 4. `<$5` Pixel 9a Bench Verification Checklist

1. **Install Staging APK:** Sideload `app-staging-debug.apk` (`applicationId: com.factorylm.mira.staging`, `API_BASE_URL: https://app-staging.factorylm.com`) — confirm production app (`com.factorylm.mira`) is untouched.
2. **Pre-Call Permissions & Budget:** Confirm `RECORD_AUDIO`, `CAMERA`, `FOREGROUND_SERVICE_MICROPHONE`, `BLUETOOTH_CONNECT`, and `MIRA_GLOBAL_CAP_UUSD <= 5000000`.
3. **Zero Pre-Gate Audio Blip:** Place 1 short LiveKit voice call; confirm audio remains silent until `/integrated/field` `sheet_ack_granted` opens the gate.
4. **Audio Routing & FGS:** Toggle Speaker / Earpiece / Bluetooth headset; confirm Android foreground call notification stays active.
5. **Supervisor STOP -> Reconnect -> Clear -> Resume:**
   - Trigger supervisor external hold (`HAZARD_TERMINAL`); verify immediate audio cut (`<audio>` muted) and safety hold screen.
   - Toggle airplane mode / Wi-Fi blip to force LiveKit reconnect; verify audio stays muted through reconnect.
   - Clear external latch on supervisor side; confirm audio stays muted until fresh `sheet_ack_granted` arrives, then resumes cleanly.
6. **Selective Vision & Camera Hygiene:**
   - With Live Camera OFF, tap **Tap-to-Inspect**; verify 1 nonblank EXIF-free JPEG is analyzed without starting continuous video.
   - Toggle **Live Camera ON** (1 FPS speaking / 0 FPS silent), then toggle OFF, navigate screens, and background the app; verify rear camera indicator turns off immediately each time.
7. **Settlement & Spend Audit:** End call; confirm actual settled micro-USD in `/data/state.db` (`integrated_budget_ledger`) is well below `$5.00` (~`$0.025–$0.035/min` on `gemini-4-live`).

---

## 5. 1-Variable Instant Rollback to Twilio (`<= 2 min` RTO)

If LiveKit or Gemini Live misbehaves during staging bench testing, roll back to Twilio with a **single environment variable** while preserving `/data/state.db`:

1. **Snapshot SQLite WAL (recommended):**
   ```bash
   STAMP=$(date -u +%Y%m%dT%H%M%SZ)
   docker exec stg-mira-voice sqlite3 /data/state.db ".backup '/data/snapshots/state-pre-twilio-rollback-${STAMP}.db'"
   ```
2. **Flip 1 Variable in Doppler `factorylm/stg`:**
   Set `MIRA_VOICE_TRANSPORT=twilio` (or override inline during emergency):
   ```bash
   doppler secrets set MIRA_VOICE_TRANSPORT=twilio -p factorylm -c stg
   ```
3. **Stop LiveKit Worker & Recreate Staging API:**
   ```bash
   docker compose -f deploy/docker-compose.staging-livekit.yml stop stg-mira-voice-livekit-worker
   doppler run -p factorylm -c stg -- \
     docker compose -f deploy/docker-compose.staging-livekit.yml up -d --no-deps --force-recreate stg-mira-voice
   ```
4. **Verify Rollback (`$0.00`):**
   ```bash
   curl -fsS http://127.0.0.1:8091/health
   ```
   Confirm `GET /health` returns HTTP `200`, `stg-mira-voice` serves Twilio grants again, and all `/data/state.db` safety holds remain intact.
