---
name: diagnostic-workflow
description: >-
  MIRA Guided Socratic Dialogue FSM — states, workers, confidence scoring, safety override, and how to extend the diagnostic pipeline. Use when changing the diagnostic FSM, workers, confidence scoring or safety override in mira-bots/shared/engine.py, mira-bots/shared/workers/, guardrails.py, or the diagnose prompt (mira-bots/prompts/diagnose/active.yaml).
---

# MIRA Diagnostic Workflow

## Source Files

- `mira-bots/shared/engine.py` — Supervisor class, FSM, worker dispatch, state persistence
- `mira-bots/shared/guardrails.py` — Intent classification, safety keywords, output validation
- `mira-bots/prompts/diagnose/active.yaml` — Live system prompt (read once per worker process; see "How to Modify the Diagnostic Prompt")
- `mira-bots/shared/workers/` — vision_worker.py, rag_worker.py, print_worker.py, plc_worker.py

---

## FSM States

```
IDLE → ASSET_IDENTIFIED → Q1 → Q2 → Q3 → DIAGNOSIS → FIX_STEP → RESOLVED
                                                              ↕
                                                        SAFETY_ALERT
                                                        ELECTRICAL_PRINT
```

### State meanings

| State             | Meaning                                                          |
|-------------------|------------------------------------------------------------------|
| IDLE              | No active session. Awaiting first message or photo.              |
| ASSET_IDENTIFIED  | Photo received; equipment identified by VisionWorker.            |
| Q1 / Q2 / Q3     | GSD questioning rounds — one question + 2-4 options per turn.   |
| DIAGNOSIS         | Root cause identified; presenting likely cause to technician.    |
| FIX_STEP          | Walking tech through one action step at a time.                  |
| RESOLVED          | Tech confirmed fix worked. Session closes.                       |
| SAFETY_ALERT      | Entered by `fsm.advance_state()` from the model's output: a literal `next_state: "SAFETY_ALERT"`, a `SAFETY_KEYWORDS` phrase in the engine-processed reply, or the alias `ESCALATE` (not while in `ELECTRICAL_PRINT`). See "Safety" for the order. A classifier match on the technician's message only flags the reply. |
| ELECTRICAL_PRINT  | Photo classified as schematic/ladder logic; print_worker active. |
| DIAGNOSIS_REVISION | Tech disputes the diagnosis; the model may emit it.             |
| QUERY_UNDERSTANDING | Clarifying an unclear question (aliases `CLARIFY_QUERY`, `CLARIFICATION_NEEDED`). |
| AWAITING_UNS_CONFIRMATION | Engine-owned UNS location-confirmation gate; never a model output. |

State is stored per `chat_id` in SQLite `conversation_state` table (WAL mode). `_load_state()` / `_save_state()` in `engine.py`.

---

## Worker Dispatch

The `Supervisor.process_full()` method in `engine.py` routes each turn:

```
message + optional photo_b64
    │
    ├── safety match (two-tier classifier)? → hazard banner + supervisor alert, routing continues
    │
    ├── photo_b64 present?
    │       ├── VisionWorker.process() → vision_data
    │       │   ├── classification == ELECTRICAL_PRINT → print_worker path
    │       │   └── else → ASSET_IDENTIFIED, session_context set
    │       └── no intent keywords on photo → "I can see X, how can I help?"
    │
    ├── ELECTRICAL_PRINT state (text follow-up)?
    │       └── PrintWorker.process() → schematic Q&A
    │
    └── RAG path (default)
            └── _call_with_correction() → RAGWorker.process()
                    ├── attempt 1: standard query
                    └── attempt 2 (if Nemotron enabled): rewritten query
```

---

## Confidence Scoring

`Supervisor._infer_confidence(reply)` returns `"high"` / `"medium"` / `"low"` / `"none"`.

**High-confidence signals** (regex in `engine.py`):
- "replace", "fault code", "check wiring", "the X is failed/tripped/open/shorted/overloaded"
- "part number", "disconnect", "de-energize", "lockout"

**Low-confidence signals**:
- "might be", "could be", "possibly", "not sure", "uncertain", "hard to say"

The LLM also returns a `confidence` field in its JSON response (`HIGH|MEDIUM|LOW`). Both are available in `process_full()` result dict.

---

## Safety Classification and Flagging

`classify_intent()` in `mira-bots/shared/guardrails.py` returns `"safety"` in two tiers:

- **Tier 1, always:** a phrase from `SAFETY_KEYWORDS_IMMEDIATE` (a physical hazard being observed) or `SAFETY_ACTION_PHRASES` (an unsafe action asked about or announced), or `detect_energized_electrical_hazard_intent()` (work on energized equipment). Educational wording does not excuse these.
- **Tier 2, unless the question is educational:** a phrase from `SAFETY_KEYWORDS` (for example "arc flash", "lockout", "confined space"). If `_EDUCATIONAL_QUESTION_RE` matches ("what is arc flash", "how do I perform LOTO"), the turn skips the Tier 2 safety return and continues through the normal intent recognizers, so it may land in diagnostic RAG, documentation, instructional or another lane. Assert the lane your fixture actually produces; a plain manual request is one documentation example. `tests/test_safety_coverage.py` pins this carve-out.

Read the constants in `guardrails.py` for the current phrase lists rather than copying them here.

A safety result (or the router's `safety_concern`) does **not** stop the turn on the normal diagnostic path in `process_full()`: the engine records a hazard banner (`_SAFETY_FLAG` in `mira-bots/shared/engine.py`), fires `push_safety_alert`, and keeps routing; the `process_full()` wrapper puts the banner above whatever answer the turn makes, and the classifier match by itself does not move the FSM into `SAFETY_ALERT`. This is the owner decision of 2026-09-27, "flag, never block", pinned by `mira-bots/tests/test_engine_drive_pack_fastpath.py`. Other entry points may handle safety separately; check the one you are changing rather than assuming this path.

The LLM system prompt (`active.yaml`) also defines a SAFETY OVERRIDE for photo-based hazard detection (`next_state: "SAFETY_ALERT"`). The state is entered only by `fsm.advance_state()`, which checks in this order:

1. A `SAFETY_KEYWORDS` phrase in `parsed["reply"]`, or a literal `next_state == "SAFETY_ALERT"`: enter `SAFETY_ALERT`.
2. Current state is `ELECTRICAL_PRINT`: stay there.
3. Alias normalisation (`_STATE_ALIASES`, so `ESCALATE` becomes `SAFETY_ALERT`), then the `VALID_STATES` and backward-move checks.

So `ESCALATE` does **not** reach `SAFETY_ALERT` while the session is in `ELECTRICAL_PRINT`; in direct `advance_state` tests, and on the RAG paths that call it, use the literal `SAFETY_ALERT`. **Genuine print follow-ups are different:** `engine.py` sends them to `_handle_electrical_print_followup`, which always sets `ELECTRICAL_PRINT` and never calls `advance_state`. It has two branches, and a fixture must say which one it tests:

- **Saved session photo** (`_load_recent_session_photo` returns one): the reply comes from `_grounded_print_reply` (or `_build_print_reply` as fallback), and the print worker is **not** called. A mocked print worker here is never used, so a test that only asserts `ELECTRICAL_PRINT` proves nothing. Assert which helper produced the reply, then the state.
- **No saved photo:** the reply comes from `self.print_.process`, parsed by `_parse_response`. A bare `"SAFETY_ALERT"` string parses to no state request at all, so it proves nothing. Mock the worker to return a JSON string such as `'{"next_state": "SAFETY_ALERT", "reply": "Check terminal X1."}'` with a neutral reply, then assert the mock was awaited, the reply came from that response, and the persisted state stays `ELECTRICAL_PRINT`.

A unit test of `advance_state` alone is not evidence about either branch. The reply that step 1 scans is the engine-processed reply, not the raw model text: `engine.py` runs `check_output()` on it first and, on photo turns, may prepend the asset key and the technician's caption (`"<asset> — reported: <caption>"`). A safety phrase in that caption can therefore trigger `SAFETY_ALERT` even if the model never wrote it. Test against the processed reply.

---

## How to Modify the Diagnostic Prompt

The active system prompt lives at `mira-bots/prompts/diagnose/active.yaml`.

The RAG worker owns it: `mira-bots/shared/workers/rag_worker.py` → `_active_system_prompt()` → `_yaml_system_prompt()`. The file is read **once per process and cached** (`lru_cache`), so an edit reaches the model only after the worker loads the new file:

- **Worker started directly from your checkout** (for example `python` against `mira-bots/`): restart that process.
- **Local Docker Compose bot:** the Dockerfiles copy `mira-bots/prompts/` into the image and Compose does not mount it, so a restart keeps the OLD prompt. Rebuild and recreate the service (`docker compose build <service>` then `docker compose up -d <service>`).
- **Staging or production:** only through the governed deploy in `docs/environments.md`.

Before testing a new state or transition, bump `version` in `active.yaml`. The `prompt_version` in the `trace_rag_query` trace is only a metadata check: `_load_prompt_meta()` reads the version separately from the prompt text, and if `system_prompt` is blank or missing the worker silently falls back to the built-in `GSD_SYSTEM_PROMPT` while the trace still shows your new version. To prove the edited text reached the model, put a unique marker in `system_prompt` and confirm it appears in the request your mock provider captured. When `MIRA_DIRECT_ANSWER_MODE` is on, the worker uses `DIRECT_ANSWER_SYSTEM_PROMPT` instead and ignores `active.yaml`.

Prompt structure: top-level fields are `version`, `codename`, `date`, `model`, `status`, `notes`, `known_failures` and `system_prompt: |`. Rule 9 inside `system_prompt` is the JSON response contract `{next_state, reply, options, confidence}`. Read the file for the current values; don't hand-copy them from here.

**To update the prompt:**
1. Edit `active.yaml` (keep the `system_prompt:` key)
2. Keep Rule 9 response format intact — `engine.py` parses this JSON
3. Prove the edited text reached the model: run a RAG worker turn against a fake provider with a unique marker in `system_prompt`, and assert the marker is in the captured system message. `mira-bots/tests/test_rag_worker_prompt_source.py` covers the loader.
4. Run regime4 (see below) as well. It only scores fixed strings and never loads the prompt, so it cannot show the edit took effect.

---

## Testing the Diagnostic Pipeline

### Regime 4 — Synthetic question tiers

```bash
pytest tests/regime4_synthetic -m regime4 -v
```

This runs the synthetic-question tiers in `tests/regime4_synthetic/` (`tier_definitions.yaml`). It does not test FSM transitions. For FSM state and safety behaviour use `mira-bots/tests/test_engine_drive_pack_fastpath.py`, `mira-bots/tests/test_ctx_fresh_thread_pivot.py` and `tests/test_safety_coverage.py`.

### Live Telegram test

```bash
# Send a message to the bot, check logs
docker compose -f mira-bots/docker-compose.yml logs -f telegram-bot
```

### Live engine runs cost money

A turn through a real `Supervisor` calls the live inference cascade and can be billed. Don't use one to debug or replay (`.claude/rules/zero-token-architecture.md`): reproduce with the offline suites above or a unit test with a fake provider. A live probe needs the person's spending approval first and runs only against `factorylm/dev` or `factorylm/stg`.

---

## Adding a New FSM State

The authoritative state lists live in `mira-bots/shared/fsm.py`. `engine.py` only re-exports `STATE_ORDER` for old imports; don't edit it there.

1. If the state belongs on the ordered diagnostic ladder (`IDLE → Q1 → Q2 → Q3 → DIAGNOSIS → FIX_STEP → RESOLVED`), add it to `STATE_ORDER` in `fsm.py` in its position. The backward-transition guard uses that order.
2. Otherwise (a side state like `SAFETY_ALERT` or `AWAITING_UNS_CONFIRMATION`), add it only to the extra list inside `VALID_STATES` in `fsm.py`. The transition validator rejects any state missing from `VALID_STATES`.
3. Handle the transition in `fsm.advance_state()` if needed.
4. Only if the model may propose this state, update the system prompt in `active.yaml` to say when to emit `next_state: "YOUR_STATE"`. Engine-owned states such as `AWAITING_UNS_CONFIRMATION` must not be model outputs: they are entered only by the handler that also stores the context they need (for example the pending confirmation candidate).

---

## Output Guardrails

`guardrails.check_output(response, intent, has_photo)` runs after every LLM call:
- Strips "Transcribing..." from text-only responses
- Replaces industrial jargon in greeting/help responses
- Catches system prompt leakage
