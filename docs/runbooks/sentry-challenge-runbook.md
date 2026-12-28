# MIRA × Sentry Agent Tracing — Challenge Runbook & Submission Kit

> **Scope & Guardrails**
> - **Merged 6-PR stack (live at `v3.505.1` / `a3f412588`):** [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630) (core zero-egress helper + PII scrubber), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632) (Supervisor, `InferenceRouter`, `RAGWorker`, Telegram & FastAPI Pipeline instrumentation), [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634) (`mira-mcp` tool monitoring & `sentry-trace`/`baggage` propagation), [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669) (default-on `MIRA_SENTRY_METADATA_ONLY=1` allowlist & per-request `isolation_scope()`), [`#6670`](https://github.com/Mikecranesync/MIRA/pull/6670) (Before/After demo harness & runbook), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689) (SDK 3.1.0 12-bucket `data_collection` lockdown, keyed HMAC-SHA256 pseudonyms, anchored trusted-origin regexes, fail-closed `_ScrubbingTransport`, unconditional `mcp>=2.0` native `MCPIntegration` CI guard, `InferenceRouter` 429 fast-fail + truncation guard, and `$0.00` local-Ollama demo — `39/39` CI green).
> - **Zero-egress default:** When `SENTRY_DSN` is unset, `MIRA_SENTRY_ENABLED=0`, or `MIRA_OFFLINE_ONLY=1`, Sentry Agent Tracing is a complete no-op.
> - **Truthfulness & spend boundary:** **`$0.00` spend**, **zero mocked LLM savings**, **zero customer data**. Every metric, trace ID, conversation ID, and monitor ID below matches live `cranesync/mira-agent` (`environment:sentry-demo-local-ollama`) and the 6 cleaned screenshots.
> - **Isolation:** `mira-voice-agent` is 100% untouched. Never commit `SENTRY_DSN`, API keys, or `.env` files.
> - **Challenge deadline:** DEV × Sentry Agent Tracing Challenge — **Sunday, Dec 27, 2026 11:59 PM PST** (Monday, Dec 28, 2026 2:59 AM ET).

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
   - **Verify:** Exits `0`, fences outbound sockets strictly to `127.0.0.1` / `localhost` / `::1`, audits serialized Sentry envelopes in memory (`0` leaked synthetic canaries, `0` disallowed keys), and prints separate output-token and total-token deltas.

2. **Step 2 — `$0.00` Live Sentry.io 1-Trace Smoke Check**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --smoke-one --confirm-live
   ```
   - **Verify:** Exits `0`, flushes a single allowlisted After trace (including distributed `mira-mcp` child span and keyed HMAC `conv:...` conversation ID) directly to `cranesync/mira-agent`.

3. **Step 3 — `$0.00` Live Sentry.io 3-Trial Paired Before/After Capture**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --trials 3 --confirm-live
   ```
   - **Verify:** Exits `0`, runs 3 paired trials against real local `qwen3:1.7b` (`max_tokens=256` held identical), real PowerFlex 525 OEM SQLite FTS5 (`520-UM001O-EN-E, p. 161`), real deterministic `hazard_banner()` LOTO banner, and real loopback `mira-mcp` Starlette server (`0.38–0.86 ms` distributed child span).

### 1.3 Verified Authentic `$0.00` Live Local-Ollama Metrics (`cranesync/mira-agent`, Dec 26 Run)

Synthetic bench prompt: `SYNTH-VFD-00` (Allen-Bradley PowerFlex 525) tripped on **Fault F004 (UnderVoltage)** with 480 V connected. `max_tokens=256` is held identical between Before (`thinking` ON) and After (`reasoning_effort="none"`), matching MIRA's tight-cap call site in `engine.py`.

| Metric (3 Paired Live Trials, Median) | Before (`thinking` ON, `max_tokens=256`) | After (`reasoning_effort="none"`, `max_tokens=256`) | Measured Delta |
| :--- | :---: | :---: | :---: |
| **Output tokens** | `256` (hit cap) | `86` | **`-66.4%`** |
| **Total tokens** (`input + output`) | `684` (`428 + 256`) | `520` (`434 + 86`) | **`-24.0%`** |
| **Root trace duration (median)** | `3,765.1 ms` *(3,734–4,125 ms)* | `1,601.5 ms` *(1,351–1,615 ms)* | **`-57.5%`** |
| **Trial 3 waterfall shown in Screenshots 02–03** | `3.73 s` (`9d985225...`, `7` spans) | `1.35 s` (`a3af7b55...`, `7` spans) | **`-63.8%` (`2.76x` faster)** |
| **Local OEM SQLite tool (`rag_oem_retrieval`)** | `1.31 ms` *(0.44–1.61 ms)* | `1.69 ms` *(0.36–2.30 ms)* | Real local FTS5 I/O |
| **Distributed `mira-mcp` tool (`mcp.lookup_oem_fault_guidance`)** | `0.78 ms` *(0.39–0.84 ms)* | `0.79 ms` *(0.38–0.86 ms)* | Same `trace_id` across HTTP |
| **Complete F004 OEM-cited replies passing 9-check gate + human review** | **`0/3`** (`finish_reason="length"`, `reasoning_burn=true`, `truncated=true`) | **`3/3`** (`finish_reason="stop"`, Rockwell `520-UM001O-EN-E, p. 161`, 3-min DC bus wait + `0V DC` meter check) | **`0/3 -> 3/3`** *(for this synthetic F004 test case)* |
| **Audited synthetic canary leaks (`52,335` exported live bytes + wire tests)** | `0` leaks · `0` disallowed keys | `0` leaks · `0` disallowed keys | Verified across 7 synthetic canaries |
| **Actual inference API spend** | `$0.00` | `$0.00` | **`$0.00`** *(local Ollama; Conversations UI shows `No data to plot`)* |

### 1.4 Verified Live Sentry IDs (`cranesync/mira-agent`, Project ID `4512663012179968`)

- **Open Issues:** `0` unresolved (`sentry issue list cranesync/mira-agent` -> `No issues found.`).
- **Before Traces (`environment:sentry-demo-local-ollama` — `reasoning_burn=true`, `truncated=true`, `finish_reason="length"`, `684` total tokens):**
  - Trial 1: `37499c39d6c848f0aa53fcf340099ff3` (`4,124.8 ms`, RAG `0.44 ms`, MCP `0.39 ms`)
  - Trial 2: `f7a7f2a030bd40a88cd135415a65ed34` (`conv:36e6761308c36e6e`, `3,765.1 ms`, RAG `1.61 ms`, MCP `0.84 ms`)
  - Trial 3 *(Screenshot 02)*: `9d985225706c450ba8fe84eb96110db1` (`conv:ce783a959ce9e25a`, `3,734.3 ms`, `7` spans, RAG `1.31 ms`, MCP `0.78 ms`, `684` tokens)
- **After Traces (`environment:sentry-demo-local-ollama` — `finish_reason="stop"`, zero `reasoning_burn`, `520` total tokens):**
  - Trial 1: `efd64026d86645c1abe71033af829a09` (`1,601.5 ms`, RAG `0.36 ms`, MCP `0.38 ms`)
  - Trial 2: `a49f72addf124f178a4c1d6735d5baba` (`conv:0b3f92f3cb63eb89`, `1,614.6 ms`, RAG `2.30 ms`, MCP `0.79 ms`)
  - Trial 3 *(Screenshots 03 & 05)*: `a3af7b55dae640498bfac120527ace30` (`conv:639a2b5b6da9d423`, `1,350.6 ms`, `7` spans, RAG `1.69 ms`, MCP `0.86 ms`, `520` tokens)
  - Smoke trace: `7988817817d449baad07185139e8cc35` (`1,720.4 ms`, RAG `0.59 ms`, MCP `0.35 ms`)

### 1.5 Wire-Level & UI Privacy Audit Checklist (Mandatory Before Publishing)

- [ ] **Check 1 — Automated Serialized Wire Audit:** Offline unit tests (`test_sentry_hardening_and_router.py`, `test_sentry_mcp_privacy_and_scope.py`, `test_sentry_mcp_native_integration.py`) inspect raw `envelope.serialize()` bytes and confirm `0` leaks of synthetic prompts, tool inputs/outputs, emails, IPs, serials, or credentials and `0` disallowed span keys.
- [ ] **Check 2 — Live Exported Span Audit:** Export live spans via `sentry explore --dataset spans --json` (`52,335` bytes audited Dec 26) and confirm `0` occurrences of all 7 synthetic test canaries (`SYNTH-VFD-00`, `520-UM001O-EN-E`, `+15558675309`, `synth.operator@example.invalid`, `10.44.88.19`, `SN-SYNTH-99441`, and synthetic Doppler token) and `0` forbidden payload keys (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.input`, `gen_ai.tool.output`, `mira.equipment_id`, `mira.tenant_id`, `server.address`, `process.command_args`, `error.message`).
- [ ] **Check 3 — Visual Frame OPSEC Review:** Inspect every final screenshot and recorded video frame to verify zero DSNs, personal emails, avatars, private bookmarks, internal hostnames/IPs, or customer data are visible. *(Note: the Sentry UI Attributes view is a partial view complementing — not replacing — the wire-envelope and live-export audits above.)*

---

## 2. Active Sentry Span Metric Monitors & 5-Tab Capture Setup

### 2.1 Live Sentry Span Metric Monitors (`cranesync/mira-agent`, Verified via Sentry CLI)

| Monitor ID | Rule Name | Status | Environment | Dataset / Window | Exact Live Query | Thresholds & Delivery Scope |
| :---: | :--- | :---: | :--- | :--- | :--- | :--- |
| **`11391538`** | `MIRA — Inference Reasoning-Burn Token Waste` | Active (`status: 0`, fired Critical `1 alert` in Screenshot 06) | `sentry-demo-local-ollama` | `spans` / `5 min` / `count()` | `span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)` | Warning `> 0` · Critical `> 1` · Resolve `<= 0` · *Delivery workflows (`actions: []`) unconnected/optional* |
| **`11391537`** | `MIRA — Degraded or Failing MCP / RAG Tool` | Active (`status: 0`) | `staging` | `spans` / `5 min` / `count()` | `span.op:gen_ai.execute_tool (mira.tool.status:degraded OR span.status:internal_error OR span.status:unknown_error)` | Warning `> 0` · Critical `> 2` · Resolve `<= 0` · *Delivery workflows (`actions: []`) unconnected/optional* |

> **Honest scope note:** Do **not** claim automated external alert delivery unless Slack/email notification actions are wired and delivery-tested. Both monitors above are enabled (and `11391538` evaluated and fired a Critical alert in Sentry UI); external notification delivery wiring is optional when no delivery claim is made.

### 2.2 Pre-Recording & Pre-Screenshot OPSEC Checklist (Mandatory)

- [ ] Close all Doppler, `.env`, terminal secret-export, SSH, and internal admin tabs; clear terminal scrollback (`clear`) so zero `SENTRY_DSN`, API keys, or tokens are visible.
- [ ] Turn Do Not Disturb ON and hide browser bookmarks containing any private client names, emails, or internal IP addresses.
- [ ] Scope Sentry top bar to project **`mira-agent`** and environment **`sentry-demo-local-ollama`** (except Tab 5 Monitors, where showing `mira-agent` across environments displays both `11391538` and `11391537`).
- [ ] Visually inspect every screenshot and frame for zero DSNs, zero internal hostnames/IPs, zero pointer artifacts, and zero customer PII/secrets before uploading.

### 2.3 5 Browser Tabs to Pre-Open (Left to Right)

| Tab | View | Exact Direct URL |
| :---: | :--- | :--- |
| **Tab 1** | **AI Agents Dashboard** (`Overview` / `Models` / `Tools`) | `https://cranesync.sentry.io/insights/ai/agents/?project=4512663012179968&environment=sentry-demo-local-ollama` |
| **Tab 2** | **Before Trace Waterfall** (`9d985225...`, `3.73 s`, `684` tokens, `reasoning_burn=true`) | `https://cranesync.sentry.io/explore/traces/trace/9d985225706c450ba8fe84eb96110db1/?project=4512663012179968` |
| **Tab 3** | **After Trace Waterfall** (`a3af7b55...`, `1.35 s`, `520` tokens, `finish_reason=stop`) | `https://cranesync.sentry.io/explore/traces/trace/a3af7b55dae640498bfac120527ace30/?project=4512663012179968` |
| **Tab 4** | **AI Conversations** (`conv:639a2b5b6da9d423` + list view) | `https://cranesync.sentry.io/explore/agents/conversations/conv%3A639a2b5b6da9d423/?project=4512663012179968` |
| **Tab 5** | **Monitors** (`11391538` Reasoning-Burn + `11391537` Degraded MCP/RAG Tool) | `https://cranesync.sentry.io/alerts/rules/?project=4512663012179968` |

### 2.4 6 Final Cleaned Screenshots (`~/Documents/Skydive/`)

| # | Final Filename | Tab | Exactly What It Shows |
| :---: | :--- | :---: | :--- |
| **1** | `01-ai-agents-dashboard.png` | Tab 1 | **AI Agents Overview Dashboard** (`mira-agent`, `sentry-demo-local-ollama`) showing `14` `qwen3:1.7b` LLM calls (`8,264` tokens) and `28` tool calls (`14` `rag_oem_retrieval`, `14` `mcp.lookup_oem_fault_guidance`). |
| **2** | `02-before-trace-waterfall.png` | Tab 2 | **Before Trace (`9d985225706c450ba8fe84eb96110db1`)**: `3.73 s` root (`7` spans), `rag_oem_retrieval` (`1.31 ms`), distributed `mira-mcp` (`0.78 ms`), `gen_ai.chat` (`3.71 s`, `428 in + 256 out = 684 total`, `No input for this span`). |
| **3** | `03-after-trace-waterfall.png` | Tab 3 | **After Trace (`a3af7b55dae640498bfac120527ace30`)**: `1.35 s` root (`7` spans), `rag_oem_retrieval` (`1.69 ms`), distributed `mira-mcp` (`0.86 ms`), `gen_ai.chat` (`1.33 s`, `47% faster than avg`, `434 in + 86 out = 520 total`, `No input for this span`). |
| **4** | `04-conversations-view.png` | Tab 4 | **Sentry Conversations**: keyed HMAC `conv:...` IDs (`conv:639a2b5b6da9d423`, `conv:ce783a959ce9e25a`, `conv:0b3f92f3cb63eb89`), blank users (`—`), banner *"These conversations' inputs and outputs weren't captured"*, and `Estimated Cost: No data to plot` (local Ollama `$0.00` API spend). |
| **5** | `05-tool-span-attributes.png` | Tab 3 | **Tool Span Attributes (partial UI view)** on `a3af7b55...` → `execute_tool rag_oem_retrieval` (`1.690865 ms`), showing allowlisted structural metadata with no `gen_ai.tool.input` or `gen_ai.tool.output` (complementing the wire-envelope and live-export audits). |
| **6** | `06-sentry-monitors.png` | Tab 5 | **Monitors** showing `MIRA — Inference Reasoning-Burn Token Waste` (`11391538`, `sentry-demo-local-ollama`, visibly fired `Critical · 1 alert`) and `MIRA — Degraded or Failing MCP / RAG Tool` (`11391537`, `staging`). |

---

## 3. 2:30 Demo Recording Script (Shows Agent Running + Live Sentry Traces)

**Target runtime:** `2:30` (150 seconds — fits squarely in the 2–3 minute window).
**Voice:** Plainspoken, zero-hype PLC/controls technician & maintenance-engineer tone.
**Terminal command for Beat 1 (run live on camera at `$0.00`, zero secrets on screen):**
```bash
python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 1
```

| Timestamp | Tab / Visual | Spoken Script / Key Callouts |
| :---: | :--- | :--- |
| **`0:00–0:35`**<br>*Run the Agent Live on Camera* | **Clean Terminal in `~/MIRA`:** execute the 1-trial local-Ollama command above showing `TRUNCATED_REASONING_REJECTED` on Before (`256/256` output tokens, `finish_reason=length`) and the complete Rockwell `520-UM001` p. 161 F004 reply on After (`86` output tokens, `finish_reason=stop`, `$0.00`). | "When a 480-volt PowerFlex 525 VFD trips on Fault F004, the nastiest AI failure isn't an HTTP 500 — it's an HTTP 200 that silently cuts off the diagnosis. Watch MIRA run right now on local open-weight `qwen3:1.7b` at zero cloud cost against our synthetic F004 bench prompt, hitting our local PowerFlex 525 SQLite manual pack and standalone `mira-mcp` server. On the Before pass with thinking on and a 256-token cap, it burns every token thinking and gets rejected. On the After pass with `reasoning_effort=none`, it finishes cleanly in 86 output tokens citing Rockwell `520-UM001` page 161 and the 3-minute DC bus discharge wait." |
| **`0:35–1:15`**<br>*AI Agents Dashboard & Before Trace (`9d985225...`)* | **Tab 1** (`mira-supervisor`, `qwen3:1.7b`, `rag_oem_retrieval`, `mcp.lookup_oem_fault_guidance`), then **Tab 2** (Before trace `9d985225706c450ba8fe84eb96110db1`) | "Here are those live local runs in Sentry's **AI Agents Dashboard** — `qwen3:1.7b` model calls alongside our `rag_oem_retrieval` and `mcp.lookup_oem_fault_guidance` tool calls. Clicking into the **Before** trace waterfall (`9d985225...`): the full turn took **3.73 seconds**. Our SQLite manual lookup ran in `1.31 ms` and our distributed loopback `mira-mcp` call linked right underneath under the exact same `trace_id` in `0.78 ms`. Look at `gen_ai.chat`: `256` output tokens pinned the cap (`684` total) with `finish_reason: length`, and our router tagged `mira.inference.reasoning_burn: true` and `truncated: true`. Across three paired live trials, **0 out of 3** Before replies finished." |
| **`1:15–1:55`**<br>*After Trace (`a3af7b55...`) & Measured Improvements* | **Tab 3** (After trace `a3af7b55dae640498bfac120527ace30`) highlighting `1.35 s` root, `1.33 s` chat (`47% faster than avg`), `434 in + 86 out = 520 total`, `rag 1.69 ms`, `mcp 0.86 ms` | "Flip to the **After** trace (`a3af7b55...`) — exact same prompt, exact same `max_tokens=256`, only setting `reasoning_effort=none` after we proved Ollama ignores `/no_think` and `think: false`. Median output tokens drop **66.4%** (`256` down to `86`), total tokens drop **24.0%** (`684` down to `520`), median root duration drops **57.5%** (`3.77 s` down to `1.60 s`, and `1.35 s` on this trace), and complete OEM-cited F004 replies jump from **0/3 to 3/3** — while keeping the distributed `mira-mcp` span linked on the same `trace_id`." |
| **`1:55–2:30`**<br>*Metadata-Only Privacy & Active Monitors* | **Tab 4** (Conversations: `conv:...`, banner *"inputs and outputs weren't captured"*, `No data to plot` cost), flash **Tab 3 → Attributes**, then **Tab 5** (Monitors: `11391538` Critical alert + `11391537`) | "Plants will not ship raw prompts, IPs, or phone numbers to cloud telemetry. With `MIRA_SENTRY_METADATA_ONLY=1` and all 12 Sentry SDK 3.1.0 `data_collection` buckets locked down, Conversations still groups keyed HMAC `conv:` sessions while confirming zero inputs or outputs were captured — and our serialized wire tests plus a 52-kilobyte export of these live spans confirmed zero of our 7 synthetic privacy canaries leaked. Finally, our Reasoning-Burn Metric Monitor (`11391538`) evaluated these live Before spans and fired a Critical alert right here in Sentry. Everything is open in `Mikecranesync/MIRA` and reproducible at `$0.00`. Thanks for watching." |

---

## 4. Copy-Paste-Ready DEV `#sentrychallenge` Submission Post (Official Template)

> **Publishing checklist:** Copy the markdown below into DEV.to, upload the 6 clean PNGs from `~/Documents/Skydive/01-ai-agents-dashboard.png` .. `06-sentry-monitors.png`, embed the 2–3 min video, run one final visual OPSEC check, flip `published: false` -> `true` before **Dec 27, 2026 11:59 PM PST**, and save the published DEV URL in Linear `CRA-309`.

```markdown
---
title: "My Factory AI Cut Off a 480V Drive Diagnosis With HTTP 200 — Tracing Hidden Reasoning Starvation in Sentry With Metadata-Only Privacy"
published: false
tags: devchallenge, sentrychallenge, ai, observability
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

**MIRA** (FactoryLM's industrial maintenance AI assistant) helps plant maintenance and controls technicians troubleshoot 480 V variable frequency drives (VFDs), PLC faults, and electrical prints across Telegram, FastAPI (`mira-pipeline`), and a standalone FastMCP equipment-tool server (`mira-mcp`).

On a factory floor, the hardest AI failures rarely throw an HTTP 500:
1. **Silent reasoning-budget starvation:** Under a tight `max_tokens` cap, a reasoning model burns its entire output budget inside hidden chain-of-thought and returns HTTP `200 OK` with `finish_reason="length"` — cutting off electrical troubleshooting before citing the OEM manual or lockout/tagout (LOTO) steps.
2. **Silent MCP tool degradation:** A standalone equipment/OEM manual tool degrades quietly while the outer API still looks green.
3. **Industrial OT privacy rules:** Manufacturing plants do not want raw operator prompts, CMMS work orders, PLC IPs, equipment serial numbers, or technician phone numbers shipped to cloud telemetry.

To test and prove our tracing end-to-end without customer or real plant data, I built a reproducible, **synthetic-only** bench scenario (`SYNTH-VFD-00`, an Allen-Bradley PowerFlex 525 VFD tripping on **Fault F004 — UnderVoltage** with 480 V connected) running on **open-weight local Ollama (`qwen3:1.7b`) at `$0.00` inference spend**. On every turn, MIRA executes:
- **Supervisor (`mira-supervisor`):** Coordinates retrieval and MCP tool calls, prepends MIRA's deterministic NFPA 70E / LOTO warning banner (`hazard_banner()`), appends the OEM manual source footer, and refuses to present reasoning-truncated stubs as complete answers.
- **Local OEM Drive-Pack Retrieval (`rag_oem_retrieval`):** Queries MIRA's committed Rockwell PowerFlex 525 fault table (**Publication `520-UM001O-EN-E`**, p. 161, 48 indexed fault codes) via local SQLite FTS5 (`0.36–2.30 ms` real disk/SQLite I/O).
- **Distributed MCP Server (`mira-mcp`):** Serves `lookup_oem_fault_guidance` over a live loopback Starlette server with `SentryTraceMiddleware`, `@wrap_mcp_tool`, and distributed `sentry-trace` / `baggage` HTTP header propagation (`0.38–0.86 ms`, sharing the parent `trace_id`).
- **Multi-Provider `InferenceRouter`:** Routes OpenAI-compatible completions across cloud providers or local loopback Ollama (`http://127.0.0.1:11434`).

## Demo

- **2–3 Minute Walkthrough Video:**

[INSERT VIDEO EMBED]

*(Runs locally on open-weight `qwen3:1.7b` via Ollama at `$0.00` API cost using strictly synthetic inputs, emitting metadata-only traces to `cranesync/mira-agent` under `environment: sentry-demo-local-ollama`.)*

## Code

All tracing helpers, metadata-only allowlists, router hardening, wire-envelope tests, and the `$0.00` local-Ollama benchmark live publicly in **[`Mikecranesync/MIRA`](https://github.com/Mikecranesync/MIRA)** (shipped in release **`v3.505.1`** across six merged PRs: [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632), [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634), [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669), [`#6670`](https://github.com/Mikecranesync/MIRA/pull/6670), and [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689)):

- Core tracing & metadata-only scrubber: `mira-bots/shared/sentry_agent_tracing.py`
- Standalone MCP tracing & middleware: `mira-mcp/sentry_mcp_tracing.py`
- Router truncation & 429 fast-fail guards: `mira-bots/shared/inference/router.py`
- Reproducible `$0.00` local-Ollama demo runner: `tools/sentry_demo/local_ollama_demo.py`
- Wire-level privacy, origin, and native `MCPIntegration` (`mcp>=2.0`) tests: `mira-bots/tests/test_sentry_hardening_and_router.py`, `mira-mcp/tests/test_sentry_mcp_privacy_and_scope.py`, `mira-mcp/tests/test_sentry_mcp_native_integration.py`

### Judge Testing & Reproduction Instructions (No Login or Paid API Keys Required)

No account or login is required to reproduce our offline benchmark and wire-envelope privacy audit locally (`$0.00`, sockets fenced to `127.0.0.1`):

```bash
git clone https://github.com/Mikecranesync/MIRA.git && cd MIRA
# Requires Python 3.12+, sentry-sdk>=3.0,<4.0, and local Ollama with qwen3:1.7b (`ollama pull qwen3:1.7b`)

# 1. Offline $0.00 local-Ollama Before/After + serialized wire-envelope privacy audit (no DSN needed)
python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3

# 2. Optional: Send the same synthetic-only traces to your own free Sentry Developer DSN
SENTRY_DSN="<your-sentry-dsn>" MIRA_SENTRY_METADATA_ONLY=1 \
python -m tools.sentry_demo.run_demo \
  --mode live --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3 --confirm-live
```

## How I Traced My Agent with Sentry

MIRA does not use LLM wrapper frameworks (no LangChain or n8n), so I built thin, crash-safe instrumentation directly on Python **`sentry-sdk==3.1.0`** emitting standard OpenTelemetry `gen_ai.*` spans (zero-egress no-op by default when `SENTRY_DSN` is unset):

| Layer | Sentry Span Op | Span Name | Key Metadata Attributes Retained (Metadata-Only Mode) |
|---|---|---|---|
| **Supervisor Turn** | `gen_ai.invoke_agent` | `invoke_agent mira-supervisor` | `gen_ai.agent.name`, `gen_ai.conversation.id` (keyed HMAC `conv:...`), `mira.safety_tier: DANGER`, `release` |
| **Local OEM Retrieval** | `gen_ai.execute_tool` | `execute_tool rag_oem_retrieval` | `gen_ai.tool.name`, `mira.rag.kb_status: covered` |
| **Distributed MCP Tool** | `gen_ai.execute_tool` | `execute_tool mcp.lookup_oem_fault_guidance` | `mcp.tool.name`, `mcp.method.name: tools/call`, `mcp.transport: mcp`, propagated `trace_id` & `parent_span_id` |
| **Local LLM Call** | `gen_ai.chat` | `chat qwen3:1.7b` | `gen_ai.provider.name: ollama_local`, `gen_ai.request.model`, `gen_ai.usage.*`, `gen_ai.response.finish_reasons`, `mira.inference.reasoning_burn`, `mira.inference.truncated` |

To enforce metadata-only privacy by default (`MIRA_SENTRY_METADATA_ONLY=1`), we implemented four defense-in-depth layers verified against raw serialized `envelope.serialize()` wire bytes:
1. **All 12 SDK 3.1.0 `data_collection` buckets disabled** (`user_info`, `cookies`, `http_headers`, `http_bodies`, `url_query_params`, `graphql`, `gen_ai`, `mcp`, `database_query_data`, `queues`, `stack_frame_variables`, `frame_context_lines=0`) while preserving streaming-span structural keys (`sentry.segment.*`, `sentry.trace_lifecycle`, `sentry.environment`, `sentry.release`).
2. **Exact anchored trusted-origin regexes** for `trace_propagation_targets` — because `sentry-sdk`'s `should_propagate_trace()` treats plain string targets as substrings (so `"localhost"` matches `https://evil.com/?q=localhost` or `https://localhost.evil.com/`).
3. **Keyed HMAC-SHA256 pseudonyms (`conv:<16-hex>` / `usr:<16-hex>`)** using `MIRA_SENTRY_PSEUDONYM_KEY` or a fresh per-process 32-byte `os.urandom(32)` key — never raw phone numbers and never unsalted SHA-256.
4. **Fail-closed serialization & transport scrubbing:** `before_send_span` returns a fresh redacted skeleton `{"name": "[REDACTED_SPAN]", "attributes": {}}` on exception (since SDK 3.1.0 reverts to the unfiltered span if `before_send_span` raises), and `_ScrubbingHttpTransport` scrubs `envelope.headers["trace"]["transaction"]` and `user_id` before bytes leave the host. *(Note: `sentry-sdk 3.1.0`'s native `MCPIntegration` requires `mcp>=2.0`, while `mira-mcp` currently pins `fastmcp==3.3.*` -> `mcp<2.0`; runtime MCP spans come from explicit `@wrap_mcp_tool` / `SentryTraceMiddleware`, while native `MCPIntegration` activation and wire scrubbing are verified unconditionally in an isolated `mcp>=2.0` CI job.)*

## What the Traces Showed

### 1. How the Agent Performs (Latency, Tokens, Cost — Live Local `qwen3:1.7b`, `$0.00`)

MIRA's main RAG generation uses `max_tokens=2048`, while tight-cap internal stages (`_self_critique_diagnosis` at `256`, `conversation_router` at `300` with `reasoning_retry=False`) enforce strict caps for responsiveness.

Holding **`max_tokens=256` identical** across **3 paired live trials** flushed to `cranesync/mira-agent` (`environment: sentry-demo-local-ollama`, Dec 26 run on merged `v3.505.1` / `11d28d1fd74a`), changing **only** `reasoning_effort` (default thinking ON vs. `"none"`):

| Metric (3 Paired Live Trials, Median, `max_tokens=256` Constant) | Before (`thinking` ON) | After (`reasoning_effort="none"`) | Measured Delta |
|---|---:|---:|---:|
| **Input Tokens** | `428` | `434` | `+1.4%` *(+6 framing tokens)* |
| **Output Tokens** | `256` *(pinned at cap)* | `86` | **-66.4% output-token reduction** |
| **Total Tokens (`input + output`)** | `684` | `520` | **-24.0% total-token reduction** |
| **End-to-End Root Duration (Median)** | `3,765.1 ms` *(3,734–4,125 ms)* | `1,601.5 ms` *(1,351–1,615 ms)* | **-57.5% latency reduction** |
| **Trial 3 Waterfall Shown Below (`9d985225...` -> `a3af7b55...`)** | `3.73 s` (`3.71 s` chat) | `1.35 s` (`1.33 s` chat) | **-63.8% (2.76x faster)** |
| **Local OEM SQLite Tool (`rag_oem_retrieval`)** | `1.31 ms` *(0.44–1.61 ms)* | `1.69 ms` *(0.36–2.30 ms)* | Real local FTS5 I/O |
| **Distributed MCP Tool (`mcp.lookup_oem_fault_guidance`)** | `0.78 ms` *(0.39–0.84 ms)* | `0.79 ms` *(0.38–0.86 ms)* | Same `trace_id` across HTTP |
| **Complete F004 OEM-Cited Replies Passing 9-Check Gate + Human Review** | **0 / 3** *(all 3 truncated & rejected)* | **3 / 3** *(Rockwell `520-UM001O-EN-E` p. 161)* | **0% -> 100% (on this F004 test case)** |
| **Audited Synthetic Canary Leaks (`52,335` exported live bytes)** | `0` leaks / `0` disallowed keys | `0` leaks / `0` disallowed keys | Verified on wire & live exports |
| **Actual Inference API Spend** | **`$0.00`** | **`$0.00`** | **`$0.00`** *(local Ollama)* |

*(We explicitly report **output-token savings (-66.4%)** separately from **total-token savings (-24.0%)** because grounded OEM prompts carry fixed input context, and we report only real local-Ollama runs — not older synthetic mocked harness tests. Note on scope: passing our 9-check automated gate plus human review of these 3 PowerFlex 525 F004 replies confirms completeness and manual citation for this synthetic test case; it is not a general safety certification across arbitrary plant faults or equipment.)*

**Example verified `AFTER` reply (86 output tokens, `finish_reason="stop"`, reviewed against Rockwell `520-UM001O-EN-E` p. 161):**

> ⚠️ Energized electrical work. Qualified person, arc-flash PPE and an energized-work permit (NFPA 70E). De-energize and verify zero energy whenever the task allows.
>
> Fault F004 (UnderVoltage) - 520-UM001 p.161. Safe checks: (1) LOTO, wait 3 min, verify 0V DC across DC+/DC- with meter; (2) check incoming AC line for low voltage or power interruption; (3) inspect input fuses, disconnect, and wiring for loose connections or phase loss.
>
> Source: PowerFlex 525 Adjustable Frequency AC Drive User Manual (520-UM001O-EN-E), p.161

### 2. What Went Wrong

1. **Silent Hidden-Reasoning Starvation & Partial Truncation (`HTTP 200`, Span `ok`):** On **3 of 3** live Before trials (`37499c39...`, `f7a7f2a0...`, `9d985225...`), `qwen3:1.7b` spent its entire 256-token output budget inside hidden reasoning (`finish_reason: ["length"]`). Worse, when a thinking model emitted a tiny fragment (`"**Fault F0"`) right before hitting the cap — or when OpenAI `gpt-5.x` reported reasoning strictly via `completion_tokens_details.reasoning_tokens` without a `message.reasoning` field — our original `if content: break` logic treated the stub as truthy and bypassed `REASONING_BURN` detection, returning HTTP `200` with truncated electrical guidance.
2. **SDK 3.1.0 Wire-Envelope Privacy Traps Caught Before Live Ingest:** Auditing raw `envelope.serialize()` wire bytes exposed four subtle gaps we hardened before enabling live traces: `before_send_span` fails open on exception, 9 non-`gen_ai` `data_collection` buckets default ON, plain-string `trace_propagation_targets` use substring matching, and `envelope.headers["trace"]["transaction"]` captures unscrubbed span names unless scrubbed at the transport boundary. Even our loopback URLs are scrubbed to `POST http://[IP]:11434/...` on the wire (visible directly in Screenshots 02 and 03).
3. **Live Span Metric Monitor Query Syntax Catch:** After sending live Before traces, testing our initial untyped monitor query (`sentry.op:gen_ai.chat mira.inference.reasoning_burn:true`) returned **0 matches** on Sentry's streaming spans dataset. Switching to typed span-attribute syntax (`span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)`) immediately matched all live Before traces and triggered a Critical monitor event on rule `11391538`.

### 3. How I Fixed It

1. **Disabled unbudgeted reasoning on tight-cap grounded turns (and solved an Ollama OpenAI-compat gotcha):** Testing Ollama's `/v1/chat/completions` endpoint empirically showed it ignored both `/no_think` in prompt text and `"think": false` in the JSON body — **only `"reasoning_effort": "none"`** stopped hidden reasoning burn on `qwen3:1.7b`, cutting median output tokens **-66.4%** (`256 -> 86`), total tokens **-24.0%** (`684 -> 520`), and median root duration **-57.5%** (`3,765.1 ms -> 1,601.5 ms`).
2. **Rejected truncated reasoning stubs across all providers:** Updated `InferenceRouter` to inspect `message.reasoning`, `reasoning_content`, `<think>`, and OpenAI `completion_tokens_details.reasoning_tokens` alongside `finish_reason == "length"`, tag `mira.inference.truncated=True` and `mira.inference.reasoning_burn=True` (without falsely tagging plain non-reasoning length truncation as reasoning burn), and reject truncated stubs rather than serving cut-off advice.
3. **Grounded OEM specs against primary Rockwell documentation:** Caught and corrected an earlier unverified 5-minute DC bus discharge wait down to Rockwell `520-UM001`'s exact **3-minute wait + 0 V DC multimeter verification across `DC+`/`DC-`** (darkened LEDs do not indicate zero voltage), and added negative tests confirming `verify_maintenance_answer()` rejects truncated replies, empty replies behind wrappers, wrong fault names, and unsafe instructions.

## Traces and Screenshots

1. **AI Agents Overview Dashboard (`01-ai-agents-dashboard.png`):** Shows `14` local `qwen3:1.7b` LLM calls (`8,264` total tokens across our two 7-trace live batches), `28` tool calls (`14` `rag_oem_retrieval` + `14` `mcp.lookup_oem_fault_guidance`), and latency spikes up to `4.1 s` from reasoning-burn runs.

[INSERT SCREENSHOT 1: 01-ai-agents-dashboard.png]

2. **BEFORE Trace Waterfall — `9d985225706c450ba8fe84eb96110db1` (`02-before-trace-waterfall.png`):** Root `3.73 s` (`7` spans), `rag_oem_retrieval` (`1.31 ms`), distributed `mira-mcp` (`http.client` -> `/api/oem/fault-guidance` -> `mcp.lookup_oem_fault_guidance` `0.78 ms`), and `gen_ai.chat` (`3.71 s`, **`428 in + 256 out = 684 total`**, `No input for this span`, `tags[mira.inference.reasoning_burn,boolean]: true`, `tags[mira.inference.truncated,boolean]: true`, `finish_reasons: ["length"]`).

[INSERT SCREENSHOT 2: 02-before-trace-waterfall.png]

3. **AFTER Trace Waterfall — `a3af7b55dae640498bfac120527ace30` (`03-after-trace-waterfall.png`):** Same prompt, same `max_tokens=256`, `reasoning_effort="none"`: root drops to **`1.35 s`** (`7` spans), `rag_oem_retrieval` (`1.69 ms`), distributed `mira-mcp` (`0.86 ms`), and `gen_ai.chat` drops to **`1.33 s`** (`47% faster than avg 2.49s`, **`434 in + 86 out = 520 total`**, `finish_reasons: ["stop"]`, `No input for this span`).

[INSERT SCREENSHOT 3: 03-after-trace-waterfall.png]

4. **AI Agents Conversations View (`04-conversations-view.png`):** Groups turns under keyed HMAC-SHA256 pseudonyms (`conv:639a2b5b6da9d423`, `conv:ce783a959ce9e25a`, `conv:0b3f92f3cb63eb89`) with blank user IDs (`—`), explicit banner confirming *"These conversations' inputs and outputs weren't captured"*, and `No data to plot` / `—` for estimated provider cost (because inference runs locally on loopback Ollama at `$0.00` actual API spend).

[INSERT SCREENSHOT 4: 04-conversations-view.png]

5. **Tool Span Attributes View (`05-tool-span-attributes.png`):** Partial UI Attributes view on `a3af7b55dae640498bfac120527ace30` -> `execute_tool rag_oem_retrieval` (`1.69 ms`), showing allowlisted structural metadata (`op`, `duration`, `status: ok`, `environment: sentry-demo-local-ollama`, `gen_ai.agent.name: mira-supervisor`) with no `gen_ai.tool.input` or `gen_ai.tool.output`. *(This UI panel illustrates metadata-only storage; our byte-level privacy proof comes from our automated `envelope.serialize()` wire tests plus our `52,335`-byte live Sentry span export audit confirming `0` of 7 synthetic privacy canaries and `0` disallowed keys.)*

[INSERT SCREENSHOT 5: 05-tool-span-attributes.png]

6. **Sentry Monitors (`06-sentry-monitors.png`):** Shows both enabled Span Metric Monitors — **`MIRA — Inference Reasoning-Burn Token Waste` (`11391538`, `sentry-demo-local-ollama`)**, which evaluated our live Before traces and visibly triggered a **`Critical`** monitor alert (`1 alert`), and **`MIRA — Degraded or Failing MCP / RAG Tool` (`11391537`, `staging`)**. *(External Slack/email notification delivery workflows were intentionally left unconnected for this isolated demo.)*

[INSERT SCREENSHOT 6: 06-sentry-monitors.png]

## Bonus

- **Metadata-Only Conversations Without Prompt Egress:** Even with all 12 `data_collection` buckets disabled, Sentry's **Conversations** view still links keyed HMAC-SHA256 session IDs (`conv:...`), tracks turn durations (`1.33 s` vs `3.71 s`) and tool invocations (`rag_oem_retrieval`), and confirms zero captured message text — backed by `0` synthetic canary leaks across both serialized wire tests and `52,335` bytes of exported live spans.
- **Spotting Wasted Thinking Tokens & Firing a Live Metric Monitor:** Catching the typed boolean query syntax (`span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)`) turned silent `HTTP 200` hidden-reasoning truncation into an active, firing Sentry Metric Monitor (`11391538`, Critical alert visible in Screenshot 06) while saving **66.4% output tokens** (`256 -> 86`) and **24.0% total tokens** (`684 -> 520`) on the exact same `max_tokens=256` budget.
- **Cross-Service MCP Tracing With Exact Trusted-Origin Enforcement:** Propagates `sentry-trace` and `baggage` over loopback HTTP into standalone `mira-mcp` (`0.78–0.86 ms` child spans under the same `trace_id`) while rejecting spoofed URLs containing `localhost` or `127.0.0.1` as substrings, subdomains, or userinfo, paired with an unconditional `mcp>=2.0` CI guard for native `MCPIntegration`.
```
