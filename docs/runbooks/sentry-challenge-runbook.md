# MIRA × Sentry Agent Tracing — Challenge Runbook & Submission Kit

> **Scope & Guardrails**
> - **Merged 6-PR stack (live at `v3.505.1` / `a3f412588`):** [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630) (core zero-egress helper + PII scrubber), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632) (Supervisor, `InferenceRouter`, `RAGWorker`, Telegram & FastAPI Pipeline instrumentation), [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634) (`mira-mcp` tool monitoring & `sentry-trace`/`baggage` propagation), [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669) (default-on `MIRA_SENTRY_METADATA_ONLY=1` allowlist & per-request `isolation_scope()`), [`#6670`](https://github.com/Mikecranesync/MIRA/pull/6670) (Before/After demo harness & runbook), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689) (SDK 3.1.0 12-bucket `data_collection` lockdown, keyed HMAC-SHA256 pseudonyms, anchored trusted-origin regexes, fail-closed `_ScrubbingTransport`, unconditional `mcp>=2.0` native `MCPIntegration` CI guard, `InferenceRouter` 429 fast-fail + truncation guard, and `$0.00` local-Ollama demo — `39/39` CI green).
> - **Zero-egress default:** When `SENTRY_DSN` is unset, `MIRA_SENTRY_ENABLED=0`, or `MIRA_OFFLINE_ONLY=1`, Sentry Agent Tracing is a complete no-op.
> - **Truthfulness & spend boundary:** **`$0.00` spend**, **zero mocked LLM savings**, **zero customer data**. Every metric, trace ID, conversation ID, and alert rule ID below is verified live from `cranesync/mira-agent` (`environment:sentry-demo-local-ollama`).
> - **Isolation:** `mira-voice-agent` is 100% untouched. Never commit `SENTRY_DSN`, API keys, or `.env` files.
> - **Challenge deadline:** DEV × Sentry Agent Tracing Challenge — **Dec 27, 2026 11:59 PM PST** (Dec 28, 2026 2:59 AM ET).

---

## 1. Authentic `$0.00` Local-Ollama Verification & Live Sentry Inventory

### 1.1 Runtime Environment Variables (Doppler / Shell Only — Never Commit)

Inject these at runtime via Doppler (`factorylm/stg` or `factorylm/dev`) or your current shell session only. Do **not** set `SENTRY_TRACES_SAMPLE_RATE=1.0` on noisy production background cron runners.

```bash
export SENTRY_DSN="<inject-from-doppler-never-commit>"
export SENTRY_ENVIRONMENT="sentry-demo-local-ollama"
export SENTRY_TRACES_SAMPLE_RATE="1.0"
export MIRA_SENTRY_METADATA_ONLY="1"
export SENTRY_RELEASE="$(git rev-parse --short HEAD)"
```

| Variable | Value | Purpose |
| :--- | :--- | :--- |
| `SENTRY_DSN` | Staging Python project DSN (`$0` Developer plan, via Doppler) | Enables live Sentry ingest (unset = zero egress) |
| `SENTRY_ENVIRONMENT` | `sentry-demo-local-ollama` | Keeps local-Ollama demo traces isolated from production |
| `SENTRY_TRACES_SAMPLE_RATE` | `1.0` | Captures 100% of synthetic demo traces |
| `MIRA_SENTRY_METADATA_ONLY` | `1` | Enforces default-on metadata allowlist + 12-bucket SDK 3.1.0 lockdown |

### 1.2 Reproducible `$0.00` Local-Ollama Execution Sequence

Run all commands from the repository root (`MIRA/`) with local loopback Ollama (`http://127.0.0.1:11434`, `qwen3:1.7b`):

1. **Step 1 — `$0.00` Offline Reproducible Local-Ollama Run (Loopback-Only Sockets + Wire-Envelope Audit)**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3
   ```
   - **Verify:** Exits `0`, fences outbound sockets strictly to `127.0.0.1` / `localhost` / `::1`, audits serialized Sentry envelopes in memory (`0` leaked canaries, `0` disallowed keys), and prints separate output-token and total-token deltas.

2. **Step 2 — `$0.00` Live Sentry.io 1-Trace Smoke Check**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --smoke-one --confirm-live
   ```
   - **Verify:** Exits `0`, flushes a single verified allowlisted After trace (including distributed `mira-mcp` child span and keyed HMAC `conv:...` conversation ID) directly to `cranesync/mira-agent`.

3. **Step 3 — `$0.00` Live Sentry.io 3-Trial Paired Before/After Capture**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --trials 3 --confirm-live
   ```
   - **Verify:** Exits `0`, runs 3 paired trials against real local `qwen3:1.7b` (`max_tokens=256` held identical), real PowerFlex 525 OEM SQLite FTS5 (`520-UM001O-EN-E, p. 161`), real deterministic `hazard_banner()` LOTO interlock, and real loopback `mira-mcp` Starlette server (`0.39 ms` distributed child span).

### 1.3 Verified Authentic `$0.00` Live Local-Ollama Metrics (`cranesync/mira-agent`)

Synthetic bench prompt: `SYNTH-VFD-00` (Allen-Bradley PowerFlex 525) tripped on **Fault F004 (UnderVoltage)** with 480 V connected. `max_tokens=256` is held identical between Before (`thinking` ON) and After (`reasoning_effort="none"`), matching MIRA's real tight-cap call site in `engine.py`.

| Metric (3 Paired Live Trials, Median) | Before (`thinking` ON, `max_tokens=256`) | After (`reasoning_effort="none"`, `max_tokens=256`) | Verified Delta |
| :--- | :---: | :---: | :---: |
| **Output tokens** | `256` (hit cap) | `86` | **`-66.4%`** |
| **Total tokens** (`input + output`) | `684` (`428 + 256`) | `520` (`434 + 86`) | **`-24.0%`** |
| **Wall-clock latency** | `3,766.2 ms` | `1,602.1 ms` | **`-57.5%`** |
| **Trial 3 live Sentry trace duration** | `3,734.3 ms` (`9d985225...`, `7` spans) | `1,350.6 ms` (`a3af7b55...`, `7` spans) | **`-63.8%` (`2.76x` faster)** |
| **Complete, OEM-grounded & NFPA 70E safety-verified answers** | **`0/3`** (`finish_reason="length"`, `reasoning_burn=true`, `truncated=true`) | **`3/3`** (`finish_reason="stop"`, `520-UM001O-EN-E, p. 161`, 3-min DC bus discharge + `0V DC` meter check) | **`0/3 -> 3/3`** |
| **Distributed `mira-mcp` trace link** | Linked (`0.39 ms` child span, same `trace_id`) | Linked (`0.39 ms` child span, same `trace_id`) | **100% linked** |
| **3-Point Raw-Span Privacy Audit (5 live spans)** | `0` leaked canaries · `0` disallowed keys | `0` leaked canaries · `0` disallowed keys · `firstInput=null` · `lastOutput=null` · `user=null` | **Zero PII / plant-data egress** |
| **API Spend** | `$0.00` | `$0.00` | **`$0.00` (`totalCost=0`)** |

### 1.4 Verified Live Sentry IDs (`cranesync/mira-agent`, Project ID `4512663012179968`)

- **Open Issues:** `0` unresolved (`sentry issue list cranesync/mira-agent` -> `No issues found.`).
- **Before Traces (`environment:sentry-demo-local-ollama` — `reasoning_burn=true`, `truncated=true`, `finish_reason="length"`, `684` total tokens):**
  - Trial 1: `37499c39d6c848f0aa53fcf340099ff3`
  - Trial 2: `f7a7f2a030bd40a88cd135415a65ed34` (`conv:36e6761308c36e6e`)
  - Trial 3 *(recommended primary Before screenshot)*: `9d985225706c450ba8fe84eb96110db1` (`conv:ce783a959ce9e25a`, `3,734.3 ms`, `7` spans, `684` tokens)
- **After Traces (`environment:sentry-demo-local-ollama` — `finish_reason="stop"`, zero `reasoning_burn`, `520` total tokens):**
  - Trial 1: `a49f72addf124f178a4c1d6735d5baba` (`conv:0b3f92f3cb63eb89`)
  - Trial 2: `efd64026d86645c1abe71033af829a09`
  - Trial 3 *(recommended primary After screenshot)*: `a3af7b55dae640498bfac120527ace30` (`conv:639a2b5b6da9d423`, `1,350.6 ms`, `7` spans, `520` tokens)
  - Smoke trace: `7988817817d449baad07185139e8cc35`

### 1.5 3-Point Raw-Span Privacy Check (Mandatory Before Screenshots)

Click any span inside **Explore → Traces → AI Spans**, open its **Span Attributes / Raw JSON** drawer, and confirm all three checks pass with **zero exceptions**:

- [ ] **Check 1 — Zero Prompts or Assistant Replies:** `gen_ai.input.messages`, `gen_ai.output.messages`, and `gen_ai.system_instructions` are completely absent (`firstInput=null`, `lastOutput=null`, `user=null`).
- [ ] **Check 2 — Zero Tool Inputs, Tool Outputs, or Work Orders:** `gen_ai.tool.input`, `gen_ai.tool.output`, and `error.message` are completely absent — no CMMS work orders, PLC tag payloads, or raw exception bodies left the VM.
- [ ] **Check 3 — Zero Plant Identifiers, Host Metadata, or Secrets:** `mira.equipment_id`, `mira.manufacturer`, `mira.model_number`, `mira.fault_code`, `mira.tenant_id`, `server.address`, `process.command_args`, and all 7 synthetic privacy canaries (`SYNTH-VFD-00`, `520-UM001O-EN-E`, `+15558675309`, `synth.operator@example.invalid`, `10.44.88.19`, `SN-SYNTH-99441`, and synthetic Doppler token) are absent from span attributes, tags, breadcrumbs, and envelope headers.

---

## 2. Active Sentry Span Metric Alerts & 5-Tab Capture Setup

### 2.1 Live Sentry Span Metric Alert Rules (`cranesync/mira-agent`, Verified via Sentry CLI)

| Alert ID | Rule Name | Status | Environment | Dataset / Window | Exact Live Query | Thresholds |
| :---: | :--- | :---: | :--- | :--- | :--- | :--- |
| **`11391538`** | `MIRA — Inference Reasoning-Burn Token Waste` | Active (`status: 0`) | `sentry-demo-local-ollama` | `spans` / `5 min` / `count()` | `span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)` | Warning `> 0` · Critical `> 1` · Resolve `<= 0` |
| **`11391537`** | `MIRA — Degraded or Failing MCP / RAG Tool` | Active (`status: 0`) | `staging` | `spans` / `5 min` / `count()` | `span.op:gen_ai.execute_tool (mira.tool.status:degraded OR span.status:internal_error OR span.status:unknown_error)` | Warning `> 0` · Critical `> 2` · Resolve `<= 0` |

> **Optional UI polish:** Both active rules currently have `actions: []`. Attach a Slack or owner-email notification action in the Sentry UI before capturing Screenshot 6 if you want alert delivery wired visually.

### 2.2 Pre-Recording & Pre-Screenshot OPSEC Checklist (Mandatory)

- [ ] Close all Doppler, `.env`, terminal secret-export, SSH, and internal admin tabs; clear terminal scrollback (`clear`) so zero `SENTRY_DSN`, API keys, or tokens are visible.
- [ ] Turn Do Not Disturb ON and hide browser bookmarks containing any private client names, emails, or internal IP addresses.
- [ ] Scope Sentry top bar to project **`mira-agent`** and environment **`sentry-demo-local-ollama`** (except Tab 5 Alerts, where showing all environments displays both `11391538` and `11391537`).
- [ ] Visually inspect every screenshot and frame for zero DSNs, zero internal hostnames/IPs, and zero customer PII/secrets before uploading.

### 2.3 5 Browser Tabs to Pre-Open (Left to Right)

| Tab | View | Exact Direct URL |
| :---: | :--- | :--- |
| **Tab 1** | **AI Agents Dashboard** (`Overview` / `Models` / `Tools`) | `https://cranesync.sentry.io/insights/ai/agents/?project=4512663012179968&environment=sentry-demo-local-ollama` |
| **Tab 2** | **Before Trace Waterfall** (`9d985225...`, `3,734.3 ms`, `684` tokens, `reasoning_burn=true`) | `https://cranesync.sentry.io/explore/traces/trace/9d985225706c450ba8fe84eb96110db1/?project=4512663012179968` |
| **Tab 3** | **After Trace Waterfall** (`a3af7b55...`, `1,350.6 ms`, `520` tokens, `finish_reason=stop`) | `https://cranesync.sentry.io/explore/traces/trace/a3af7b55dae640498bfac120527ace30/?project=4512663012179968` |
| **Tab 4** | **AI Conversations** (`conv:639a2b5b6da9d423` + list view) | `https://cranesync.sentry.io/explore/agents/conversations/conv%3A639a2b5b6da9d423/?project=4512663012179968` |
| **Tab 5** | **Alerts** (`11391538` Reasoning-Burn + `11391537` Degraded MCP/RAG Tool) | `https://cranesync.sentry.io/alerts/rules/?project=4512663012179968` |

### 2.4 6-Screenshot Capture Checklist (Matches `[INSERT SCREENSHOT 1–6]` in §4)

| # | Filename Suggestion | Tab | Exactly What to Frame |
| :---: | :--- | :---: | :--- |
| **1** | `01-ai-agents-dashboard.png` | Tab 1 | **AI Agents Dashboard** (`mira-agent`, `environment:sentry-demo-local-ollama`) showing `mira-supervisor` invocations, `qwen3:1.7b` model breakdown, and `rag_oem_retrieval` tool stats. |
| **2** | `02-before-trace-waterfall.png` | Tab 2 | **Before Trace (`9d985225706c450ba8fe84eb96110db1`)** expanded to show `gen_ai.invoke_agent` (`3,734.3 ms`), `gen_ai.chat` hitting `256` output tokens (`684` total) with `mira.inference.reasoning_burn: true` / `mira.inference.truncated: true` / `finish_reason: length`, plus the distributed `mira-mcp` child span (`0.39 ms`) under the same `trace_id`. |
| **3** | `03-after-trace-waterfall.png` | Tab 3 | **After Trace (`a3af7b55dae640498bfac120527ace30`)** expanded to show `gen_ai.invoke_agent` (`1,350.6 ms`), `gen_ai.chat` dropping to `86` output tokens (`520` total, `-66.4%` output / `-24.0%` total) with `finish_reason: stop`, `reasoning_burn` absent/false, and the healthy distributed `mira-mcp` child span under the same `trace_id`. |
| **4** | `04-conversations-view.png` | Tab 4 | **Sentry Conversations** showing keyed HMAC-SHA256 `conv:...` IDs (`conv:639a2b5b6da9d423`, `conv:ce783a959ce9e25a`, `conv:0b3f92f3cb63eb89`), distinct `trace_id`s per request, `totalTokens: 520` vs `684`, `totalCost: $0`, and blank/null `firstInput` / `lastOutput` / `user`. |
| **5** | `05-raw-span-privacy-proof.png` | Tab 3 | Open the **Span Attributes / Raw JSON** drawer on any `gen_ai.invoke_agent` or `gen_ai.chat` span showing ONLY allowlisted metadata (`gen_ai.agent.name`, `gen_ai.conversation.id: conv:...`, `gen_ai.request.model`, `mira.safety_tier: DANGER`, token counts) — zero prompts, zero tool I/O, zero plant IPs/serials/emails. |
| **6** | `06-sentry-metric-alerts.png` | Tab 5 | **Alerts → Alert Rules** showing both active Span Metric Alerts: **`11391538`** (`MIRA — Inference Reasoning-Burn Token Waste`) and **`11391537`** (`MIRA — Degraded or Failing MCP / RAG Tool`). |

---

## 3. 2:30 Demo Recording Script

**Target runtime:** `2:30` (150 seconds — squarely inside the 2–3 minute challenge window).
**Voice:** Plainspoken, zero-hype PLC/controls technician & maintenance-engineer tone.

| Timestamp | Tab / Visual | Spoken Script / Key Callouts |
| :---: | :--- | :--- |
| **`0:00–0:25`**<br>*The Silent Failure Problem on the Plant Floor* | **Tab 1** (AI Agents Dashboard) or quick architecture flow (`Telegram / FastAPI -> Supervisor -> InferenceRouter -> mira-mcp`) | "When a 480-volt PowerFlex 525 VFD trips on Fault F004 at 2 a.m., unplanned downtime can run twenty grand an hour. In industrial AI, the failure that burns you isn't an HTTP 500 — it's an HTTP 200 that silently goes sideways. A reasoning model burns through its entire 256-token budget thinking to itself and cuts off the answer before it ever gets to the lockout/tagout steps, or an MCP manual lookup degrades quietly in the background. Standard API logs call that a 200 OK. We wired **Sentry Agent Tracing** straight into MIRA to catch both." |
| **`0:25–1:05`**<br>*AI Agents Dashboard & Before Trace (`9d985225...`)* | **Tab 1** (`mira-supervisor`, `qwen3:1.7b`, `rag_oem_retrieval`), then switch to **Tab 2** (Before trace `9d985225706c450ba8fe84eb96110db1`) | "Here's MIRA running live in Sentry's **AI Agents Dashboard** — zero cloud spend, running open-weight `qwen3:1.7b` locally on loopback Ollama, pulling real PowerFlex 525 fault guidance from our local OEM SQLite FTS5 pack over our standalone `mira-mcp` server. Clicking into the **Before** trace waterfall (`9d985225...`), you see the silent failure right away. Holding `max_tokens` fixed at 256 with reasoning enabled, the model hits `finish_reason: length` at **256 output tokens** — **684 total tokens** and **3.73 seconds** — and Sentry flags `mira.inference.reasoning_burn: true` and `mira.inference.truncated: true`. Across three paired trials, **zero out of three** Before answers passed our completeness, OEM-citation, and NFPA 70E safety checks. And right underneath, our real `mira-mcp` child span (`0.39 ms`) is linked under the exact same `trace_id` via `sentry-trace` and `baggage` headers." |
| **`1:05–1:50`**<br>*After Trace (`a3af7b55...`), Verified Delta & Conversations* | Switch to **Tab 3** (After trace `a3af7b55dae640498bfac120527ace30`), then switch to **Tab 4** (Conversations view `conv:639a2b5b6da9d423`) | "Now flip to the **After** trace (`a3af7b55...`) — exact same F004 prompt, exact same `max_tokens=256`, exact same local model and OEM pack, only setting `reasoning_effort=none` for this tight-cap diagnostic step. Median output tokens drop from **256 down to 86 — a 66.4% reduction**. Total tokens drop from **684 to 520 (-24.0%)**. Median wall-clock latency drops from **3.77 seconds down to 1.60 seconds (-57.5%)**, and this Trial 3 trace finishes in **1.35 seconds**. More importantly, verified answers jump from **0 out of 3 to 3 out of 3** — every reply finishes cleanly with `finish_reason: stop`, cites Rockwell manual `520-UM001O-EN-E` page 161, and includes the 3-minute DC bus capacitor discharge wait and `0V DC` meter check. Over in **Sentry Conversations**, each turn gets a keyed HMAC-SHA256 `conv:` ID with per-request `isolation_scope()` so sequential requests never bleed `trace_id`s." |
| **`1:50–2:30`**<br>*Metadata-Only Privacy Proof & Live Span Alerts* | Switch back to **Tab 3 → Span Attributes / Raw JSON drawer**, then switch to **Tab 5** (Alerts page showing `11391538` and `11391537`) | "One hard rule in manufacturing: plant prompts, work orders, IPs, and serial numbers cannot leave the building. We didn't rely on regex alone — we built a default-on metadata-only allowlist (`MIRA_SENTRY_METADATA_ONLY=1`), locked down all 12 Sentry SDK 3.1.0 `data_collection` buckets, and added a fail-closed scrubbing transport. Looking straight at the raw span JSON in Sentry: `firstInput` is null, `lastOutput` is null, `user` is null, zero tool inputs or outputs, and **zero** canary leaks across our wire-envelope audit. Finally, two active Sentry Span Metric Alert rules watch `mira.inference.reasoning_burn:true` / `truncated:true` and degraded `gen_ai.execute_tool` spans so on-call engineers catch silent regressions in under five minutes. Everything is merged in `v3.505.1` and reproducible at `$0.00`. Thanks for watching." |

---

## 4. Copy-Paste-Ready DEV `#sentrychallenge` Submission Post

> **Publishing checklist:** Copy the markdown below into DEV.to, replace `[INSERT VIDEO EMBED]` and `[INSERT SCREENSHOT 1–6]` with OPSEC-checked captures from §2, flip `published: false` -> `true`, and record the published URL in Linear `CRA-309`.

```markdown
---
title: "Catching Silent Industrial AI Failures in MIRA with Sentry Agent Tracing (-66.4% Output Tokens, 0/3 -> 3/3 Safety-Verified Replies, Zero Plant Data Leaks)"
published: false
tags: sentrychallenge, ai, python, observability
---

*This is a submission for the [DEV × Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

## What I Built

**MIRA** (FactoryLM's industrial maintenance AI assistant) helps plant technicians troubleshoot 480 V VFDs, PLC faults, electrical prints, and lockout/tagout (LOTO) safety steps across Telegram, FastAPI (`mira-pipeline`), and a standalone FastMCP equipment-tool server (`mira-mcp`).

On a factory floor, the worst AI bugs rarely throw an HTTP 500:
1. **Silent reasoning-budget burn:** A reasoning model spends its entire tight `max_tokens` budget inside hidden chain-of-thought, returning an HTTP 200 with `finish_reason="length"` that truncates the reply before the OEM fault procedure or NFPA 70E safety checks finish.
2. **Silent MCP tool degradation:** A standalone equipment/OEM manual tool fails or degrades quietly while the outer chat endpoint still returns 200 OK — leaving the technician with ungrounded advice.
3. **Industrial OPSEC constraints:** Most factories will never ship raw operator prompts, CMMS work orders, IP addresses, or equipment serial numbers to a cloud APM.

I instrumented MIRA end-to-end with **Sentry Agent Tracing** (`sentry-sdk` v3.1.0, zero-egress by default when `SENTRY_DSN` is unset) across six merged PRs in `Mikecranesync/MIRA` — [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632), [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634), [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669), [`#6670`](https://github.com/Mikecranesync/MIRA/pull/6670), and [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689) (**39/39 CI checks green**, shipped in release **`v3.505.1`**) — paired with a strict default-on **metadata-only privacy allowlist** (`MIRA_SENTRY_METADATA_ONLY=1`) and a reproducible **`$0.00` local-Ollama Before/After benchmark** using real OEM manuals and real distributed MCP tracing.

## Demo

- **2–3 Minute Walkthrough Video:**

[INSERT VIDEO EMBED]

- **Live Sentry AI Agents Dashboard (`cranesync/mira-agent`, `environment:sentry-demo-local-ollama`):**

[INSERT SCREENSHOT 1: Sentry AI Agents Dashboard showing mira-supervisor invocations, qwen3:1.7b model metrics, and rag_oem_retrieval tool stats]

## How I Set Up Sentry Agent Tracing

MIRA does not use LLM wrapper frameworks (no LangChain or n8n by architecture constraint), so I built thin, crash-safe instrumentation directly on `sentry-sdk` v3.1.0 emitting standard `gen_ai.*` spans:

1. **Agent orchestration (`gen_ai.invoke_agent`) — [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632):**
   - Wraps MIRA's `Supervisor` (`mira-supervisor`) and attaches a keyed HMAC-SHA256 conversation pseudonym (`gen_ai.conversation.id: conv:<hmac>`) via `sentry_sdk.ai.set_conversation_id()` so multi-turn sessions link in **Sentry Conversations** without ever exporting raw phone numbers, usernames, or unsalted hashes.
2. **Model calls & reasoning-burn detection (`gen_ai.chat`) — [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689):**
   - Instruments every provider attempt in `InferenceRouter` (`mira-bots/shared/inference/router.py`) with `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.*` token counters, and custom reliability tags: `mira.inference.reasoning_burn`, `mira.inference.truncated`, `mira.inference.empty_reply`, `mira.inference.quota_exhausted`, and `mira.inference.cascade_attempt`.
   - Hardened `InferenceRouter` to fast-fail permanent HTTP 429 quota errors (`0.0s` sleep, `0` retries), detect partial reasoning truncation across `message.reasoning`, `reasoning_content`, `<think>`, and OpenAI `completion_tokens_details.reasoning_tokens`, and reject truncated stubs instead of serving cut-off electrical advice.
3. **Distributed MCP tool tracing (`gen_ai.execute_tool`) — [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689):**
   - Instruments safety/RAG tools plus standalone `mira-mcp` Starlette tools (`@wrap_mcp_tool` / `SentryTraceMiddleware`), propagating `sentry-trace` and `baggage` headers **only** to strictly anchored trusted-origin regexes (rejecting host-confusion bypasses like `https://localhost.evil.com/`, `https://127.0.0.1.nip.io/`, or `https://mira-mcp.evil.com/`).
   - Added an unconditional CI guard (`mira-mcp/tests/test_sentry_mcp_native_integration.py`) running in an isolated `mcp>=2.0,<3` venv on every PR to verify native `MCPIntegration()` registration and zero wire leaks.
4. **Defense-in-depth industrial OPSEC (`MIRA_SENTRY_METADATA_ONLY=1`) — [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689):**
   - Locks down all **12 Sentry SDK 3.1.0 `data_collection` buckets** while preserving streaming-span structural keys.
   - Enforces a strict metadata allowlist in `before_send_span` and `before_send` plus a fail-closed `_ScrubbingTransport` / `_ScrubbingHttpTransport` that scrubs `envelope.headers["trace"]["transaction"]`, `user_id`, URL credentials/queries, emails, IPs, serials, `abs_path`, and secret token families before bytes leave the host — returning a fresh redacted skeleton on callback error rather than failing open.
   - Wraps every inbound request in `sentry_sdk.isolation_scope()` so sequential requests always generate distinct `trace_id`s.

## Authentic `$0.00` Performance & Safety Analysis (Before vs. After)

Rather than using mocked LLM savings, I ran **3 paired live trials** at **`$0.00` spend** against a real local open-weight model (`qwen3:1.7b` on loopback Ollama `127.0.0.1:11434`), a real PowerFlex 525 OEM SQLite FTS5 manual pack (`520-UM001O-EN-E, p. 161`), MIRA's real deterministic `hazard_banner()` LOTO interlock, and a real loopback `mira-mcp` Starlette server.

The test prompt used a synthetic bench asset (`SYNTH-VFD-00`, Allen-Bradley PowerFlex 525 tripped on **Fault F004 UnderVoltage** with 480 V connected) while holding **`max_tokens=256` identical** between Before and After — changing only `reasoning_effort` (default thinking ON vs. `"none"`):

| Metric (3 Paired Live Trials, Median) | Before (`thinking` ON, `max_tokens=256`) | After (`reasoning_effort="none"`, `max_tokens=256`) | Verified Delta |
| :--- | :---: | :---: | :---: |
| **Output tokens** | `256` (capped / truncated) | `86` | **`-66.4%`** |
| **Total tokens (`input + output`)** | `684` (`428 + 256`) | `520` (`434 + 86`) | **`-24.0%`** |
| **Wall-clock latency** | `3,766.2 ms` | `1,602.1 ms` | **`-57.5%`** |
| **Complete, OEM-grounded & NFPA 70E safety-verified replies** | **`0/3`** (`finish_reason="length"`, `reasoning_burn=true`) | **`3/3`** (`finish_reason="stop"`, `520-UM001O-EN-E, p. 161`) | **`0/3 -> 3/3`** |
| **Distributed `mira-mcp` child span** | Linked (`0.39 ms`, same `trace_id`) | Linked (`0.39 ms`, same `trace_id`) | **100% linked** |
| **Live wire privacy audit (5 raw spans)** | `0` leaked canaries · `0` disallowed keys | `0` leaked canaries · `0` disallowed keys · `firstInput=null` · `lastOutput=null` · `user=null` | **Zero plant-data egress** |
| **Total API spend** | `$0.00` | `$0.00` | **`$0.00`** |

## What Went Wrong — And How Sentry Traces Caught It

### 1. The Silent `reasoning_burn` Truncation Bug (`Before` Trace `9d985225706c450ba8fe84eb96110db1`)
In the **Before** waterfall (`3,734.3 ms`, `7` spans, `684` total tokens), the outer request returned HTTP 200 and the distributed `mira-mcp` OEM lookup succeeded in `0.39 ms` — yet **0 out of 3** Before responses were safe to show a technician. Sentry's `gen_ai.chat` span attributes caught the root cause immediately: `mira.inference.reasoning_burn: true`, `mira.inference.truncated: true`, `finish_reason: length`, with all `256` output tokens consumed before the answer could finish citing the Rockwell manual or DC bus discharge verification.

[INSERT SCREENSHOT 2: Before Trace Waterfall 9d985225706c450ba8fe84eb96110db1 showing 3,734.3 ms duration, 684 tokens, reasoning_burn/truncated attributes, and linked 0.39 ms mira-mcp child span]

### 2. The Fix Verified in Sentry (`After` Trace `a3af7b55dae640498bfac120527ace30`)
Disabling unbudgeted reasoning (`reasoning_effort="none"`) on tight-cap diagnostic steps and rejecting truncated reasoning stubs in `InferenceRouter` fixed both efficiency and safety on the exact same `max_tokens=256` budget:
- Output tokens dropped **`256 -> 86` (`-66.4%`)**, total tokens dropped **`684 -> 520` (`-24.0%`)**, and median wall-clock latency dropped **`3,766.2 ms -> 1,602.1 ms` (`-57.5%`)** (Trial 3 trace `a3af7b55...` completed in **`1,350.6 ms`**).
- Every reply (`3/3`) passed `verify_maintenance_answer()` directly on the raw model output (not masked by wrappers): `finish_reason="stop"`, citing **Rockwell `520-UM001O-EN-E, p. 161`**, **3-minute DC bus capacitor discharge wait**, and **`0V DC` meter verification** across `DC+/DC-`.
- The distributed loopback `mira-mcp` tool span remained linked under the exact same `trace_id`.

[INSERT SCREENSHOT 3: After Trace Waterfall a3af7b55dae640498bfac120527ace30 showing 1,350.6 ms duration, 520 total / 86 output tokens, finish_reason=stop, and linked mira-mcp child span]

## Bonus: Multi-Turn Conversations, Zero-Leak Privacy Proof & Live Span Alerts

- **Keyed HMAC Conversations & Trace Isolation:** Every session gets a keyed HMAC-SHA256 `gen_ai.conversation.id` (`conv:639a2b5b6da9d423`, `conv:ce783a959ce9e25a`, `conv:0b3f92f3cb63eb89`) with per-request `isolation_scope()` so back-to-back turns never share a `trace_id` — while `firstInput`, `lastOutput`, and `user` stay `null` and `totalCost` stays `$0`.

[INSERT SCREENSHOT 4: Sentry Conversations view showing keyed HMAC conv:... IDs, distinct trace_ids, 520 vs 684 tokens, totalCost=$0, and null input/output/user]

- **Metadata-Only Privacy Proof (Raw Span JSON):** We embedded 7 synthetic privacy canaries (`SYNTH-VFD-00`, `520-UM001O-EN-E`, `+15558675309`, `synth.operator@example.invalid`, `10.44.88.19`, `SN-SYNTH-99441`, and a synthetic Doppler token) in the test harness and audited both offline wire envelopes and 5 live ingested Sentry spans: **`0` leaked canaries** and **`0` disallowed keys**.

[INSERT SCREENSHOT 5: Raw Span Attributes / JSON drawer in Sentry showing allowlisted metadata only — zero prompts, zero tool I/O, zero plant IPs/serials/emails]

- **Two Live Sentry Span Metric Alerts (`cranesync/mira-agent`):**
  1. **`MIRA — Inference Reasoning-Burn Token Waste` (Alert ID `11391538`, `5m` window, `count()`):**
     ```text
     span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)
     ```
  2. **`MIRA — Degraded or Failing MCP / RAG Tool` (Alert ID `11391537`, `5m` window, `count()`):**
     ```text
     span.op:gen_ai.execute_tool (mira.tool.status:degraded OR span.status:internal_error OR span.status:unknown_error)
     ```

[INSERT SCREENSHOT 6: Sentry Alerts page showing active Span Metric Alert Rules 11391538 and 11391537]

## Reproducible `$0.00` Verification

Anyone can reproduce the exact local-Ollama Before/After comparison and byte-for-byte wire-envelope privacy audit locally with zero cloud API spend (all sockets fenced to `127.0.0.1` in offline mode):

```bash
# 1. Offline $0.00 local-Ollama Before/After + in-memory wire-envelope privacy audit
python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3

# 2. Live Sentry.io 1-trace smoke check (set SENTRY_DSN via Doppler/shell; never commit)
MIRA_SENTRY_METADATA_ONLY=1 python -m tools.sentry_demo.run_demo \
  --mode live --local-ollama --smoke-one --confirm-live

# 3. Live Sentry.io 3-trial paired Before/After capture ($0.00 LLM spend)
MIRA_SENTRY_METADATA_ONLY=1 python -m tools.sentry_demo.run_demo \
  --mode live --local-ollama --trials 3 --confirm-live
```

## Key Takeaways

1. **HTTP 200 hides the most dangerous AI failures on a plant floor.** Without `gen_ai.chat` spans tracking `finish_reason`, `mira.inference.reasoning_burn`, and `mira.inference.truncated`, a 256-token reasoning cutoff looks identical to a complete safety-verified answer in conventional logs.
2. **You don't have to trade industrial OPSEC for AI observability.** Locking down all 12 Sentry SDK 3.1.0 `data_collection` buckets, enforcing a strict metadata allowlist (`MIRA_SENTRY_METADATA_ONLY=1`), and scrubbing envelopes fail-closed still gives you Sentry's full AI Agents Dashboard, distributed MCP trace waterfalls, Conversations grouping, and span-based regression alerts — with **zero** prompts or plant identifiers leaving the host.
3. **Measure real local runs and grade the raw model reply, not the wrapper.** Testing against real local `qwen3:1.7b` + real OEM SQLite FTS5 + loopback `mira-mcp` under an identical `max_tokens=256` budget proved both the efficiency win (`-66.4%` output tokens, `-57.5%` wall-clock latency) and the safety win (`0/3 -> 3/3` complete OEM + NFPA 70E answers).
```
