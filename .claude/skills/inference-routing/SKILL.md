---
name: inference-routing
description: MIRA multi-provider inference cascade (OpenAI, then OpenRouter; Groq, Cerebras and Together only as key-gated leftovers), PII sanitization, api_usage logging, Langfuse telemetry and prompt loading. Use when changing mira-bots/shared/inference/router.py or debugging a provider fallthrough.
---

# Inference Routing

## Source Files

- `mira-bots/shared/inference/router.py` — InferenceRouter class (cloud cascade)
- `mira-bots/shared/workers/rag_worker.py` — RAGWorker, calls router or Open WebUI
- `mira-bots/prompts/diagnose/active.yaml` — system prompt loaded per-call
- `mira-bots/shared/langfuse_setup.py` — Langfuse tracing setup
- `mira-bots/shared/telemetry.py` — trace/span wrappers

---

## Cascade

```
INFERENCE_BACKEND=cloud
    → InferenceRouter.complete() tries each enabled provider in a fixed order:
      OpenAI → OpenRouter → Groq → Cerebras → Together
    → Returns (content_str, usage_dict) from the first that answers
    → ("", {}) when every provider fails; rag_worker then falls back to Open WebUI

INFERENCE_BACKEND=local
    → skips the cascade and goes straight to Open WebUI (Ollama, qwen2.5vl:7b)
```

Each provider is enabled only when its key is set (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
`GROQ_API_KEY`, `CEREBRAS_API_KEY`, `TOGETHERAI_API_KEY`). The live cascade is OpenAI then
OpenRouter. Groq and Together are deprecated (billing-dead) and Cerebras is archived; they stay in
the code only as key-gated last-resort entries, so never count them as live and never pay to
restore them (root `CLAUDE.md`). There is no Anthropic provider in the diagnostic cascade
(removed in PR #610); never add one.

OpenAI and OpenRouter are metered (`_METERED_PROVIDERS`), so a call there costs money.

### Enabled check

```python
self.backend = os.getenv("INFERENCE_BACKEND", "local")
self.providers = _build_providers()
self.enabled = self.backend == "cloud" and len(self.providers) > 0
```

### complete() method signature

```python
async def complete(
    self,
    messages: list[dict],
    max_tokens: int = 1024,
    session_id: str = "unknown_unknown_unknown",
    sanitize: bool = True,
    reasoning_retry: bool = True,
) -> tuple[str, dict]:
```

`session_id` format: `{tenant_id}_{platform}_{user_id}`, used for usage logging in the `api_usage`
SQLite table.

### HTTP call

Direct `httpx.AsyncClient` POST to each provider's OpenAI-compatible chat endpoint, with no
provider SDK. Timeouts are set per provider in `_build_providers()`.

---

## PII Sanitization

`InferenceRouter.sanitize_context(messages)` strips sensitive data before sending to a provider:

| Pattern | Replacement |
|---------|-------------|
| IPv4 addresses (regex) | `[IP]` |
| MAC addresses (regex) | `[MAC]` |
| Serial numbers (S/N, SER#, SERIAL NO...) | `[SN]` |

Applied to both `str` content and `text` blocks inside multipart content lists.

**Note:** `complete()` sanitizes by default (`sanitize=True`). Pass `sanitize=False` only for offline tests of the sanitizer itself.

---

## Prompt Loading

`get_system_prompt()` in `router.py` loads `active.yaml` with a cache (60 s by default, `MIRA_PROMPT_CACHE_TTL`; `0` reloads on every call):

```python
_PROMPT_PATH = Path(__file__).parent.parent.parent / "prompts" / "diagnose" / "active.yaml"

def get_system_prompt() -> str:
    # cached for MIRA_PROMPT_CACHE_TTL seconds, then:
    data = yaml.safe_load(open(_PROMPT_PATH))
    return data.get("system_prompt", "")
```

This enables zero-downtime prompt rollouts: edit `active.yaml` and a call after the cache expires picks up the new prompt. If the file is missing it returns `""` (warning). If it is malformed it returns the last cached prompt, or `""` if there is none (error).

**Rule:** Always use `yaml.safe_load()` — never `yaml.load()`.

---

## Usage Logging

`InferenceRouter.write_api_usage()` persists a row to the `api_usage` table in `mira.db` after every cloud call:

```sql
CREATE TABLE IF NOT EXISTS api_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    session_id TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    model TEXT,
    has_image BOOLEAN,
    response_time_ms INTEGER,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
)
```

`log_usage()` logs `est_cost=unpriced metered=1` for the metered providers (openai, openrouter) and a zero cost for the free tiers. There is no price formula.

---

## Langfuse Telemetry

`mira-bots/shared/langfuse_setup.py` initializes Langfuse. `mira-bots/shared/telemetry.py` provides:

```python
from shared.telemetry import trace as tl_trace, span as tl_span, flush as tl_flush

t = tl_trace("supervisor.process", user_id=chat_id)
with tl_span(t, "rag_worker"):
    raw = await rag.process(...)
tl_flush()
```

Required env vars:
```
LANGFUSE_SECRET_KEY
LANGFUSE_PUBLIC_KEY
LANGFUSE_HOST     # optional, defaults to cloud.langfuse.com
```

If Langfuse keys are missing, `telemetry.py` degrades gracefully (no-ops).

---

## Model Configuration

| Env Var          | Default                  | Purpose                    |
|------------------|--------------------------|----------------------------|
| `OPENAI_MODEL`   | `gpt-5.4-mini`           | Lead cascade model         |
| `OPENROUTER_MODEL` | see `router.py`        | Backup cascade model       |
| `VISION_MODEL`   | `qwen2.5vl:7b`           | Local vision/OCR model     |
| `DESCRIBE_MODEL` | `qwen2.5vl:7b`           | Photo description in ingest|
| `EMBED_TEXT_MODEL` | `nomic-embed-text-v1.5` | Text embeddings (ingest)   |
| `EMBED_VISION_MODEL` | `nomic-embed-vision-v1.5` | Vision embeddings (ingest) |

---

## Error Handling

`InferenceRouter.complete()` catches all exceptions and returns `("", {})`:
- `httpx.HTTPStatusError` — logs status code and truncated response body
- Any other exception — logs error message

The caller (`rag_worker.py`) checks for empty string return and falls through to the Open WebUI path. This means the system degrades gracefully if every cloud provider is unreachable.
