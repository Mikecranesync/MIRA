---
name: bot-adapters
description: >-
  MIRA bot adapter pattern — 4 platform implementations, how to add a new adapter, Docker patterns, env vars per platform. Use when adding or changing a chat platform adapter in mira-bots/ (telegram, slack, teams or whatsapp bot.py) or wiring a new front door to the shared engine.
---

> ⚠️ **Partly out of date** (Codex review #6155 F4): `mira-bots/shared/gsd_engine.py` and `GSDEngine` no longer exist. Adapters use `Supervisor` from `mira-bots/shared/engine.py`; the recipe below now uses it, but copy the current constructor arguments from a maintained adapter such as `mira-bots/telegram/bot.py`. Fuller rewrite tracked in #6159.

# Bot Adapters

## Source Files

- `mira-bots/telegram/bot.py` — most mature adapter; reference implementation
- `mira-bots/slack/bot.py` — Socket Mode; channel allowlist; dedup set
- `mira-bots/teams/bot.py` — Microsoft Teams adapter
- `mira-bots/whatsapp/bot.py` — WhatsApp adapter
- `mira-bots/shared/engine.py` — `Supervisor`, the shared engine every adapter imports

---

## Adapter Pattern

All four adapters share the same structure:

```
1. Import Supervisor from shared/engine.py
2. Instantiate engine with env vars at startup
3. Register platform-specific event handlers
4. Each handler:
   a. Extract chat_id (platform-specific session key)
   b. Extract text and optional photo/file
   c. Resize image to MAX_VISION_PX if photo (cuts latency)
   d. Normalize it the way SlackChatAdapter.normalize_incoming does: a NormalizedChatEvent
      (mira-bots/shared/chat/types.py) with event_id, platform, external_user_id and
      external_channel_id taken from the authenticated platform event, plus thread, text and
      attachments. tenant_id and user_id are the canonical MIRA IDs the identity service
      resolves; the dispatcher fails closed for an unenrolled sender. Then
      ChatDispatcher.dispatch() → reply
   e. Send reply through platform API
```

Telegram and Slack route through `ChatDispatcher` with an identity service. WhatsApp (`whatsapp/bot.py`) still calls `engine.process` through `shared.adapters.base.MIRAAdapter`; do not copy that pattern.

The `Supervisor` is platform-agnostic. The adapter's only job is translating platform events into a `NormalizedChatEvent` that carries the platform and the resolved tenant and user.

---

## Platform Implementations

### Telegram (most mature)
**File:** `mira-bots/telegram/bot.py`
**Library:** `python-telegram-bot`
**Commands:** `/equipment`, `/faults`, `/status`, `/reset`, `/voice on|off`, `/bad`, `/help`, and also `/start`, `/new`, `/drive`, `/invite`, `/team`, `/revoke`, `/invite_status` and the `/printsense*` and `/ps_*` commands
**Photo handling:** `shared/photo_batch_queue.py` batches rapid multi-photo sends (`BURST_WINDOW_SECONDS = 4.0`). Batched photos get a single combined reply.
**PDF ingest:** `_submit_doc_to_hub` posts the file to the Hub's folder-upload intake (`/api/uploads/folder`, base `HUB_URL`), which lands it as citable per-tenant `knowledge_entries`.
**Voice:** `/voice on` enables TTS via `shared/tts.py` → OGG voice message.
**Session key:** `str(update.effective_chat.id)`

Key env vars:
```
TELEGRAM_BOT_TOKEN      (required)
OPENWEBUI_BASE_URL      default: http://mira-core:8080
OPENWEBUI_API_KEY
MCP_BASE_URL            default: http://mira-mcp:8001
MCP_REST_API_KEY
KNOWLEDGE_COLLECTION_ID
HUB_URL                 Hub base URL for photo and document uploads
MIRA_DB_PATH            default: /data/mira.db
MIRA_TENANT_ID
VISION_MODEL            default: qwen2.5vl:7b
MAX_VISION_PX           default: 1024
```

### Slack
**File:** `mira-bots/slack/bot.py`
**Library:** `slack-bolt` (AsyncApp, Socket Mode)
**Event triggers:** `app_mention` + `message` events (the per-handler `seen_events` set prevents double-fire)
**Commands:** `/mira-equipment`, `/mira-faults`, `/mira-status`, `/mira-reset`, `/mira-help`, `/mira`, `/work-order`, `/asset`
**Channel allowlist:** `SLACK_ALLOWED_CHANNELS` (comma-separated channel IDs); if empty, responds everywhere
**PDF ingest:** delegates to `slack/pdf_handler.py → ingest_pdf()`
**Session key:** `slack:{channel_id}:{thread_ts}` — threads are isolated diagnostic sessions

Additional env vars beyond common set:
```
SLACK_BOT_TOKEN         (required)
SLACK_APP_TOKEN         (required, Socket Mode)
SLACK_ALLOWED_CHANNELS  optional: comma-separated channel IDs
```

### Teams
**File:** `mira-bots/teams/bot.py`
**Session key:** Teams-specific conversation ID

### WhatsApp
**File:** `mira-bots/whatsapp/bot.py`
**Session key:** WhatsApp phone number or conversation ID

---

## Image Resize (All Adapters)

All adapters call `_resize_for_vision(image_bytes)` before base64-encoding:

```python
MAX_PX = int(os.getenv("MAX_VISION_PX", "1024"))  # Telegram default
MAX_PX = int(os.getenv("MAX_VISION_PX", "512"))   # Slack default
img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
# Save as JPEG quality=85, return bytes
```

This cuts qwen2.5vl:7b encoder latency from ~12s to ~3s on M4 Mini.

---

## Docker Compose Pattern

Each bot is its own service with its own Dockerfile (tree abridged):

```
mira-bots/
├── telegram/
│   ├── bot.py
│   ├── chat_adapter.py
│   └── Dockerfile
├── slack/
│   ├── bot.py
│   ├── chat_adapter.py
│   ├── pdf_handler.py
│   └── Dockerfile
├── teams/
│   ├── bot.py
│   ├── chat_adapter.py
│   └── Dockerfile
├── whatsapp/
│   ├── bot.py
│   ├── chat_adapter.py
│   └── Dockerfile
└── shared/           # imported by all, not a container
    ├── chat/         # dispatcher.py, types.py, adapter.py
    ├── engine.py
    ├── guardrails.py
    ├── inference/router.py
    └── workers/
```

Compose excerpt (`mira-bots/docker-compose.yml`; read the file for the full block):
```yaml
telegram-bot:
  build:
    context: ..
    dockerfile: mira-bots/telegram/Dockerfile
  container_name: mira-bot-telegram
  environment:
    <<: *bot-common-env
    TELEGRAM_BOT_TOKEN: ${TELEGRAM_BOT_TOKEN}
  volumes:
    - ../mira-bridge/data:/data:rw
  networks: [bot-net, core-net]
  restart: unless-stopped
  healthcheck:
    test: ["CMD", "sh", "-c", "cat /proc/1/cmdline | tr '\\0' ' ' | grep -q 'bot.py'"]
```

---

## How to Add a New Adapter

1. Create `mira-bots/<platform>/bot.py`
2. Import `from shared.engine import Supervisor` (as `mira-bots/telegram/bot.py` does)
3. Instantiate engine the same way as existing adapters
4. Implement event handler:
   - Derive a unique `chat_id` string (must be consistent across turns for the same conversation)
   - Extract text and optional photo bytes
   - Call `_resize_for_vision()` if photo
   - Implement `ChatAdapter` (`mira-bots/shared/chat/adapter.py`), copying the normalizer from `mira-bots/slack/chat_adapter.py` (`SlackChatAdapter.normalize_incoming`) and the `ChatDispatcher(engine, identity_service=...)` wiring from `mira-bots/slack/bot.py` or `mira-bots/telegram/bot.py`, rather than building `NormalizedChatEvent` (`mira-bots/shared/chat/types.py`) from scratch. From the authenticated platform event the adapter supplies `event_id`, `platform`, `external_user_id` (the platform's own sender id), `external_channel_id`, the thread id, text and attachments. The dispatcher resolves the canonical MIRA user and tenant from `(platform, external_user_id)` and fails closed for an unenrolled sender, so never put a MIRA user id in `external_user_id`. Then `await dispatcher.dispatch(event)`
   - Never call `engine.process(...)` directly from an externally reachable handler: it defaults `platform` to `telegram`, drops the tenant and user, and skips the dispatcher's fail-closed check that the sender is enrolled in that tenant
   - Teams (`teams/bot.py`) builds `ChatDispatcher(engine)` without an identity service and fails closed; do not copy it
   - Chat adapters must not skip the engine's UNS confirmation gate (`AWAITING_UNS_CONFIRMATION`; see `.claude/rules/uns-confirmation-gate.md`)
5. Create `mira-bots/<platform>/Dockerfile` (copy an existing one as template)
6. Add service to `mira-bots/docker-compose.yml`
7. Add platform-specific env vars to `.env.template` with documentation

---

## Shared Engine Import

All adapters import the engine the same way:

```python
from shared.engine import Supervisor

engine = Supervisor(
    db_path=os.environ.get("MIRA_DB_PATH", "/data/mira.db"),
    openwebui_url=OPENWEBUI_BASE_URL,
    api_key=OPENWEBUI_API_KEY,
    collection_id=KNOWLEDGE_COLLECTION_ID,
    vision_model=os.environ.get("VISION_MODEL", "qwen2.5vl:7b"),
    tenant_id=os.environ.get("MIRA_TENANT_ID", ""),
)
```

`Supervisor` in `mira-bots/shared/engine.py` is the authoritative entry point. The old `shared/gsd_engine.py` wrapper no longer exists; copy the constructor from `mira-bots/telegram/bot.py` for the current arguments.
