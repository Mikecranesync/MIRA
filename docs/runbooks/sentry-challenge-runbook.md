# MIRA × Sentry Agent Tracing — Challenge Runbook & Submission Kit

> **Scope & Guardrails**
> - **Stack provenance:** `#6630` (core zero-egress helper + PII scrubber, 38/38 CI green), `#6632` (Supervisor, `InferenceRouter`, `RAGWorker`, Telegram & FastAPI Pipeline instrumentation, 32/32 CI green), `#6634` (`mira-mcp` tool monitoring & `sentry-trace`/`baggage` propagation, 32/32 CI green), `#6667` (PR 4a — default-on `MIRA_SENTRY_METADATA_ONLY=1` allowlist & per-request `isolation_scope()`), `#6668` (PR 4b — reproducible Before/After demo harness & this runbook).
> - **Zero-egress default:** When `SENTRY_DSN` is unset, `MIRA_SENTRY_ENABLED=0`, or `MIRA_OFFLINE_ONLY=1`, Sentry Agent Tracing is a complete no-op.
> - **Isolation:** `mira-voice-agent` is 100% untouched. Never commit `SENTRY_DSN`, API keys, or `.env` files.
> - **Challenge deadline:** DEV × Sentry Agent Tracing Challenge — **Dec 27, 2026 11:59 PM PST**.

---

## 1. 5-Minute Live Sentry.io Test Checklist (Wave 3)

### 1.1 Runtime Environment Variables (Doppler / Shell Only — Never Commit)

Inject these at runtime via Doppler (`factorylm/stg` or `factorylm/dev`) or your current shell session only. Do **not** set `SENTRY_TRACES_SAMPLE_RATE=1.0` on noisy production background cron runners.

```bash
export SENTRY_DSN="https://<public-key>@o<org-id>.ingest.us.sentry.io/<project-id>"
export SENTRY_ENVIRONMENT="staging"
export SENTRY_TRACES_SAMPLE_RATE="1.0"
export MIRA_SENTRY_METADATA_ONLY="1"
# Optional: attach current git SHA for release tracking
export SENTRY_RELEASE="$(git rev-parse --short HEAD)"
```

| Variable | Value | Purpose |
| :--- | :--- | :--- |
| `SENTRY_DSN` | Staging Python project DSN (`$0` free Developer plan) | Enables live Sentry ingest (unset = zero egress) |
| `SENTRY_ENVIRONMENT` | `staging` | Keeps demo & alert-test traces isolated from production |
| `SENTRY_TRACES_SAMPLE_RATE` | `1.0` | Captures 100% of synthetic staging demo traces |
| `MIRA_SENTRY_METADATA_ONLY` | `1` | Enforces default-on metadata allowlist in `before_send_span` and `before_send` |

### 1.2 Step-by-Step Execution Sequence

Run all commands from the repository root (`MIRA/`):

1. **Step 1 — `$0` Offline Dry Run (Zero Sockets, Local Assertions)**
   ```bash
   python -m tools.sentry_demo.run_demo --mode offline
   ```
   - **Verify:** Exits `0`, hard-blocks outbound sockets, confirms `0` canary leaks under `MIRA_SENTRY_METADATA_ONLY=1`, and prints the verified Before vs. After delta: `3 -> 1` LLM calls and `1,744 -> 240` total tokens (`-86.2%`).

2. **Step 2 — `$0` LLM Live Sentry.io Test (Real Sentry Dashboard, Synthetic Mocked LLM)**
   ```bash
   python -m tools.sentry_demo.run_demo --mode live --mock-llm --confirm-live
   ```
   - **Verify:** Exits `0`, flushes synthetic allowlisted Before + After traces (including distributed `mira-mcp` spans and conversation IDs) directly to your staging Sentry.io project with `$0` LLM API spend.

3. **Step 3 (Optional) — 2-Turn Real Staging LLM Check (`<$0.10`)**
   - Requires an active staging `OPENAI_API_KEY` or `OPENROUTER_API_KEY` in Doppler/runtime env. Run only after Step 2 looks clean in Sentry.io.
   ```bash
   python -m tools.sentry_demo.run_demo --mode live --real-llm --confirm-live
   ```
   - **Verify:** Exits `0`, executes 2 capped synthetic turns against the staging LLM provider, and confirms live model/token/conversation telemetry in Sentry.io.

### 1.3 Sentry.io UI Screens to Open & Verify

Wait ~15–30 seconds after Step 2, filter the Sentry top bar to `environment:staging`, and verify these three views:

1. **Dashboards → AI Agents** (*Overview*, *Models*, *Tools* tabs)
   - Confirm `mira-supervisor` agent invocations appear under **Overview**.
   - Confirm `gen_ai.chat` token usage and model breakdown appear under **Models**.
   - Confirm `gen_ai.execute_tool` spans (including `mcp.*` and RAG/safety tools) and degraded tool markers appear under **Tools**.
2. **Explore → Traces → AI Spans**
   - Open the **Before** trace waterfall: confirm `gen_ai.invoke_agent` → `3` `gen_ai.chat` spans totaling `1,744` tokens with `mira.inference.reasoning_burn: true` (plus `mira.inference.empty_reply: true` / `mira.inference.reasoning_retry_triggered: true`) and a degraded `gen_ai.execute_tool` MCP span (`mira.tool.status: degraded`).
   - Open the **After** trace waterfall: confirm `gen_ai.invoke_agent` → `1` `gen_ai.chat` span totaling `240` tokens (`-86.2%`) and a healthy distributed `mira-mcp` `gen_ai.execute_tool` child span sharing the exact same `trace_id`.
3. **Conversations**
   - Confirm multi-turn traces group cleanly under their synthetic `gen_ai.conversation.id`.
   - Confirm sequential demo requests carry **distinct `trace_id` values** (verifying per-request `sentry_sdk.isolation_scope()` from `#6667`).

### 1.4 3-Point Raw-Span Privacy Check (Mandatory Before Screenshots)

Click any span inside **Explore → Traces → AI Spans**, open its **Span Attributes / Raw JSON** drawer, and confirm all three checks pass with **zero exceptions**:

- [ ] **Check 1 — Zero Prompts or Assistant Replies:** `gen_ai.input.messages`, `gen_ai.output.messages`, and `gen_ai.system_instructions` are completely absent from the wire payload.
- [ ] **Check 2 — Zero Tool Inputs, Tool Outputs, or Work Orders:** `gen_ai.tool.input`, `gen_ai.tool.output`, and `error.message` are completely absent — no CMMS work orders, PLC tag payloads, or raw exception bodies left the VM.
- [ ] **Check 3 — Zero Plant Identifiers, Host Metadata, or Secrets:** `mira.equipment_id`, `mira.manufacturer`, `mira.model_number`, `mira.fault_code`, `mira.tenant_id`, `server.address`, and `process.command_args` are absent, and no IPv4 addresses, MAC addresses, equipment serial numbers, or API tokens appear anywhere in span attributes, tags, or breadcrumbs.

---

## 2. Two Ready-to-Configure Sentry Alert Rules

Configure both rules in Sentry.io under **Alerts → Create Alert → Spans** (or **Discover / Metrics → Spans**). Test both against `environment:staging` using Step 2 above before promoting to `production`.

### Alert Rule 1: Degraded / Failing MCP or RAG Tool

Catches silent industrial tool degradation (e.g., an MCP server returning `{"error": ...}` or a RAG/tool call raising an exception) before a technician receives ungrounded advice.

| Field | Exact Configuration |
| :--- | :--- |
| **Rule Name** | `MIRA — Degraded or Failing MCP / RAG Tool` |
| **Dataset / Type** | Spans (Metric Alert) |
| **Environment** | `staging` (for Wave 3 test) → `production` (post-rollout) |
| **Filter Query** | `sentry.op:gen_ai.execute_tool (mira.tool.status:degraded OR status:error)` |
| **Metric / Aggregation** | `count()` |
| **Time Window** | `5 minutes` (rolling evaluation window) |
| **Thresholds** | **Critical:** `>= 3` spans in 5 min · **Warning:** `>= 1` span in 5 min *(use `>= 1` in staging to trigger immediately on the Before trace)* |
| **Resolve Condition** | Resolves when `count() < 1` for `5 minutes` |
| **Notification Action** | Send Slack notification to `#mira-ops-alerts` (or project owner email) with alert title, `gen_ai.tool.name`, `mira.tool.status`, `mira.tool.degraded_reason`, and direct link to the Sentry trace waterfall |

> **Filter note:** Both clauses (`sentry.op:gen_ai.execute_tool mira.tool.status:degraded` OR `status:error`) are parenthesized under `sentry.op:gen_ai.execute_tool` so non-tool spans cannot trigger false positives.

### Alert Rule 2: Inference Reasoning-Burn Token Waste

Catches silent HTTP 200 empty-reply reasoning-budget burns inside `InferenceRouter` that waste tokens and stall technician responses through multi-attempt cascades.

| Field | Exact Configuration |
| :--- | :--- |
| **Rule Name** | `MIRA — Inference Reasoning-Burn Token Waste` |
| **Dataset / Type** | Spans (Metric Alert) |
| **Environment** | `staging` (for Wave 3 test) → `production` (post-rollout) |
| **Filter Query** | `sentry.op:gen_ai.chat mira.inference.reasoning_burn:true` |
| **Metric / Aggregation** | `count()` *(optional dashboard tile: `sum(gen_ai.usage.total_tokens)` grouped by `gen_ai.request.model`)* |
| **Time Window** | `5 minutes` (rolling evaluation window) |
| **Thresholds** | **Critical:** `>= 2` spans in 5 min · **Warning:** `>= 1` span in 5 min *(triggers immediately on the Before trace in staging)* |
| **Resolve Condition** | Resolves when `count() == 0` for `10 minutes` |
| **Notification Action** | Send Slack notification to `#mira-ops-alerts` (or project owner email) surfacing `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.total_tokens`, `mira.inference.cascade_attempt`, and `mira.inference.reasoning_retry_triggered` |

---

## 3. 2–3 Minute Demo Recording Script

**Target runtime:** `2:30` (fits squarely within the 2–3 minute challenge window).
**Pre-flight before hitting Record:**
- Close secrets/Doppler tabs and confirm no `SENTRY_DSN` or API key is visible in terminal history.
- Pre-open 5 browser tabs in `environment:staging`: (1) **Dashboards → AI Agents**, (2) **Before Trace Waterfall**, (3) **After Trace Waterfall**, (4) **Conversations + Raw Span JSON**, (5) **Alerts**.

| Timestamp | On-Screen Visual | Spoken Script / Key Callouts |
| :--- | :--- | :--- |
| **`0:00–0:25`**<br>*Industrial Context & Zero-Downtime Problem* | Quick view of MIRA's architecture flow (`Telegram / Pipeline → Supervisor → InferenceRouter → mira-mcp`) or repo PR summary (`#6630`, `#6632`, `#6634`, `#6667`, `#6668`). | "MIRA is an industrial maintenance AI assistant built for factory technicians troubleshooting 480-volt equipment and VFD faults where unplanned downtime can cost \$20,000 an hour. The hardest failures in industrial AI aren't HTTP 500s — they're **silent failures**: a reasoning model burning its entire token budget and returning an HTTP 200 empty string, or an MCP equipment tool silently degrading so the answer loses manual grounding. Traditional logs miss both. We instrumented MIRA end-to-end with **Sentry Agent Tracing**." |
| **`0:25–1:10`**<br>*Live AI Agents Dashboard & Before Waterfall* | Switch to **Dashboards → AI Agents** (Overview / Models / Tools), then click into the **Before** trace in **Explore → Traces → AI Spans**. Highlight the 3 `gen_ai.chat` spans (`1,744` tokens) and the degraded `gen_ai.execute_tool` span. | "Here is Sentry's live **AI Agents Dashboard** showing MIRA's agent runs, models, and tools. Clicking into our **Before** trace waterfall immediately exposes two silent failures on a single turn. First, inside `InferenceRouter`, `gen_ai.chat` hits `mira.inference.reasoning_burn: true` with an empty reply, triggering retries and cascading across **3 LLM calls** for **1,744 total tokens**. Second, right next to it, our `gen_ai.execute_tool` span for `mira-mcp` is flagged `mira.tool.status: degraded` — visible in one waterfall instead of buried in container logs." |
| **`1:10–1:55`**<br>*After Trace, Token Drop & Distributed MCP Span* | Switch to the **After** trace waterfall, highlight `1` `gen_ai.chat` span (`240` tokens) and the healthy distributed `mira-mcp` child span sharing the same `trace_id`. Briefly click **Conversations** to show multi-turn grouping. | "After applying our bounded routing fix and restoring the MCP path, here is the **After** trace on the exact same scenario. LLM calls drop from **3 down to 1**, and total tokens drop from **1,744 down to 240 — an 86.2% reduction**. Notice also the distributed trace continuity: `sentry-trace` and `baggage` propagate into our standalone `mira-mcp` server so the healthy `gen_ai.execute_tool` span lands under the exact same `trace_id`, while **Conversations** groups multi-turn sessions cleanly with per-request `isolation_scope()` preventing any trace-ID bleed." |
| **`1:55–2:30`**<br>*Metadata-Only Privacy Proof & Live Alert Rules* | Open the **Raw Span JSON** drawer on a live span to show allowlisted attributes only (zero prompts/tool I/O/plant identifiers), then switch to **Alerts** showing both configured rules. | "Because industrial plants have strict OPSEC rules, we didn't stop at regex redaction — we enforced a default-on **metadata-only allowlist** (`MIRA_SENTRY_METADATA_ONLY=1`). Inspecting the raw span right here in Sentry proves zero prompts, zero tool inputs or outputs, zero work orders, and zero plant IPs, MACs, serials, or equipment IDs ever leave the VM — locked by `0` canary leaks in our wire-envelope test suite. Finally, two Sentry Alert Rules watch `mira.tool.status:degraded` / `status:error` and `mira.inference.reasoning_burn:true` so on-call engineers catch silent AI regressions in minutes. Thanks for watching." |

---

## 4. Draft DEV `#sentrychallenge` Submission Post (Official Template)

> **Publishing checklist:** Copy the markdown below into DEV.to, replace every `[INSERT ...]` placeholder with verified Wave 3 captures, and double-check that zero DSNs, internal hostnames, or secrets appear in any screenshot.

```markdown
---
title: "Debugging Silent Industrial AI Failures in MIRA with Sentry Agent Tracing (-86.2% Token Waste, Zero Plant Data Leaks)"
published: false
tags: sentrychallenge, ai, observability, python
---

*This is a submission for the [DEV × Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

## What I Built

**MIRA** (FactoryLM's industrial maintenance AI assistant) helps plant technicians troubleshoot industrial equipment, fault codes, and safety/LOTO checks through Telegram, FastAPI (`mira-pipeline`), and a standalone FastMCP tool server (`mira-mcp`).

On a factory floor, the most dangerous AI bugs rarely throw an HTTP 500:
1. A reasoning model burns its output token budget and returns an **HTTP 200 empty reply**, triggering silent cascade retries and multi-call token waste.
2. An equipment/OEM **MCP tool silently degrades**, leaving the technician with an ungrounded response while the outer HTTP request still looks "green."

I instrumented MIRA's full agent loop using **Sentry Agent Tracing** (Python `sentry-sdk` v3, zero-egress by default when `SENTRY_DSN` is unset) across five incremental PRs (`#6630`, `#6632`, `#6634`, `#6667`, `#6668`), with **32/32 CI checks green** (`38/38` on the core tracing helper `#6630`) and strict **default-on metadata-only privacy** (`MIRA_SENTRY_METADATA_ONLY=1`) so zero plant prompts, tool I/O, work orders, or equipment identifiers ever leave the VM.

## Demo

- **2–3 Minute Walkthrough Video:** [INSERT DEMO VIDEO URL]
- **Live Sentry AI Agents Dashboard:**

[INSERT LIVE SENTRY SCREENSHOT: Dashboards -> AI Agents (Overview / Models / Tools) showing MIRA staging traces]

## How I Set Up Sentry Agent Tracing

MIRA does not use wrapper frameworks (no LangChain/n8n), so I built thin, crash-safe tracing helpers directly on `sentry-sdk` emitting standard `gen_ai.*` spans:

- **Agent orchestration (`gen_ai.invoke_agent`)**: Wraps MIRA's `Supervisor` (`mira-supervisor`) and binds multi-turn sessions via `sentry_sdk.ai.set_conversation_id()` so every follow-up turn links in **Sentry Conversations** (`#6630`, `#6632`).
- **Model calls (`gen_ai.chat`)**: Wraps every provider attempt inside `InferenceRouter` with `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.*` token counters, and custom reliability tags (`mira.inference.cascade_attempt`, `mira.inference.empty_reply`, `mira.inference.reasoning_burn`, `mira.inference.reasoning_retry_triggered`).
- **Tool calls & distributed MCP tracing (`gen_ai.execute_tool`)**: Instruments safety/RAG tools plus standalone `mira-mcp` tools (`#6634`), propagating `sentry-trace` and `baggage` headers across process boundaries so MCP tool executions appear under the parent agent trace.
- **Privacy & scope hardening (`#6667`)**:
  - `MIRA_SENTRY_METADATA_ONLY=1` (default-on) enforces an attribute allowlist inside `before_send_span` and `before_send`, stripping `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.input`, `gen_ai.tool.output`, `error.message`, and plant identifiers (`mira.equipment_id`, `mira.manufacturer`, `mira.model_number`, `mira.fault_code`, `mira.tenant_id`, `server.address`, `process.command_args`), backed by canonical IPv4/MAC/serial/credential redaction.
  - Per-request `sentry_sdk.isolation_scope()` wraps `continue_trace()` in `mira-pipeline` and `SentryTraceMiddleware` in `mira-mcp` so sequential requests never inherit a prior `trace_id`.

## Performance & Token Analysis (Before vs. After)

Using our reproducible Before/After harness (`#6668`), Sentry Agent Tracing surfaced the exact call-count and token delta on the same industrial troubleshooting scenario:

| Metric | Before (Reasoning-Burn Cascade + Degraded MCP) | After (Bounded Direct Route + Healthy MCP) | Verified Delta |
| :--- | :---: | :---: | :---: |
| **LLM Calls per Turn** (`gen_ai.chat`) | `3` | `1` | **`-66.7%` (`3 -> 1`)** |
| **Total Tokens per Turn** (`gen_ai.usage.total_tokens`) | `1,744` | `240` | **`-86.2%` (`1,744 -> 240`)** |
| **Degraded MCP Tool Visibility** | Silent degradation in logs | Explicit `gen_ai.execute_tool` span (`mira.tool.status:degraded` -> healthy distributed span) | **100% trace-level visibility** |
| **Wire-Envelope Canary Leaks** | — | **`0` leaks** (`MIRA_SENTRY_METADATA_ONLY=1`) | **Zero prompts / tool I/O / plant data egress** |
| **Automated CI Verification** | — | **`32/32` CI checks green** (`#6632`, `#6634`; `38/38` on `#6630`) | **Zero regressions** |

## What Went Wrong — And How Sentry Traces Caught It

### 1. Silent Reasoning-Burn Cascade (`1,744` Tokens Across 3 Calls)
In the **Before** waterfall, a single turn fanned out into three `gen_ai.chat` spans. Sentry's span attributes immediately pinpointed the culprit: the initial reasoning attempt returned an empty reply after exhausting its token budget (`mira.inference.reasoning_burn: true`, `mira.inference.empty_reply: true`), triggering a retry and provider cascade that burned **1,744 tokens** before producing a usable response.

[INSERT LIVE SENTRY SCREENSHOT: Explore -> Traces -> AI Spans — Before Trace Waterfall showing 3 gen_ai.chat spans (1,744 tokens), mira.inference.reasoning_burn:true, and degraded gen_ai.execute_tool MCP span]

### 2. Silently Degraded MCP Tool Call & Scope Bleed Audit
In the same trace, the `gen_ai.execute_tool` span surfaced `mira.tool.status: degraded` immediately next to the model calls. Separately, our offline wire-envelope audit before enabling live ingest caught two subtle production-readiness gaps:
- Raw prompt/tool/equipment attributes would have shipped by default without a strict metadata allowlist.
- Calling `continue_trace()` on the global scope risked sequential HTTP requests inheriting an earlier request's `trace_id`.

We fixed both in `#6667` with default-on `MIRA_SENTRY_METADATA_ONLY=1` allowlisting and per-request `sentry_sdk.isolation_scope()`, verified with **0 canary leaks** and distinct `trace_id`s across back-to-back requests.

### The Fix in Sentry (After Trace)
After tightening the routing path and restoring the healthy distributed MCP tool path, the **After** waterfall collapses cleanly to **1 LLM call** and **240 total tokens (-86.2%)**, with the standalone `mira-mcp` tool span linked under the exact same `trace_id`:

[INSERT LIVE SENTRY SCREENSHOT: Explore -> Traces -> AI Spans — After Trace Waterfall showing 1 gen_ai.chat span (240 tokens, -86.2%) and healthy distributed mira-mcp gen_ai.execute_tool span]

## Bonus: Multi-Turn Conversations, Privacy Proof & Live Alerts

- **Conversations:** Binding `gen_ai.conversation.id` links multi-turn troubleshooting sessions end-to-end without leaking prompt text.

[INSERT LIVE SENTRY SCREENSHOT: Sentry Conversations view grouping multi-turn MIRA traces]

- **Metadata-Only Privacy Proof:** Opening any live span's raw JSON in Sentry confirms zero prompts, tool I/O, work orders, or plant identifiers leave the host.

[INSERT LIVE SENTRY SCREENSHOT: Raw Span JSON / Attributes drawer showing allowlisted metadata only and zero prompt or plant-data fields]

- **Automated Triage Alerts:** Two Sentry Span Metric Alerts turn trace attributes into instant on-call notifications:
  1. `sentry.op:gen_ai.execute_tool (mira.tool.status:degraded OR status:error)`
  2. `sentry.op:gen_ai.chat mira.inference.reasoning_burn:true`

[INSERT LIVE SENTRY SCREENSHOT: Sentry Alerts page showing both configured Span Metric Alert Rules]

## Reproducible Verification (`$0` Offline Mode)

Anyone can verify the Before/After token delta (`1,744 -> 240`, `-86.2%`), `3 -> 1` call reduction, and `0` canary leaks locally with zero network egress or API keys:

```bash
python -m tools.sentry_demo.run_demo --mode offline
```

To push the same synthetic allowlisted traces to your own staging Sentry.io project at `$0` LLM cost:

```bash
SENTRY_DSN="<your-staging-dsn>" \
SENTRY_ENVIRONMENT="staging" \
SENTRY_TRACES_SAMPLE_RATE="1.0" \
MIRA_SENTRY_METADATA_ONLY="1" \
python -m tools.sentry_demo.run_demo --mode live --mock-llm --confirm-live
```

## Key Takeaways

1. **HTTP 200 hides the most expensive AI bugs.** Without per-attempt `gen_ai.chat` spans and `mira.inference.reasoning_burn` tags, a 3-call, 1,744-token cascade looks identical to a healthy 240-token turn in standard API metrics.
2. **You don't have to choose between Agent Tracing and industrial OPSEC.** A default-on metadata allowlist (`MIRA_SENTRY_METADATA_ONLY=1`) still powers Sentry's AI Agents Dashboard, token/model breakdowns, broken-tool alerts, distributed MCP traces, and Conversations — with `0` prompts or plant data leaving the perimeter.
3. **Audit wire envelopes offline before turning on a DSN.** Testing against an in-memory transport caught both the allowlist gap and `isolation_scope()` trace-bleed before a single span ever hit the network.
```
