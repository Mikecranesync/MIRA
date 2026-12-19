# MIRA Voice — Standalone Competition Edition

**MIRA Voice** is a hands-free AI maintenance service manager for industrial technicians. Technicians speak naturally over a standard phone call (Twilio ConversationRelay) while MIRA enforces deterministic electrical/mechanical safety holds, verifies equipment identity against a clean-room **20-entry public OEM fault & safety pack**, and synchronizes a mobile-first **Field Companion** web sheet over Server-Sent Events (SSE).

> **Offline Readiness (`$0.00`):** Every test, evaluation scenario, and local Companion UI walkthrough below runs **100% offline with `$0.00` API spend and zero external network calls**.

---

## 5-Minute `$0` Local Quickstart

### 1. Prerequisites
- Python **3.9+** (tested on Python 3.9–3.12)
- Optional for browser end-to-end tests: Playwright Chromium (`playwright install chromium`)

### 2. Install (Isolated Standalone Package)
From the `mira-voice-twilio/` directory:

```bash
python3 -m pip install --upgrade pip
python3 -m pip install -e ".[dev]" -e packages/mira-safety-guard/python
```

### 3. Verify the Offline Test Suite (`$0.00`, Zero Network)
Run the full unit, contract, safety, privacy, and browser handoff test suite:

```bash
python3 -m pytest -q
```

Run the deterministic lint & formatting checks:

```bash
ruff format --check . && ruff check .
```

### 4. Run the Offline Evaluation Suite (`run_offline_suite.py`)
Execute the offline 99-scenario `F6` evaluation harness and synthetic scorer controls (`$0.00`, zero external calls):

```bash
python3 tests/eval/run_offline_suite.py
```

### 5. 60-Second Interactive Judge Walkthrough (1 Command, `$0`, Zero Network)
Run the 1-command local demo script to boot the server, drive the full 5-turn ABB ACS150 conveyor call (wrong PowerFlex 525 → correction to ABB ACS150 `F0001` → phone pairing → smoke emergency hold + rejected verbal unlock → shift passdown readback), and print a live **6-digit pairing code** + clickable Companion URL:

```bash
python3 scripts/demo_local_call.py --serve
```

For non-interactive CI/scripted verification (runs the full call, prints the transcript, verified OEM citation, and pairing code, then exits cleanly):

```bash
python3 scripts/demo_local_call.py --oneshot
```

Or start the standalone FastAPI server directly (single worker required for SQLite WAL + in-process SSE):

```bash
uvicorn mira_voice.app:app --host 127.0.0.1 --port 8080 --workers 1
```

Verify liveness and 6-hash parity metadata:

```bash
curl -s http://127.0.0.1:8080/health | python3 -m json.tool
```

Open the Field Companion in your browser:
- **Owner Technician Join:** `http://127.0.0.1:8080/companion/join`
- **Shift / Management Reader Join:** `http://127.0.0.1:8080/companion/join-reader`

**Companion Walkthrough (Owner → Shift Reader → Management Report):**
1. **Pair Session:** Enter the 6-digit pairing code printed by `demo_local_call.py` at `/companion/join` (sets a signed `HttpOnly` cookie; URL tokens are always rejected with `400`).
2. **Inspect Safety Hold & Equipment:** Confirm the prominent **Safety Hold Banner** (monotonic `safety_version` / `safety_tier`), confirmed equipment identity (`ABB · ACS150 · F0001`), and **Verified OEM Manual** card with publication ID (`3AFE68576032`), revision (`Rev D`), printed page (`p. 130`), and official public PDF `#page=130` link.
3. **Edit & Confirm Passdown:** Add or revise a physical observation and click **Confirm Passdown** to lock the exact revision.
4. **Share with Next Shift & Generate Reader Code:** Click **Share with Next Shift**, then click **Generate Reader Code** to issue a one-time 6-digit code for `/companion/join-reader`. This grants **Technician Passdown** view only — zero management access.
5. **Approve Management Summary & Preview:** Click **Approve Management Summary** to pin a separate **Management Report** snapshot containing verified findings only (private technician notes stay excluded even after later edits), inspect the live **Management Summary Preview**, and click **Generate Management Reader Code** to open the pinned Management Report in an incognito browser.
6. **Independent Revocation:** Click **Revoke Shift** or **Revoke Management** to immediately close that audience's SSE stream and block further snapshot reads without affecting the other audience.

---

## Architecture

```text
  Phone Call (Hands-Free Technician)
       │
       ▼  POST /twilio/voice (signed) + WSS /ws/voice
  ┌─────────────────────────────────────────────────────────────────────┐
  │                 Twilio ConversationRelay Gateway                    │
  │        (Single-sender gate P5→P1 · playback token accounting)       │
  └──────────────────────────────┬──────────────────────────────────────┘
                                 │
                                 ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │               FastAPI App & IncidentController                      │
  ├───────────────────────┬─────────────────────┬───────────────────────┤
  │  Safety Enforcer      │  Direct OpenAI LLM  │  20-Entry OEM Pack    │
  │  (mira-safety-guard)  │  gpt-5.4-mini       │  oem_summaries_public │
  │  Deterministic holds  │  store: false       │  D7 original summary  │
  │  Zero verbal unlock   │  fallback: none     │  + official #page=N   │
  └───────────┬───────────┴──────────┬──────────┴───────────┬───────────┘
              │                      │                      │
              └──────────────────────┼──────────────────────┘
                                     ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │                    SQLite WAL Ledger (state.db)                     │
  │   Incidents · 3-Scope Observations · ACL Cookies · Pinned Snapshots │
  └──────────────────────────────┬──────────────────────────────────────┘
                                 │  SSE (/api/field/sheets/{id}/stream)
                                 │  + 15 s performance.now() watchdog
                                 ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │            Synchronized Mobile Field Companion UI                   │
  │   Owner Controls · Technician Passdown (§8.1.1) · Mgmt (§8.1.2)     │
  └─────────────────────────────────────────────────────────────────────┘
```

```mermaid
flowchart LR
    Phone["Technician Phone Call"] --> Relay["Twilio ConversationRelay<br/>/twilio/voice & /ws/voice"]
    Relay --> Ctrl["FastAPI / IncidentController"]
    Ctrl --> Safety["Safety Enforcer<br/>(mira-safety-guard)"]
    Ctrl --> LLM["Direct OpenAI<br/>gpt-5.4-mini (store: false)"]
    Ctrl --> OEM["20-Entry Public OEM Pack<br/>(D7 Summaries + #page=N)"]
    Ctrl --> DB["SQLite WAL<br/>(state.db)"]
    DB --> SSE["SSE Broker & Field API<br/>(/api/field/sheets/*)"]
    SSE --> UI["Mobile Field Companion<br/>(Private/Shift vs Mgmt Views)"]
```

---

## Privacy & Safety Guarantees

- **Zero Verbal Safety Unlock:** Once a hazard or isolation hold is active (`enforce_incident_hold`), spoken phrases cannot clear or downgrade the hold. The Companion UI enforces a monotonic `safety_version` / `safety_tier` merge guard.
- **No Equipment Restart Authority:** MIRA **never** grants permission to re-energize or restart industrial machinery. Every voice turn and UI banner defers to site Lockout/Tagout (LOTO) and physical verification.
- **Private Technician Conversations by Default:** Technician voice turns and draft observations stay private to the sheet owner. Nothing is visible to shift peers or management until the owner explicitly confirms content (`E12`) and approves the target audience.
- **Orthogonal Shift vs. Management Release (`E13a` / `E13b`):**
  - **Shift Passdown (`§8.1.1`)** shares operational handoff context with incoming shift technicians via one-time shift-reader codes.
  - **Management Report (`§8.1.2`)** requires a separate approval action, pins verified findings to the approved revision, excludes private notes, and can be revoked independently of shift access.
- **Cookie-Bound Session Security:** Pairing uses challenge-bound single-use codes (`3` failures / `15 min` → `429`), signed `HttpOnly` cookies, and strictly rejects URL query tokens (`?t=` → `400`).
- **Stale-Screen Protection:** The Companion runs a `15 s` `performance.now()` SSE watchdog and `< 15 s` tab-return `[inert]` resync so technicians never act on stale safety state.
- **Direct OpenAI Policy:** Live inference uses direct OpenAI (`gpt-5.4-mini`, `store: false`, `fallback: none`) with fail-closed safety verdicts and offline test doubles (`OfflineOpenAIDouble`) for `$0.00` local verification.

---

## Honest Live-Readiness & IP Boundary Notes

- **Offline `G1` vs. Live Hosting:** This standalone package is verified offline at `$0.00` spend. Dedicated always-on cloud hosting (`BD-9`) and unattended live judging (`G6`) are **plan-only** until explicit owner authorization and upstream Twilio DID-pause cutoff verification are completed.
- **Strict Standalone IP Isolation (`BD-1`):** `mira-voice-twilio/` carries zero runtime imports from any parent repository, zero proprietary OEM or Knowledge Graph databases, and zero verbatim copyrighted manual excerpts (`D7` original summaries + official public manufacturer `#page=N` links only).
- **Documentation & Governance References:**
  - [`PRE_EXISTING_COMPONENTS.md`](PRE_EXISTING_COMPONENTS.md) — Provenance inventory, vendored MIT `mira-safety-guard`, and excluded proprietary boundaries.
  - [`RIGHTS_AND_ATTRIBUTION.md`](RIGHTS_AND_ATTRIBUTION.md) — 5-dimension Rights & Permissions Ledger (`D5`, `D7`, `TJ-6`, `TJ-9`) and full 20-entry fixture attribution table.
  - [`docs/DEPLOYMENT_AND_ROLLBACK.md`](docs/DEPLOYMENT_AND_ROLLBACK.md) — Dedicated single-instance hosting plan (`--workers 1`), `/health` 6-hash parity contract, and `<= 5 min` rollback runbook.
  - [`docs/RUNBOOK_G6.md`](docs/RUNBOOK_G6.md) — `$20.00` ring-fenced judging reserve, sub-cap accounting, and mandatory upstream Twilio DID-pause blocker.
