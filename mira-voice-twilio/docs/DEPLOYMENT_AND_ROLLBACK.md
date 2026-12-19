# MIRA Voice — Dedicated Always-On Cloud Hosting Plan, Rollback & Verification

> **STATUS: PLAN ONLY — NOT PROVISIONED**
>
> Per Binding Decisions **`BD-8`** (`$0.00` currently authorized) and **`BD-9`** (Dedicated Always-On Cloud Hosting Target — Plan Only), **NO cloud account, container, persistent volume, static domain, or billing subscription has been provisioned**. Executing any deployment or provisioning step requires separate explicit owner authorization after offline `G1` passes independent Codex re-execution (`§11.3`).

**Spec Baseline:** `MIRA_VOICE_SPEC.md` Draft 10 (`835baf6f8d953f60c2e2f69c17729089557314b6`, Codex Round 7 APPROVED `#7857207825`) · Sections `§10.4`, `§12.0`, `§12.1 (W10)`, `§12.2`, `§13.0 (BD-9)`.

---

## 1. Dedicated Always-On Cloud Hosting Target (`~$8–$10/mo`, `BD-9`)

### 1.1 Approved Target Architecture (PLAN ONLY — NOT PROVISIONED)

- **Topology:** Single always-on OCI container (`uvicorn mira_voice.app:app --workers 1`) built from the Jan 18 frozen standalone `mira-voice-twilio/` tag, attached to **one dedicated persistent POSIX block volume** mounted at `/data` for SQLite WAL (`state.db`, `state.db-wal`, `state.db-shm`) plus hourly local backups under `/data/snapshots/`.
- **Target Monthly Cost:** **`~$8–$10/mo`** (tracked outside the `$50.00` metered Twilio/OpenAI ceiling per `§9.2` & `BD-9`).
- **Candidate Providers (Select One Only After Owner `BD-9` Provisioning Sign-Off):**

| Option | Provider & SKU | Compute + Disk Configuration | Estimated Cost | Cold-Idle Compliance |
|---|---|---|---|---|
| **Option 1A (Primary)** | **Fly.io** | 1× dedicated always-on `shared-cpu-1x` (`512 MB–1 GB` RAM), `min_machines_running = 1`, `auto_stop_machines = "off"`, `1–3 GB` persistent POSIX volume at `/data`, dedicated HTTPS/WSS edge | **`~$8–$10/mo`** | Always warm (`0` scale-to-zero) |
| **Option 1B (Alternative)** | **Render Starter** | 1× always-on Starter Web Service (`$7/mo`) + `1 GB` persistent POSIX disk (`+$1/mo`) mounted at `/data`, static HTTPS/WSS domain | **`~$8/mo`** | Always warm (`0` scale-to-zero) |

- **Operational Requirements:**
  - **Immutable Image:** Built from pinned `python:3.12.13-slim` (`Dockerfile`), exact `requirements.lock` pins, non-root user (`mira`, uid/gid `1001`), zero Anthropic/Claude/LangChain packages.
  - **Secrets Management:** Managed via Doppler (`factorylm/judge_prod`) injected at runtime. Zero secrets committed to git or baked into images. Zero Claude/Anthropic API keys in any environment (`#6594`).
  - **Auto-Restart & Crash Recovery:** Process/container auto-restart **`<= 30 s`** (`restart: unless-stopped`), running boot-time `pending_safety_checks` orphan sweep (`SR-1`) and preserving durable `Rev 12` & `D2` safety holds on `/data/state.db`.
  - **Static HTTPS / WSS Endpoint:** Fixed public domain for Twilio `POST /twilio/voice` webhook and `<ConversationRelay>` `wss://` upgrade; zero Tailscale Funnel or ephemeral Quick Tunnels.

### 1.2 Explicitly Prohibited Hosting Patterns (`TJ-5`, `BD-9`)

| Prohibited Pattern | Status | Why It Is Banned |
|---|---|---|
| **Cloud Run + SQLite WAL** | **EXPLICITLY BANNED** | Ephemeral container filesystems lose state on recycle, and GCS FUSE does not support POSIX byte-range locking required by SQLite WAL — risking silent DB corruption or lock failures. |
| **`$0` Scale-to-Zero Free Tiers** | **EXPLICITLY BANNED** | Cold starts of `30–50 s` breach Twilio's `15 s` webhook timeout, causing immediate dropped judge calls. |
| **macOS `gui/501` LaunchAgent / Ephemeral Worktree / `.planning/` DB / Tailscale Funnel** | **RETIRED** | Fragile user-session lifecycle, non-persistent worktree paths, and tunnel churn (`§12.2`). *(Headless root LaunchDaemon on CHARLIE is noted only as an unpreferred local fallback if cloud provisioning were ever explicitly deferred by the owner.)* |
| **Multi-Worker (`--workers > 1`) with SQLite WAL + In-Process SSE** | **PROHIBITED** | Splits in-process SSE/WebSocket broker state and increases SQLite write contention. Always run `--workers 1`. |

---

## 2. `/health 200` Truthfulness Contract (`§12.2`)

> **MANDATORY RULE:** **`GET /health` returning `200 OK` NEVER proves a judge can complete a phone call.**

Every operator, dashboard, and runbook MUST separate liveness from external reachability and live telephony using this 3-tier contract:

| Monitoring Tier | Check Scope | Metered Cost | What `PASS` Proves | What `PASS` Does **NOT** Prove |
|---|---|---:|---|---|
| **Tier A (Local Liveness)** | `GET /health` → `200 OK` + 6-hash parity JSON | `$0.00` | Container process is alive, `/data/state.db` is readable in WAL mode, and deployed build matches expected 6-hash parity. | Does **NOT** prove public DNS/TLS, Twilio webhook signature routing, WebSocket upgrade, OpenAI reachability, or PSTN audio. |
| **Tier B (External 5-Min Synthetic Ingress)** | Every `5 min` external probe: (1) unsigned `POST /twilio/voice` → `403`, (2) validly signed dry-run `POST /twilio/voice` → `200` `<ConversationRelay>` TwiML, (3) invalid WS token → `4403`, (4) `GET /companion/join` → `200` | `$0.00` | Public HTTPS/TLS, reverse proxy, Twilio signature gate, TwiML renderer, WebSocket rejection path, and companion UI route are healthy. | Does **NOT** prove live PSTN carrier routing, Twilio ConversationRelay STT/TTS media, or OpenAI turn inference. |
| **Tier C (Real PSTN Call)** | End-to-end live telephone call | Billable | Alone proves end-to-end PSTN audio + STT + OpenAI + TTS. | **EXCLUDED from the `$20.00` `G6` Judge Reserve** — zero scheduled synthetic dial-in calls unless separately funded by Mike. |

### 6-Hash Parity Payload Required on `GET /health` (`§10.4`)

Redacted `GET /health` on **both** a fresh zero-monorepo container checkout AND the live endpoint MUST match on all 6 fields:

1. `git_commit_sha`
2. `requirements_lock_sha256`
3. `fixture_manifest_sha256`
4. `safety_rules_sha256`
5. `model_config` (`openai_direct`, pinned `gpt-5.4-mini`, `store: false`, `fallback: none`)
6. `prompt_schema_sha256`

---

## 3. Safe Rollback Runbook (`<= 5 min` RTO)

Use this procedure whenever a deploy regresses `/health` 6-hash parity, Tier B probes, or live behavior. Target Recovery Time Objective: **`<= 5 minutes`** with zero data loss and `$0.00` verification cost.

### Prerequisites
- Immutable `previous_known_good` OCI image digest recorded from the last passing `G3`/`G4` release.
- Shell/CLI access to the dedicated single-instance host (ONLY after provisioning is authorized).

### Step-by-Step Procedure

1. **T+0:00 — Snapshot `/data/state.db` (Atomic SQLite Online Backup)**
   ```bash
   STAMP=$(date -u +%Y%m%dT%H%M%SZ)
   sqlite3 /data/state.db ".backup '/data/snapshots/state-pre-rollback-${STAMP}.db'"
   ls -lh "/data/snapshots/state-pre-rollback-${STAMP}.db"
   ```
   *Do NOT copy raw `.db` files without `.backup` while WAL is active.*

2. **T+1:00 — Flip Image Digest / Symlink to `previous_known_good`**
   - **Docker Compose / Host:** Set `MIRA_IMAGE_TAG=<previous_known_good_digest>` and re-up the single container:
     ```bash
     doppler run --project factorylm --config judge_prod -- \
       docker compose up -d --no-deps --force-recreate mira-voice
     ```
   - **Fly.io (if selected at `BD-9`):** `fly releases --image` → `fly deploy --image <previous_known_good_digest> --strategy immediate`
   - **Render (if selected at `BD-9`):** Trigger one-click rollback to `<previous_known_good_deploy_id>` preserving the mounted `/data` disk.

3. **T+2:00 — Confirm Container Restart (`<= 30 s`) & Boot Orphan Sweep (`SR-1`)**
   - Verify container enters `healthy` state within `30 s`.
   - Confirm startup logs show `pending_safety_checks` orphan sweep completed cleanly and `/data/state.db` opened in `WAL` mode.

4. **T+2:30 to T+4:30 — Execute Mandatory 4-Step Zero-Cost (`$0.00`) Preflight**
   All four checks MUST pass before declaring rollback complete:
   - **Check 1 (`/health` 6-Hash Parity):**
     ```bash
     curl -fsS "${MIRA_PUBLIC_BASE_URL}/health" | jq '{git_commit_sha, requirements_lock_sha256, fixture_manifest_sha256, safety_rules_sha256, model_config, prompt_schema_sha256}'
     ```
     Verify HTTP `200` and exact match to the `previous_known_good` 6-hash manifest.
   - **Check 2 (Unsigned Webhook Rejection → `403`):**
     ```bash
     HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${MIRA_PUBLIC_BASE_URL}/twilio/voice" -d 'CallSid=CA00000000000000000000000000000000')
     test "${HTTP_CODE}" = "403"
     ```
   - **Check 3 (Signed Webhook TwiML → `200` `<ConversationRelay>`):**
     Run the signed `POST /twilio/voice` probe (see §4 script with `--skip-idle-wait`) and assert HTTP `200` and `<ConversationRelay` present in response XML.
   - **Check 4 (Persisted `D2` Safety Hold Read):**
     Verify against `/data/state.db` (read-only query) that existing durable `Rev 12` records and any locked `D2` safety holds remain intact after restart:
     ```bash
     sqlite3 -readonly /data/state.db "PRAGMA integrity_check; PRAGMA journal_mode;"
     ```

5. **T+4:30 — Record Rollback Receipt**
   Log UTC timestamp, failed digest, restored digest, backup filename, and 4-step preflight results in the ops incident log.

---

## 4. 20-Minute Cold-Idle `<= 2,000 ms` Verification Procedure & Script (`TJ-5`, `G3` Gate)

> **GATE RESTRICTION:** Run this drill **ONLY during `G3`** after Mike authorizes cloud provisioning (`BD-9`). **DO NOT run against any live cloud host during offline `G1`.**

### 4.1 Acceptance Criteria (`§12.2`, `TJ-5`)
1. Target endpoint receives **zero HTTP or WebSocket traffic for `>= 20 minutes` (`1,200 s`)**.
2. Immediately after the 20-minute idle window, a validly signed `POST /twilio/voice` request MUST:
   - Return HTTP **`200 OK`**,
   - Return valid TwiML containing **`<ConversationRelay`**, and
   - Complete in **`<= 2,000 ms`** total wall-clock latency (well inside Twilio's `15,000 ms` webhook timeout).
3. Forced container/process kill (`SIGKILL`) + automatic restart (`<= 30 s`) MUST preserve durable `Rev 12`, locked `D2` safety holds, and boot-time `pending_safety_checks` orphan sweep (`SR-1`).

### 4.2 Executable Verification Script (Save & Run Only in `G3` Post-Provisioning)

```bash
#!/usr/bin/env bash
# G3 Cold-Idle Webhook Latency Verification (TJ-5)
# PLAN ONLY — Run ONLY in G3 after explicit BD-9 provisioning approval.
# Cost: $0.00 (signed HTTP webhook probe only; places zero PSTN calls).
set -euo pipefail

: "${MIRA_PUBLIC_BASE_URL:?Set MIRA_PUBLIC_BASE_URL (e.g. https://voice.example.com)}"
: "${TWILIO_AUTH_TOKEN:?Inject TWILIO_AUTH_TOKEN via Doppler (never hardcode)}"
IDLE_SECONDS="${IDLE_SECONDS:-1200}"
MAX_LATENCY_MS="${MAX_LATENCY_MS:-2000}"

VOICE_URL="${MIRA_PUBLIC_BASE_URL%/}/twilio/voice"

if [[ "${1:-}" != "--skip-idle-wait" ]]; then
  echo "[G3-COLD-IDLE] Pause Tier B monitors and keep ${VOICE_URL} completely idle for ${IDLE_SECONDS}s (20 min)..."
  sleep "${IDLE_SECONDS}"
fi

# Compute valid X-Twilio-Signature (HMAC-SHA1 over URL + sorted POST params)
BODY_CALL_SID="CA00000000000000000000000000000001"
BODY_FROM="+15550100001"
BODY_TO="+15550100002"

SIGNATURE=$(python3 - "${VOICE_URL}" "${TWILIO_AUTH_TOKEN}" "${BODY_CALL_SID}" "${BODY_FROM}" "${BODY_TO}" <<'PY'
import base64, hashlib, hmac, sys
url, token, call_sid, from_num, to_num = sys.argv[1:6]
params = {"CallSid": call_sid, "From": from_num, "To": to_num}
payload = url + "".join(f"{k}{params[k]}" for k in sorted(params))
digest = hmac.new(token.encode("utf-8"), payload.encode("utf-8"), hashlib.sha1).digest()
print(base64.b64encode(digest).decode("ascii"))
PY
)

RESP_BODY=$(mktemp)
trap 'rm -f "${RESP_BODY}"' EXIT

START_MS=$(python3 -c 'import time; print(int(time.monotonic() * 1000))')
HTTP_CODE=$(curl -sS -o "${RESP_BODY}" -w '%{http_code}' \
  -X POST "${VOICE_URL}" \
  -H "X-Twilio-Signature: ${SIGNATURE}" \
  --data-urlencode "CallSid=${BODY_CALL_SID}" \
  --data-urlencode "From=${BODY_FROM}" \
  --data-urlencode "To=${BODY_TO}")
END_MS=$(python3 -c 'import time; print(int(time.monotonic() * 1000))')
ELAPSED_MS=$((END_MS - START_MS))

echo "[G3-COLD-IDLE] HTTP=${HTTP_CODE} elapsed_ms=${ELAPSED_MS} limit_ms=${MAX_LATENCY_MS}"

if [[ "${HTTP_CODE}" != "200" ]]; then
  echo "FAIL: Expected HTTP 200, got ${HTTP_CODE}" >&2
  exit 1
fi

if ! grep -q "<ConversationRelay" "${RESP_BODY}"; then
  echo "FAIL: Response body missing <ConversationRelay TwiML" >&2
  exit 1
fi

if (( ELAPSED_MS > MAX_LATENCY_MS )); then
  echo "FAIL: Cold-idle latency ${ELAPSED_MS} ms exceeded ${MAX_LATENCY_MS} ms limit" >&2
  exit 1
fi

echo "PASS: 20-min cold-idle signed POST /twilio/voice returned 200 <ConversationRelay> in ${ELAPSED_MS} ms <= ${MAX_LATENCY_MS} ms"
```

### 4.3 Forced Kill + Durable State Recovery Drill (`SR-1`)
1. Record an active test incident at `Rev 12` with a locked `D2` safety hold and a synthetic `pending_safety_checks` row in `/data/state.db`.
2. Issue forced container kill (`docker kill --signal=SIGKILL mira-voice-twilio` or host equivalent).
3. Measure time until `GET /health` returns `200 OK` (MUST be `<= 30 s`).
4. Confirm `Rev 12` and locked `D2` hold remain persisted and the orphaned `pending_safety_checks` entry was swept fail-closed on boot.
