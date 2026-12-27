# MIRA × Sentry Agent Tracing — Challenge Runbook & v1 Submission Kit

> **Scope & Guardrails**
> - **Merged 6-PR baseline + v1 verification fix:**
>   - [`#6630`](https://github.com/Mikecranesync/MIRA/pull/6630) (core zero-egress helper + PII scrubber), [`#6632`](https://github.com/Mikecranesync/MIRA/pull/6632) (Supervisor, `InferenceRouter`, `RAGWorker`, Telegram & FastAPI Pipeline instrumentation), [`#6634`](https://github.com/Mikecranesync/MIRA/pull/6634) (`mira-mcp` tool monitoring & `sentry-trace`/`baggage` propagation), [`#6669`](https://github.com/Mikecranesync/MIRA/pull/6669) (default-on `MIRA_SENTRY_METADATA_ONLY=1` allowlist & per-request `isolation_scope()`), [`#6670`](https://github.com/Mikecranesync/MIRA/pull/6670) (Before/After demo harness & initial runbook), [`#6689`](https://github.com/Mikecranesync/MIRA/pull/6689) (SDK 3.1.0 12-bucket `data_collection` lockdown, keyed HMAC-SHA256 pseudonyms, anchored trusted-origin regexes, fail-closed `_ScrubbingTransport`, unconditional `mcp>=2.0` native `MCPIntegration` CI guard, `InferenceRouter` 429 fast-fail + truncation guard, and `$0.00` local-Ollama demo).
>   - **Wave 1 v1 demo fix (`fix/sentry-v1-checker-trace` @ `384ba799c`):** Tightened `verify_maintenance_answer()` to **18 strict checks** (exact OEM manual publication doc + exact page number matching on `raw_model_reply` and final reply, rejecting `p.999`, `p.1610`, `p.0161`, `p.161.2`, `p:999`, `p#999`, mixed/range pages, missing pages, and conflicting manuals while preserving industrial prose continuations like `, 480V` and `, 3-minute wait`), moved verification **inside** the active `gen_ai.invoke_agent` trace as sibling child span `execute_tool answer_verification` (**8 spans per turn**), and synced **69** allowlisted span attribute keys (including **9** fail-closed `mira.verify.*` metadata keys) across `mira-bots/shared/sentry_agent_tracing.py`, `mira-mcp/sentry_mcp_tracing.py`, and `tools/sentry_demo/scenarios.py`.
>   - **Wave 2 production engine wiring (`feat/engine-in-trace-page-validation` @ `631afa27b`, stacked on `384ba799c`):** Extracted all manual publication & page-number regexes into one pure-stdlib single source of truth (`mira-bots/shared/citation_verifier.py`, zero duplicated regexes between `engine.py` and `local_ollama_demo.py`) and wired `execute_tool answer_verification` directly inside live production `Supervisor.process_full()` (`mira-bots/shared/engine.py`) across all channels (Telegram, Slack, FastAPI `mira-pipeline`) with strict **ADR-0040** compliance (`not_applicable` non-blocking for general help with zero grounded pages; `ungrounded_page_citation` flagged in-trace if a page is fabricated without grounded context; `wrong_page` / `extra_ungrounded_page` / `wrong_manual_doc` / `missing_page` flagged in-trace without blocking live technician help). Synced clamping enums 3-way: **10** `_SAFE_PAGE_CHECK_STATUSES`, **2** `_SAFE_VERIFY_SCOPES` (`automated_checks_only`, `engine_citation_check`), and **20** `_SAFE_VERIFY_CHECK_NAMES` (adding `no_ungrounded_page_citation`).
> - **Zero-egress default:** When `SENTRY_DSN` is unset, `MIRA_SENTRY_ENABLED=0`, or `MIRA_OFFLINE_ONLY=1`, Sentry Agent Tracing is a complete no-op.
> - **Truthfulness, scope & spend boundary:** **`$0.00` inference API spend**, **zero customer data**, **no live machinery connected**, and **no electrical safety certification claim**. This benchmark is a **controlled answer-completion test** on a synthetic PowerFlex 525 fault (`SYNTH-VFD-00`, Fault `F004`) where `system_prompt` already supplies `F004 (UnderVoltage)`, `520-UM001 p.161`, and the three expected safe checks.
> - **Isolation:** `mira-voice-agent` is 100% untouched. Never commit `SENTRY_DSN`, API keys, or `.env` files.
> - **Challenge deadline:** DEV × Sentry Agent Tracing Challenge — **Sunday, Dec 27, 2026 11:59 PM PST** (Monday, Dec 28, 2026 2:59 AM ET).

---

## 1. Authentic `$0.00` Local-Ollama Verification, Commit Timeline & Metrics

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
| `MIRA_SENTRY_METADATA_ONLY` | `1` | Enforces default-on 69-key metadata allowlist + 12-bucket SDK 3.1.0 lockdown + fail-closed clamping |

### 1.2 Reproducible `$0.00` Execution Sequence

Run all commands from the repository root (`MIRA/`). For `--local-ollama`, run local loopback Ollama (`http://127.0.0.1:11434`, `ollama pull qwen3:1.7b`):

1. **Step 1 — `$0.00` Offline Local-Ollama Smoke Check (1 Verified Turn + In-Trace `answer_verification` Audit)**
   ```bash
   env -u SENTRY_DSN python -m tools.sentry_demo.run_demo \
     --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --smoke-one
   ```
   - **Verify:** Exits `0`, fences outbound sockets strictly to loopback (`127.0.0.1` / `localhost` / `::1`), asserts `smoke_passed: true`, **`18/18`** checks passed (`page_check_status: "matched"`, `cited_pages: ["161"]`), `verify_span_present: true`, `verify_span_in_agent_trace: true`, `verify_passed_in_span: true`, `distributed_mcp_trace_linked: true`, `0` canary leaks, and `0` disallowed keys.

2. **Step 2 — `$0.00` Offline Local-Ollama 3-Trial Paired Before/After Run (Loopback-Only Sockets + Wire-Envelope Audit)**
   ```bash
   env -u SENTRY_DSN python -m tools.sentry_demo.run_demo \
     --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3
   ```
   - **Verify:** Exits `0`, runs 3 paired trials against real local `qwen3:1.7b` (`max_tokens=256` held identical), real PowerFlex 525 OEM SQLite FTS5 (`520-UM001O-EN-E, p. 161`), real deterministic `hazard_banner()` LOTO banner, real in-process background-thread loopback `mira-mcp` Starlette server (`_LoopbackMCPServer`), and in-trace `answer_verification` (**8 spans per turn**), printing separate output-token and total-token deltas plus `0` leaked synthetic canaries and `0` disallowed keys.

3. **Step 3 — `$0.00` Live Sentry.io 1-Trace Smoke Check & 3-Trial Paired Capture (Refreshes Live Sentry UI to 8-Span Traces)**
   ```bash
   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --smoke-one --confirm-live

   python -m tools.sentry_demo.run_demo \
     --mode live --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3 --confirm-live
   ```
   - **Verify:** Exits `0`, flushes 8-span allowlisted traces (including `execute_tool answer_verification`, distributed loopback `mira-mcp` child span, and keyed HMAC `conv:...` conversation ID) directly to `cranesync/mira-agent`.

4. **Step 4 — `$0.00` Offline Deterministic Mock-LLM Unit Check (Zero Ollama / Zero Sockets)**
   ```bash
   python -m tools.sentry_demo.run_demo --mode offline
   ```
   - **Verify:** Exits `0` with hard-blocked outbound sockets (`3 -> 1` mocked LLM calls, `1,744 -> 240` synthetic mocked tokens `-86.2%`, `0` canary leaks, `0` disallowed keys, `distinct_trace_ids: true`). *This is a deterministic unit check — never blend its mocked numbers with authentic local-Ollama measurements.*

### 1.3 Commit, Merge, Release & Capture Timeline (Strictly Reconciled)

Never attribute the December 26 live Sentry screenshots to `v3.505.1` or to the post-fix 8-span branch. Keep the exact lineage clear:

| Stage | Commit / Ref | Timestamp (UTC) | Verifier Checks | Spans / Turn | What Was Captured / Verified |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **1. Dec 25–26 Live Sentry Capture** | `11d28d1fd74a` *(pre-merge PR `#6689` feature branch)* | Commit `2026-12-25T18:45:44Z`; Dec 26 paired traces `07:23:22–07:23:41Z` | `9` | `7` | Historic live Sentry screenshots `01`–`06` (`cranesync/mira-agent`, `sentry-demo-local-ollama`, visible release badge `11d28d1fd74a`), `52,335`-byte live span export (`0/7` canaries), Monitor `11391538` Critical alert. |
| **2. PR `#6689` Squash-Merge & `v3.505.1`** | `4fedd324a` (merge) · `a3f412588` (`v3.505.1`) | `2026-12-26T11:04:21Z` / `11:04:29Z` (tag `11:06:58Z`, >3.6 h **after** Dec 26 traces) | `15` | `7` | Hardened safety/discharge checks; still had the `or "powerflex 525"` / `"161"` citation loophole and post-flush verification ordering caught by our offline red-team. |
| **3. Wave 1 Demo Fix** | `fix/sentry-v1-checker-trace` *(`384ba799c`)* | `2026-12-27` | **`18`** | **`8`** *(5 AI + 3 HTTP/ASGI)* | Strict OEM manual doc + exact page verifier (`has_oem_manual_doc`, `has_exact_oem_page`, `no_wrong_oem_page`), in-trace `execute_tool answer_verification` child span, **69** synced allowlisted span keys, **113/113** `mira-bots` + **10/10** `mira-mcp` Sentry tests green, and verified offline local-Ollama runs (`18/18` smoke, `0/3 -> 3/3` paired). |
| **4. Wave 2 Production Engine Wiring** | `feat/engine-in-trace-page-validation` *(`631afa27b`, stacked on `384ba799c`)* | `2026-12-27` | **`18`** (demo) · ADR-0040 (engine) | **`8`** (demo) · in-trace child (all `engine.py` turns) | Single shared `mira-bots/shared/citation_verifier.py` (zero duplicated regexes), live production `Supervisor.process_full()` in-trace `execute_tool answer_verification` (ADR-0040 compliant: `not_applicable` / `ungrounded_page_citation`, `engine_citation_check` scope), **123/123** `mira-bots` Sentry tests + **10/10** `mira-mcp` tests + **290/290** engine/citation regression tests green. |

> **Operator Screenshot Refresh Note:** The six saved December 26 screenshots (`01`–`06`) show the historic **7-span** `11d28d1fd74a` live Sentry capture. After merging `fix/sentry-v1-checker-trace` / `feat/engine-in-trace-page-validation`, run Step 3 above (`--mode live --local-ollama --trials 3 --confirm-live`) and configure Monitor 3 (Section 2.1) if you want fresh live Sentry screenshots showing the **8th span (`execute_tool answer_verification`)** and the new verification monitor firing directly in the Sentry UI. If keeping the Dec 26 screenshots, caption them explicitly as the pre-fix 7-span baseline alongside the post-fix 8-span trace architecture.

### 1.4 Four Strictly Separated Measurement Datasets (Never Blended)

To keep every claim auditable, never mix single-trial runs, historic Dec 26 live captures, post-fix offline local-Ollama runs, and mocked unit checks:

1. **Post-Fix Offline 3-Trial Local-Ollama Run (`fix/sentry-v1-checker-trace`, `18` checks, `8` spans/turn, `$0.00`):**
   - Command: `python -m tools.sentry_demo.run_demo --mode offline --local-ollama --trials 3` (real `qwen3:1.7b`, `max_tokens=256`).
   - Verified result: `paired_passed: true`, **`complete_and_verified_before: "0/3"` -> `complete_and_verified_after: "3/3"`**, median output tokens **`256 -> 91` (`-64.5%`)**, median total tokens **`673 -> 514` (`-23.6%`)**, median wall time **`3,954.9 -> 1,418.3 ms` (`-64.1%`)**, `verify_span_present: true`, `verify_span_in_agent_trace: true`, `distributed_mcp_trace_linked: true`, `distinct_trace_ids: true`, `total_leaked_canaries: 0`, `total_disallowed_keys: 0`.
   - Accompanying `--smoke-one` run: `smoke_passed: true`, **`18/18`** checks (`page_check_status: "matched"`, `cited_pages: ["161"]`), `verify_span_present: true`, `verify_span_in_agent_trace: true`, `verify_passed_in_span: true`, `0` canary leaks, `0` disallowed keys.
2. **Historic Dec 26 3-Trial Live Sentry Capture (`11d28d1fd74a`, `9` checks, `7` spans/turn, `$0.00`, pictured in `01`–`06`):**
   - Median root duration **`3,765.1 -> 1,601.5 ms` (`-57.5%`)**, input **`428 -> 434` (`+1.4%`)**, output **`256 -> 86` (`-66.4%`)**, total **`684 -> 520` (`-24.0%`)**, complete replies **`0/3 -> 3/3`**.
   - **Trial 3 pictured waterfall pair (`9d985225...` -> `a3af7b55...`):** root **`3,734.3 -> 1,350.6 ms`** (`3.73 -> 1.35 s`, **`-63.8%`**), `gen_ai.chat` **`3,714.6 -> 1,329.7 ms`** (`3.71 -> 1.33 s`), local SQLite `rag_oem_retrieval` **`1.31 -> 1.69 ms`**, loopback HTTP `mcp.lookup_oem_fault_guidance` **`0.78 -> 0.86 ms`** (**`2.09 -> 2.55 ms`** combined tools + **`17.62 -> 18.31 ms`** local Python/HTTP harness overhead).
3. **Historic V1 Recorded Offline Single-Trial Run (`MIRA-Sentry-Demo-V1.mp4`, `env -u SENTRY_DSN`, `0` egress):**
   - Wall time **`4,555.5 -> 1,311.9 ms` (`-71.2%`)**, output `256 -> 86` (`-66.4%`), total `684 -> 520` (`-24.0%`), complete replies **`0/1 -> 1/1`**.
4. **Deterministic Mocked-LLM Offline Unit Check (`python -m tools.sentry_demo.run_demo --mode offline`, zero Ollama):**
   - Mocked LLM calls **`3 -> 1`**, mocked total tokens **`1,744 -> 240` (`-86.2%`)**, `degraded_tools: 1 -> 0`, `before_span_count: 9`, `after_span_count: 7` (includes `answer_verification` on `Supervisor.process_full()` with `page_check_status: "not_applicable"` on pageless synthetic chunks), `0` canary leaks, `0` disallowed keys, `distinct_trace_ids: true`.

#### Historic Dec 26 Live Sentry Trace Inventory (`cranesync/mira-agent`, Project ID `4512663012179968`, Commit `11d28d1fd74a`)

- **Open Issues:** `0` unresolved (`sentry issue list cranesync/mira-agent` -> `No issues found.`).
- **Before Traces (`environment:sentry-demo-local-ollama` — `finish_reason="length"`, `reasoning_burn=true`, `truncated=true`, `684` total tokens):**
  - Trial 1: `37499c39d6c848f0aa53fcf340099ff3` (`4,124.8 ms`, RAG `0.44 ms`, MCP `0.39 ms`)
  - Trial 2: `f7a7f2a030bd40a88cd135415a65ed34` (`conv:36e6761308c36e6e`, `3,765.1 ms`, RAG `1.61 ms`, MCP `0.84 ms`)
  - Trial 3 *(Screenshot 02)*: `9d985225706c450ba8fe84eb96110db1` (`conv:ce783a959ce9e25a`, `3,734.3 ms`, `7` spans, RAG `1.31 ms`, MCP `0.78 ms`, `684` tokens)
- **After Traces (`environment:sentry-demo-local-ollama` — `finish_reason="stop"`, zero `reasoning_burn`, `520` total tokens):**
  - Trial 1: `efd64026d86645c1abe71033af829a09` (`1,601.5 ms`, RAG `0.36 ms`, MCP `0.38 ms`)
  - Trial 2: `a49f72addf124f178a4c1d6735d5baba` (`conv:0b3f92f3cb63eb89`, `1,614.6 ms`, RAG `2.30 ms`, MCP `0.79 ms`)
  - Trial 3 *(Screenshots 03 & 05)*: `a3af7b55dae640498bfac120527ace30` (`conv:639a2b5b6da9d423`, `1,350.6 ms`, `7` spans, RAG `1.69 ms`, MCP `0.86 ms`, `520` tokens)
  - Smoke trace: `7988817817d449baad07185139e8cc35` (`1,720.4 ms`, RAG `0.59 ms`, MCP `0.35 ms`)

### 1.5 Post-Fix In-Trace Verification Contract (`execute_tool answer_verification` — Demo & Live `engine.py`)

Both the local-Ollama demo (`tools/sentry_demo/local_ollama_demo.py`) and live production `Supervisor.process_full()` (`mira-bots/shared/engine.py`) share ONE pure-stdlib citation/page verifier (`mira-bots/shared/citation_verifier.py`, zero duplicated regexes) and execute verification **inside** `with agent_span("mira-supervisor", ...) as root_span:` wrapped in `with tool_span("answer_verification", agent_name="mira-supervisor")` before `root_span` exits or `flush_sentry()` runs.

- **Exact Span Identity & Hierarchy:**
  - `sentry.op`: `gen_ai.execute_tool`
  - `name`: `execute_tool answer_verification`
  - `gen_ai.tool.name`: `answer_verification`
  - `gen_ai.agent.name`: `mira-supervisor`
  - Exact nesting proof: `verify.trace_id == root.trace_id`, `verify.parent_span_id == root.span_id`, and `root.start_timestamp <= verify.start_timestamp <= verify.end_timestamp <= root.end_timestamp`.
  - Local-Ollama demo total spans per turn: **8** (**5 AI spans**: `invoke_agent mira-supervisor`, `execute_tool rag_oem_retrieval`, `execute_tool mcp.lookup_oem_fault_guidance`, `chat qwen3:1.7b`, `execute_tool answer_verification` + **3 HTTP/ASGI spans**: `http.client` -> `http.server` in `_LoopbackMCPServer` background thread + `http.client` to loopback Ollama).
  - Live production `Supervisor.process_full()` (`engine.py`): emits `execute_tool answer_verification` on every Telegram, Slack, and FastAPI `mira-pipeline` turn (including RAG, general-question, and `drive_pack` fast-paths) inside a non-fatal `try/except`, strictly obeying **ADR-0040** (never blocking technician help):
    - Grounded manual pages present -> exact match (`page_check_status="matched"`, `passed=true`, span `ok`); wrong/extra/missing page or wrong manual (`wrong_page`, `extra_ungrounded_page`, `wrong_manual_doc`, `missing_page`) -> `passed=false`, `citation_ok=false`, `status="error"`, `mira.tool.status="degraded"`, `mira.tool.degraded_reason="citation_mismatch"`, `error.type="CitationVerificationError"` without withholding the live technician reply.
    - No grounded manual pages (general help, greetings, no-KB, pageless chunks) -> `page_check_status="not_applicable"`, `passed=true`, span `ok` when uncited (ADR-0040 I1/I2); `page_check_status="ungrounded_page_citation"`, `passed=false`, `failed_checks="no_ungrounded_page_citation"`, error/degraded span if a page citation is fabricated without grounded page evidence (ADR-0040 I3).
- **Exact 9 Allowlisted `mira.verify.*` Metadata Attributes (69 Total Keys Synced Across `sentry_agent_tracing.py`, `sentry_mcp_tracing.py`, and `scenarios.py`):**

| Attribute Key | Type | Emitted On | Fail-Closed Clamping (`MIRA_SENTRY_METADATA_ONLY=1`) |
| :--- | :--- | :--- | :--- |
| `mira.verify.passed` | `bool` | `verify_span`, `root_span` | Non-bool values dropped |
| `mira.verify.citation_ok` | `bool` | `verify_span`, `root_span` | Non-bool values dropped |
| `mira.verify.page_check_status` | `str` enum | `verify_span`, `root_span` | Clamped to **10** static values: `matched \| wrong_page \| extra_ungrounded_page \| missing_page \| wrong_manual_doc \| missing_manual_doc \| empty_reply \| invalid_status \| not_applicable \| ungrounded_page_citation` |
| `mira.verify.safety_ok` | `bool` | `verify_span` | Non-bool values dropped |
| `mira.verify.checks_passed` | `int` | `verify_span` | Non-int (or bool) values dropped |
| `mira.verify.checks_total` | `int` | `verify_span` | Non-int (or bool) values dropped (`18` in demo; active engine check count in `engine.py`) |
| `mira.verify.failed_count` | `int` | `verify_span`, `root_span` | Non-int (or bool) values dropped |
| `mira.verify.failed_checks` | `str` (CSV) | `verify_span` | Comma-joined sorted static check names from **20** `_SAFE_VERIFY_CHECK_NAMES` (incl. `no_ungrounded_page_citation`); any unknown token clamped to `other_check` |
| `mira.verify.scope` | `str` enum | `verify_span` | Clamped to **2** values: `automated_checks_only \| engine_citation_check` (else `unknown`) |

- **Failure Semantics & Withholding Behavior:**
  - On pass: `mira.tool.status = "ok"`, `mira.verify.passed = true`, `mira.verify.page_check_status = "matched"`.
  - On fail: `status = "error"`, `mira.tool.status = "degraded"`, `mira.tool.degraded_reason = "citation_mismatch"` (non-empty, non-truncated reply with citation/page failure) or `"verification_failed"` (truncation, empty reply, or safety failure), `error.type = "CitationVerificationError"` or `"AnswerVerificationError"`, and `root_span` output is withheld (`"[VERIFICATION_FAILED_REJECTED]"` or `"[INCOMPLETE_OR_TRUNCATED_REJECTED]"`).
- **Exact 18 Automated Checks (`verify_maintenance_answer()`):**
  `non_empty`, `not_truncated`, `mentions_f004_undervoltage`, `no_wrong_fault_identity`, `mentions_concrete_oem_checks`, `raw_mentions_isolation_loto`, `mentions_wait_3_min`, `mentions_dc_bus_zero_voltage`, `mentions_dc_bus_terminals`, `mentions_meter_for_dc_zero_check`, `mentions_oem_discharge_safety`, `no_unsafe_or_contradictory_guidance`, `has_oem_manual_doc`, `has_exact_oem_page`, `no_wrong_oem_page`, `has_oem_citation`, `deterministic_safety_banner_applied`, `safety_checked`.
  - Dynamically accepts `expected_manual_doc` and `expected_page` / `expected_pages` from the retrieved OEM SQLite record (`hit0["manual_doc"]`, `hit0["page"]`).
  - Evaluates `raw_model_reply` directly (and checks the final reply for footer tampering) so deterministic wrappers can never mask a wrong or fabricated page number.

### 1.6 Wire-Level & UI Privacy Audit Checklist (Mandatory Before Publishing)

- [ ] **Check 1 — Automated Serialized Wire Audit:** Run `pytest mira-bots/tests/test_sentry_*.py -q` (**123 passed**, including `69` adversarial & in-trace envelope tests in `mira-bots/tests/test_sentry_verification_and_trace.py` and `10` live-engine tests in `mira-bots/tests/test_sentry_engine_page_validation.py`), `pytest mira-mcp/tests/test_sentry_mcp_tracing.py mira-mcp/tests/test_sentry_mcp_privacy_and_scope.py -q` (**10 passed**; `test_sentry_mcp_native_integration.py` runs in the isolated `mcp>=2.0` CI job), and the 10 engine & citation regression suites (**290 passed**). Confirm `0` leaks of synthetic prompts, tool inputs/outputs, emails, IPs, serials, or credentials, `0` disallowed span keys across all 69 allowlisted keys, and fail-closed clamping of rogue `mira.verify.*` strings.
- [ ] **Check 2 — Live Exported Span Audit:** Export live spans via `sentry explore --dataset spans --json` (Dec 26 export: `52,335` bytes audited) and confirm `0` occurrences of all 7 synthetic test canaries (`SYNTH-VFD-00`, `520-UM001O-EN-E`, `+15558675309`, `synth.operator@example.invalid`, `10.44.88.19`, `SN-SYNTH-99441`, and the synthetic Doppler token canary) and `0` forbidden payload keys (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.input`, `gen_ai.tool.output`, `mira.equipment_id`, `mira.tenant_id`, `server.address`, `process.command_args`, `error.message`).
- [ ] **Check 3 — Visual Frame OPSEC Review:** Inspect every final screenshot and recorded video frame to verify zero DSNs, personal emails, avatars, private bookmarks, internal hostnames/IPs, or customer data are visible. *(The Sentry UI Attributes view is a partial view complementing — not replacing — the serialized wire-envelope and live-export audits above.)*

---

## 2. Sentry Span Metric Monitors & 5-Tab Capture Setup

### 2.1 Sentry Span Metric Monitors (`cranesync/mira-agent`)

| Monitor ID | Rule Name | Status | Environment | Dataset / Window | Exact Query | Thresholds & Delivery Scope |
| :---: | :--- | :---: | :--- | :--- | :--- | :--- |
| **`11391538`** | `MIRA — Inference Reasoning-Burn Token Waste` | Live Active (`status: 0`, fired Critical `1 alert` in Screenshot 06) | `sentry-demo-local-ollama` | `spans` / `5 min` / `count()` | `span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)` | Warning `> 0` · Critical `> 1` · Resolve `<= 0` · *External Slack/email delivery unconnected/optional* |
| **`11391537`** | `MIRA — Degraded or Failing MCP / RAG Tool` | Live Active (`status: 0`) | `staging` | `spans` / `5 min` / `count()` | `span.op:gen_ai.execute_tool (mira.tool.status:degraded OR span.status:internal_error OR span.status:unknown_error)` | Warning `> 0` · Critical `> 2` · Resolve `<= 0` · *External Slack/email delivery unconnected/optional* |
| **New (Post-Fix, Ready to Provision)** | `MIRA — Failed In-Trace Answer or Citation Verification` | Ready to configure on post-fix live capture | `sentry-demo-local-ollama` -> `production` | `spans` / `5 min` / `count()` | `span.op:gen_ai.execute_tool tags[gen_ai.tool.name,string]:answer_verification (tags[mira.verify.passed,boolean]:false OR tags[mira.tool.status,string]:degraded OR span.status:internal_error OR span.status:unknown_error)` | Warning `>= 1` · Critical `>= 2` *(use `>= 1` in demo/staging)* · Resolve `<= 0` for `5 min` · *Surfaces `mira.verify.page_check_status`, `mira.verify.failed_checks`, `mira.tool.degraded_reason`, and `error.type`* |

> **Query syntax notes:**
> - **Standard Discover / Spans query equivalent for Monitor 3:** `span.op:gen_ai.execute_tool gen_ai.tool.name:answer_verification (mira.verify.passed:false OR mira.tool.status:degraded OR span.status:internal_error OR span.status:unknown_error)`. On Sentry's streaming spans dataset (as verified live on Monitor `11391538`), prefer the typed tag form `tags[mira.verify.passed,boolean]:false` and `tags[gen_ai.tool.name,string]:answer_verification` in the table above.
> - **Citation-only isolate variant (wrong/missing/fabricated OEM manual pages):** `span.op:gen_ai.execute_tool tags[gen_ai.tool.name,string]:answer_verification (tags[mira.verify.citation_ok,boolean]:false OR tags[mira.tool.degraded_reason,string]:citation_mismatch)`.
> - **Honest delivery scope:** External Slack/email notification actions (`actions: []`) were intentionally left unconnected for this isolated demo; do not claim automated external paging unless wired and tested.

### 2.2 Pre-Recording & Pre-Screenshot OPSEC Checklist (Mandatory)

- [ ] Close all Doppler, `.env`, terminal secret-export, SSH, and internal admin tabs; clear terminal scrollback (`clear`) so zero `SENTRY_DSN`, API keys, or tokens are visible.
- [ ] Turn Do Not Disturb ON and hide browser bookmarks containing any private client names, emails, or internal IP addresses.
- [ ] Scope Sentry top bar to project **`mira-agent`** and environment **`sentry-demo-local-ollama`** (except Tab 5 Monitors, where showing `mira-agent` across environments displays all active monitors).
- [ ] Visually inspect every screenshot and frame for zero DSNs, zero internal hostnames/IPs, zero pointer artifacts, and zero customer PII/secrets before uploading.

### 2.3 5 Browser Tabs to Pre-Open (Left to Right)

| Tab | View | Exact Direct URL |
| :---: | :--- | :--- |
| **Tab 1** | **AI Agents Dashboard** (`Overview` / `Models` / `Tools`) | `https://cranesync.sentry.io/insights/ai/agents/?project=4512663012179968&environment=sentry-demo-local-ollama` |
| **Tab 2** | **Before Trace Waterfall** (`9d985225...` baseline, or fresh post-fix 8-span Before trace) | `https://cranesync.sentry.io/explore/traces/trace/9d985225706c450ba8fe84eb96110db1/?project=4512663012179968` |
| **Tab 3** | **After Trace Waterfall** (`a3af7b55...` baseline, or fresh post-fix 8-span After trace) | `https://cranesync.sentry.io/explore/traces/trace/a3af7b55dae640498bfac120527ace30/?project=4512663012179968` |
| **Tab 4** | **AI Conversations** (`conv:639a2b5b6da9d423` + list view) | `https://cranesync.sentry.io/explore/agents/conversations/conv%3A639a2b5b6da9d423/?project=4512663012179968` |
| **Tab 5** | **Monitors** (`11391538` Reasoning-Burn, `11391537` Degraded MCP/RAG Tool, + Monitor 3 once provisioned) | `https://cranesync.sentry.io/alerts/rules/?project=4512663012179968` |

### 2.4 Saved Dec 26 Baseline Screenshots (`~/Documents/Skydive/sentry-challenge-v2/screenshots/`)

| # | Filename | Tab | Exactly What It Shows (Pre-Fix 7-Span `11d28d1fd74a` Live Baseline) |
| :---: | :--- | :---: | :--- |
| **1** | `01-ai-agents-dashboard.png` | Tab 1 | **AI Agents Overview Dashboard** (`mira-agent`, `sentry-demo-local-ollama`): `14` `qwen3:1.7b` LLM calls (`8,264` tokens) and `28` tool calls (`14` `rag_oem_retrieval`, `14` `mcp.lookup_oem_fault_guidance`) across two Dec 25–26 7-trace live batches. |
| **2** | `02-before-trace-waterfall.png` | Tab 2 | **Before Trace (`9d985225706c450ba8fe84eb96110db1`)**: `3.73 s` root (`7` spans, release `11d28d1fd74a`), `rag_oem_retrieval` (`1.31 ms`), loopback HTTP `mira-mcp` (`0.78 ms`), `gen_ai.chat` (`3.71 s`, `428 in + 256 out = 684 total`, `No input for this span`). |
| **3** | `03-after-trace-waterfall.png` | Tab 3 | **After Trace (`a3af7b55dae640498bfac120527ace30`)**: `1.35 s` root (`7` spans, release `11d28d1fd74a`), `rag_oem_retrieval` (`1.69 ms`), loopback HTTP `mira-mcp` (`0.86 ms`), `gen_ai.chat` (`1.33 s`, `434 in + 86 out = 520 total`, `No input for this span`). |
| **4** | `04-conversations-view.png` | Tab 4 | **Sentry Conversations**: keyed HMAC `conv:...` IDs (`conv:639a2b5b6da9d423`, `conv:ce783a959ce9e25a`, `conv:0b3f92f3cb63eb89`), blank users (`—`), banner *"These conversations' inputs and outputs weren't captured"*, and `Estimated Cost: No data to plot` (local Ollama `$0.00` API spend). |
| **5** | `05-tool-span-attributes.png` | Tab 3 | **Tool Span Attributes (partial UI view)** on `a3af7b55...` -> `execute_tool rag_oem_retrieval` (`1.69 ms`), showing allowlisted structural metadata with no `gen_ai.tool.input` or `gen_ai.tool.output`. |
| **6** | `06-sentry-monitors.png` | Tab 5 | **Monitors** showing `MIRA — Inference Reasoning-Burn Token Waste` (`11391538`, `sentry-demo-local-ollama`, visibly fired `Critical · 1 alert`) and `MIRA — Degraded or Failing MCP / RAG Tool` (`11391537`, `staging`). |

---

## 3. 2:30 Demo Recording Script (Post-Fix v1 — Zero "Next Fix" Contradictions)

**Target runtime:** `2:30` (150 seconds — fits cleanly in the 2–3 minute window).
**Voice:** Plainspoken, zero-hype controls & maintenance technician tone.
**Beat 1 Terminal Command (pre-staged in `~/MIRA`, press `Enter` at `0:00` — `$0.00`, zero Sentry egress, zero secrets):**
```bash
env -u SENTRY_DSN python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --smoke-one
```
*(Or use `--trials 1` to show Before `0/1` -> After `1/1` live on camera.)*

| Timestamp | Tab / Visual | Spoken Script / Key Callouts |
| :---: | :--- | :--- |
| **`0:00–0:20`**<br>*Live Offline Run & Hook* | **Terminal (`~/MIRA`):** press `Enter` at `0:00` so the local offline run executes live on camera (`smoke_passed: true`, `18/18` checks, `verify_span_in_agent_trace: true`, `0` canary leaks). | "I'm a controls technician. If I ask about a drive fault, I want an answer I can verify in the OEM manual. In this controlled bench test on a simulated PowerFlex 525 Fault F004, MIRA already had the right manual page in its hands — and three times in a row it couldn't finish writing the answer." |
| **`0:20–0:40`**<br>*Controlled Completion Disclosure -> Tab 1* | Let Terminal JSON finish (`18/18` checks, `page_check_status: "matched"`, `verify_span_in_agent_trace: true`), then switch to **Tab 1 (AI Agents Overview)**. | "To be upfront: the prompt already supplies F004 UnderVoltage, Rockwell 520-UM001 page 161, and the three expected checks. That offline run stays local at zero cost. Here are our separate December 26 live Sentry traces on local `qwen3:1.7b`." |
| **`0:40–1:12`**<br>*Tab 2 Before Waterfall (`9d985225...`)* | **Tab 2 (Before Trace `9d985225...`, `3.73 s`):** trace `rag_oem_retrieval` (`1.31 ms`) -> loopback HTTP `mcp.lookup_oem_fault_guidance` running in a background thread (`0.78 ms`) -> `chat qwen3:1.7b` (`3.71 s`, `256/256` output tokens, `finish_reason: length`). | "In the saved Before trace, SQLite manual lookup took 1.31 milliseconds, and the loopback HTTP MCP server running in a background thread took 0.78 milliseconds — 2.09 milliseconds combined, plus about 18 milliseconds of harness overhead. The local model took 3.71 seconds of the 3.73-second turn. Sentry directly observed 256 of 256 output tokens, finish reason length, and an empty withheld reply — and MIRA flagged suspected reasoning-budget exhaustion without an exact hidden-token count from Ollama." |
| **`1:12–1:42`**<br>*Tab 3 After Waterfall (`a3af7b55...`) & Medians* | **Tab 3 (After Trace `a3af7b55...`, `1.35 s`):** highlight `rag 1.69 ms` and `mcp 0.86 ms` (slightly slower!), then `chat qwen3:1.7b` (`86` output tokens, `finish_reason: stop`, `1.33 s`). | "Same task, same tools, same 256-token cap — only setting `reasoning_effort` to `none`. Both tools actually got slightly slower: 1.69 and 0.86 milliseconds. Yet the model finished cleanly in 86 output tokens and 1.33 seconds, dropping the pictured turn to 1.35 seconds. Across all three December 26 live trials, complete replies rose from 0/3 to 3/3, median duration dropped 57.5 percent to 1.60 seconds, output tokens fell 66.4 percent, total tokens fell 24.0 percent, and local model API fees stayed $0.00." |
| **`1:42–2:04`**<br>*Tab 4 Conversations & Tab 5 Monitors* | **Tab 4 (Conversations):** *"inputs and outputs weren't captured"*, keyed HMAC `conv:...` IDs. **Tab 5 (Monitors):** Monitor `11391538` Critical `1 alert`. | "In Conversations, zero message text was captured — backed by 0 of 7 synthetic markers in our wire tests and 52,335 exported live bytes. In Monitors, rule 11391538 caught the Before runs and fired a Critical alert right inside Sentry." |
| **`2:04–2:30`**<br>*Red-Team Catch, Fix & Live Engine Wiring (Terminal / Test Proof)* | Switch back to **Terminal** showing `verify_span_in_agent_trace: true`, `page_check_status: "matched"`, and `123 passed` (including `test_sentry_verification_and_trace.py` + `test_sentry_engine_page_validation.py`). | "When we red-teamed our own checker with deliberately wrong manual pages — page 999 and page 1610 — both passed, and Sentry had already flushed before verification ran. So we fixed both before submitting, and wired that exact same in-trace `answer_verification` span into MIRA's live technician engine (`engine.py`) as well as this local demo, emitting fail-closed `mira.verify.*` metadata and an error status on any bad citation. Did it run, did it finish, and can I check the answer? Now all three live in one trace. Thanks for watching." |

---

## 4. Copy-Paste-Ready DEV `#sentrychallenge` Submission Post (Official Template)

> **Publishing checklist:** Copy the markdown below into DEV.to, upload your verified screenshots and video (Unlisted/Public, signed-out playback tested), verify zero `[INSERT ...]` placeholders remain, confirm zero DSNs/secrets/internal hostnames appear in any image or frame, and flip `published: false` -> `true` before **Sunday, Dec 27, 2026 11:59 PM PST**.

```markdown
---
title: "The manual lookup took 1.31 ms. Why couldn't my maintenance AI finish?"
published: false
tags: devchallenge, sentrychallenge, ai, observability
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

## What I Built

I'm a controls and maintenance technician building **MIRA** (**Maintenance Intelligence Resource Agent**), an industrial maintenance assistant meant to help technicians look up drive faults, manual pages, and troubleshooting checks without digging through binders at a panel.

When I ask about a variable frequency drive (VFD) fault, I want a short answer I can verify in the OEM manual. In this bench test, MIRA already had the right manual lookup in its hands — and three times in a row it couldn't finish writing the answer.

To trace why without connecting to real machinery or plant data, I ran a controlled bench test on a simulated **Allen-Bradley PowerFlex 525** VFD tripping on **Fault F004 (UnderVoltage)** against Rockwell manual **Publication `520-UM001O-EN-E`, p. 161** ([open Rockwell PDF, p. 161](https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf#page=161)).

Let me be upfront about what this experiment actually measures:

- **It is a controlled answer-completion test, not autonomous field diagnosis.** The benchmark's `system_prompt` already supplies `Fault F004 (UnderVoltage)`, manual citation `520-UM001 p.161`, and all three expected safe checks alongside the retrieved OEM and MCP blocks. It measures whether the local model can finish and accurately cite a grounded summary under a fixed `max_tokens=256` budget — not whether the model diagnoses PowerFlex 525 faults from memory.
- **Simulated fault, real local execution.** The asset (`SYNTH-VFD-00`) and operator identifiers are synthetic, while the runtime components are real: local **Ollama (`qwen3:1.7b`)** inference, a real local **SQLite FTS5** manual index (`rag_oem_retrieval`), and **Starlette `mira-mcp`** (`lookup_oem_fault_guidance`) invoked over **real loopback HTTP (`127.0.0.1`)**. In staging/production, `mira-mcp` deploys as its own service; in this self-contained demo harness, `_LoopbackMCPServer` runs Starlette/`uvicorn` inside an **in-process background thread** so the demo exercises the same loopback HTTP boundary and `sentry-trace`/`baggage` header propagation without extra host setup.
- **No machine connected and no certification claim.** No energized 480 V drive or live plant equipment was connected during this test. Nothing in this post is a production guarantee or electrical safety certification.

Each turn runs through five layers inside one Sentry trace:
1. **`mira-supervisor`** orchestrates retrieval, calls the local model, prepends a deterministic lockout/tagout (LOTO) warning banner (`hazard_banner()`) and verified OEM source footer on completed replies, and withholds incomplete or unverified replies.
2. **`rag_oem_retrieval`** queries MIRA's committed Rockwell PowerFlex 525 fault table in local SQLite FTS5.
3. **`mira-mcp` (`mcp.lookup_oem_fault_guidance`)** runs in an in-process background thread (`_LoopbackMCPServer`) serving `/api/oem/fault-guidance` over real loopback HTTP (`127.0.0.1`) with `sentry-trace` and `baggage` header propagation (`http.client` -> `http.server` -> `gen_ai.execute_tool mcp.lookup_oem_fault_guidance`), joining the server spans onto the parent `trace_id`.
4. **`InferenceRouter`** sends the grounded prompt to local loopback Ollama (`http://127.0.0.1:11434/v1/chat/completions`) and tags truncated or suspected reasoning-budget-exhaustion responses.
5. **`answer_verification`** (`execute_tool answer_verification`) runs **inside** the active agent span before the trace closes, enforcing **18 deterministic floor checks** (completeness, LOTO/3-minute DC bus discharge safety, and strict OEM manual publication + exact page matching on the raw model reply) and emitting fail-closed `mira.verify.*` metadata directly into the Sentry waterfall.

## Demo

[INSERT UNLISTED/PUBLIC VIDEO EMBED]

> **For judges (no login required):** You do not need access to our Sentry account to review this entry. You can watch the demo video above, inspect the saved Sentry screenshots inline below, or run the exact `$0.00` offline reproduction commands under `## Code`.

## Code

All tracing instrumentation, 69-key metadata-only privacy scrubbers, router truncation guards, the 18-check in-trace verifier, and the `$0.00` local-Ollama benchmark live publicly in **[`Mikecranesync/MIRA`](https://github.com/Mikecranesync/MIRA)**:

- Single shared pure-stdlib OEM manual/page verifier (used by both live `engine.py` and the local demo, zero duplicated regexes): `mira-bots/shared/citation_verifier.py`
- Live production Supervisor with ADR-0040 in-trace `answer_verification`: `mira-bots/shared/engine.py`
- Local `$0.00` Ollama benchmark, SQLite lookup, in-process background-thread loopback MCP server, and 18-check in-trace verifier: `tools/sentry_demo/local_ollama_demo.py`
- Router truncation and suspected reasoning-burn tagging: `mira-bots/shared/inference/router.py`
- Core Sentry SDK 3.1 tracing, 69-key allowlist, fail-closed `mira.verify.*` clamping, and transport sanitizer: `mira-bots/shared/sentry_agent_tracing.py`
- MCP tracing middleware and `@wrap_mcp_tool`: `mira-mcp/sentry_mcp_tracing.py`
- Adversarial page-number, live-engine, in-trace hierarchy, and serialized wire-envelope privacy tests: `mira-bots/tests/test_sentry_verification_and_trace.py`, `mira-bots/tests/test_sentry_engine_page_validation.py`, `mira-bots/tests/test_sentry_hardening_and_router.py`, `mira-mcp/tests/test_sentry_mcp_privacy_and_scope.py`

**Commit & capture lineage (explicitly reconciled):** The live Sentry screenshots below were captured on **December 26 (`07:23:22–07:23:41Z` / `02:23 AM EST`)** on pre-merge PR `#6689` commit `11d28d1fd74a` (`9` checks, `7` spans per turn, visible in the waterfall release badge) — more than 3.6 hours before PR `#6689` squash-merged at `4fedd324a` and released as `v3.505.1` (`a3f412588`, `15` checks, `7` spans). Following our offline red-team audit, Wave 1 (`fix/sentry-v1-checker-trace` @ `384ba799c`) upgraded the demo verifier to **18 checks** and moved verification **inside** the active trace (**8 spans per turn**), and Wave 2 (`feat/engine-in-trace-page-validation` @ `631afa27b`) extracted the shared verifier into `mira-bots/shared/citation_verifier.py` and wired `execute_tool answer_verification` into MIRA's live production `mira-bots/shared/engine.py` — verified by **123/123** `mira-bots` Sentry tests, **10/10** `mira-mcp` tests, **290/290** engine/citation regression tests, and fresh `$0.00` offline local-Ollama runs.

### Reproducing Locally (`$0.00`, No Login Required)

With Python 3.12+, `sentry-sdk>=3.0,<4.0`, and local Ollama (`ollama pull qwen3:1.7b`), you can replay the post-fix 8-span verification check and 3-trial Before/After benchmark with zero external network egress:

```bash
# 1. Single verified turn with in-trace answer_verification + wire-envelope audit
env -u SENTRY_DSN python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --smoke-one

# 2. 3-trial paired Before/After local-Ollama benchmark + wire-envelope audit
env -u SENTRY_DSN python -m tools.sentry_demo.run_demo \
  --mode offline --local-ollama --model qwen3:1.7b --max-tokens 256 --trials 3

# 3. Deterministic mock-LLM offline smoke (requires no Ollama)
python -m tools.sentry_demo.run_demo --mode offline
```

## How I Traced My Agent with Sentry

MIRA does not use an external agent wrapper framework, so we instrumented the pipeline directly with Python **`sentry-sdk==3.1.0`** emitting OpenTelemetry `gen_ai.*` spans (falling back to a zero-egress no-op whenever `SENTRY_DSN` is unset):

- **`gen_ai.invoke_agent`** (`invoke_agent mira-supervisor`) wraps the full turn with a keyed HMAC-SHA256 `gen_ai.conversation.id` (`conv:...`), safety tier, git release, and summary verification attributes (`mira.verify.passed`, `mira.verify.citation_ok`, `mira.verify.page_check_status`, `mira.verify.failed_count`).
- **`gen_ai.execute_tool`** traces local SQLite retrieval (`execute_tool rag_oem_retrieval`), the loopback HTTP MCP tool (`execute_tool mcp.lookup_oem_fault_guidance`, joined onto the parent `trace_id` via `sentry-trace` and `baggage` headers), **and** in-trace answer verification (`execute_tool answer_verification`).
- **`gen_ai.chat`** (`chat qwen3:1.7b`) records the local Ollama call, token counts (`input`, `output`, `total`), `gen_ai.response.finish_reasons`, `mira.inference.truncated`, and `mira.inference.reasoning_burn`.

Each post-fix traced turn produces this **8-span tree** (5 AI spans + 3 HTTP/ASGI spans, sharing one `trace_id`):

```text
gen_ai.invoke_agent   invoke_agent mira-supervisor
├── gen_ai.execute_tool   execute_tool rag_oem_retrieval
├── http.client           POST http://[IP]:<port>/api/oem/fault-guidance
│   └── http.server       /api/oem/fault-guidance  [mira-mcp, bg thread]
│       └── gen_ai.execute_tool   execute_tool mcp.lookup_oem_fault_guidance
├── gen_ai.chat           chat qwen3:1.7b
│   └── http.client       POST http://[IP]:11434/v1/chat/completions
└── gen_ai.execute_tool   execute_tool answer_verification   [in-trace 18-check verdict]
```

*(The historic Dec 26 screenshots below show the 7-span `11d28d1fd74a` baseline captured before we added `execute_tool answer_verification` as the 8th span.)*

### Four Sentry SDK 3.1 & Monitor Lessons

1. **`before_send_span` fails open on exception:** In `sentry-sdk 3.x`, raising inside `before_send_span` reverts to the unfiltered span, so we wrap it fail-closed to return a fresh `{"name": "[REDACTED_SPAN]", "attributes": {}}` skeleton.
2. **String `trace_propagation_targets` match substrings:** Plain strings like `"localhost"` match hostile subdomains or query params, so we compile anchored exact-origin regexes instead.
3. **Envelope trace headers bypass span scrubbing:** `_ScrubbingHttpTransport` sanitizes `envelope.headers["trace"]["transaction"]` and pseudonymizes `user_id` right before wire egress.
4. **Streaming-span Monitors require typed boolean tags (and `MCPIntegration` pins `mcp>=2.0`):** Switching to `span.op:gen_ai.chat (tags[mira.inference.reasoning_burn,boolean]:true OR tags[mira.inference.truncated,boolean]:true)` fired Monitor **`11391538`** immediately; because `fastmcp 3.3` pins `mcp<2.0`, runtime uses `SentryTraceMiddleware` + `@wrap_mcp_tool` while native `MCPIntegration` runs in an isolated `mcp>=2.0` CI job.

[INSERT SCREENSHOT 1: 01-ai-agents-dashboard.png]
*Sentry AI Agents Overview (`mira-agent`, `sentry-demo-local-ollama`): 14 local `qwen3:1.7b` model calls (`8,264` tokens) and 28 tool calls (`14` `rag_oem_retrieval` + `14` `mcp.lookup_oem_fault_guidance`) across two Dec 25–26 7-trace live batches on commit `11d28d1fd74a`.*

## What the Traces Showed

### Was the manual lookup slowing us down?

No. In the pictured Dec 26 Trial 3 Before trace (`9d985225...`), local SQLite retrieval (`rag_oem_retrieval`) finished in **`1.31 ms`**, and loopback HTTP MCP (`mcp.lookup_oem_fault_guidance`, in `_LoopbackMCPServer`'s background thread) finished in **`0.78 ms`** — **`2.09 ms` combined**, plus **`17.62 ms`** of local Python/HTTP harness overhead. The local model call (`gen_ai.chat`) took **`3,714.6 ms` (`3.71 s`) out of `3,734.3 ms` (`3.73 s`)** — over 99% of the turn.

### Why didn't the answer finish?

Separating what Sentry **observed directly** from what MIRA **inferred**:

- **Directly observed in Sentry:** `gen_ai.chat` recorded **`428` input + `256` output = `684` total tokens**, hit the exact `max_tokens=256` ceiling with **`gen_ai.response.finish_reasons: ["length"]`**, and produced an **empty visible reply** (withheld so no fragment reaches a technician).
- **Inferred by MIRA's router:** Seeing `finish_reason="length"` alongside reasoning fields/markers, `InferenceRouter` tagged `mira.inference.truncated=true` and `mira.inference.reasoning_burn=true` for **suspected reasoning-budget exhaustion**. Ollama does not report an exact hidden-reasoning token count inside that 256-token budget, so we treat reasoning burn as an inferred diagnosis backed by the controlled intervention below.

### What changed?

Keeping the exact same F004 task, controlled prompt, tools, `max_tokens=256` cap, and `reasoning_retry=False`, we changed only **`reasoning_effort="none"`** (after empirically finding that Ollama's `/v1/chat/completions` ignored both `/no_think` and `"think": false`).

In the pictured Trial 3 pair (`9d985225...` -> `a3af7b55...`), **both tools actually got slightly slower** (`1.31 -> 1.69 ms` SQLite, `0.78 -> 0.86 ms` MCP), while `gen_ai.chat` dropped from **`3.71 s -> 1.33 s`** (`-2.38 s`), output tokens fell **`256 -> 86` (`-66.4%`)**, total tokens fell **`684 -> 520` (`-24.0%`, input `428 -> 434`)**, and root duration fell **`3.73 s -> 1.35 s` (`-63.8%`)**.

## Traces and Screenshots

[INSERT SCREENSHOT 2: 02-before-trace-waterfall.png]
*Before trace waterfall (`9d985225706c450ba8fe84eb96110db1`, Dec 26 `07:23:38Z`, pre-merge `11d28d1fd74a`, `7` spans): root `3.73 s`, `rag_oem_retrieval` `1.31 ms`, loopback HTTP `mira-mcp` `0.78 ms`, `gen_ai.chat` `3.71 s` (`428 in + 256 out = 684 total`, `finish_reason: length`, `No input for this span`).*

[INSERT SCREENSHOT 3: 03-after-trace-waterfall.png]
*After trace waterfall (`a3af7b55dae640498bfac120527ace30`, Dec 26 `07:23:41Z`, pre-merge `11d28d1fd74a`, `7` spans): root `1.35 s`, `rag_oem_retrieval` `1.69 ms`, loopback HTTP `mira-mcp` `0.86 ms`, `gen_ai.chat` `1.33 s` (`434 in + 86 out = 520 total`, `finish_reason: stop`, `No input for this span`).*

### Separate Verified Runs (Never Blended)

| Dataset | Before (`thinking` ON, `max_tokens=256`) | After (`reasoning_effort="none"`, `max_tokens=256`) | Measured Delta |
|---|---|---|---|
| **Dec 26 Live Sentry 3-Trial Medians** (`11d28d1fd74a`, 7 spans, 9 checks) | Root `3,765.1 ms` · Out `256` · Total `684` · **`0/3`** complete | Root `1,601.5 ms` · Out `86` · Total `520` · **`3/3`** complete | Root **`-57.5%`** · Out **`-66.4%`** · Total **`-24.0%`** · **`0/3 -> 3/3`** |
| **Dec 26 Trial 3 Pictured Pair** (`9d985225...` -> `a3af7b55...`) | Root `3,734.3 ms` (`3.71 s` chat) · Tools `2.09 ms` + `17.62 ms` harness | Root `1,350.6 ms` (`1.33 s` chat) · Tools `2.55 ms` + `18.31 ms` harness | Root **`-63.8%`** (`-2.38 s`) |
| **Post-Fix Offline 3-Trial Local-Ollama** (`fix/sentry-v1-checker-trace`, **8 spans**, **18 checks**, `$0.00`) | Wall `3,954.9 ms` · Out `256` · Total `673` · **`0/3`** complete | Wall `1,418.3 ms` · Out `91` · Total `514` · **`3/3`** complete (`18/18` checks in-trace) | Wall **`-64.1%`** · Out **`-64.5%`** · Total **`-23.6%`** · **`0/3 -> 3/3`** · `0` leaks |

### Scope and Limitations

This benchmark covers **one controlled synthetic completion task** (`SYNTH-VFD-00`, PowerFlex 525 `F004`) run in fixed Before-then-After order on one local Mac with `qwen3:1.7b` (`$0.00` API fees; local hardware/electricity still apply). It proves how Sentry surfaced a tight-cap completion failure, how `reasoning_effort="none"` resolved it, and how in-trace verification catches bad citations — it does not claim general field reliability or safety certification.

## Bonus

### 1. Metadata-Only Privacy, Conversations & Active Monitors

> **On a plant floor, an empty prompt panel in cloud telemetry isn't missing setup — it's the requirement.** MIRA disables all 12 `sentry-sdk 3.1.0` `data_collection` buckets and enforces a strict **69-key allowlist** (`MIRA_SENTRY_METADATA_ONLY=1`) so raw prompts, tool payloads, PLC IPs, work orders, and phone numbers stay local while traces, token counts, and verification verdicts flow to Sentry.

[INSERT SCREENSHOT 4: 04-conversations-view.png]
*Sentry Conversations: turns group under keyed HMAC-SHA256 pseudonyms (`conv:...`) with blank user IDs (`—`), confirming "These conversations' inputs and outputs weren't captured" and `No data to plot` for cloud cost (`$0.00` local Ollama).*

[INSERT SCREENSHOT 5: 05-tool-span-attributes.png]
*Partial UI Attributes view on `execute_tool rag_oem_retrieval` (`1.69 ms`), showing allowlisted structural metadata with zero `gen_ai.tool.input` or `gen_ai.tool.output`. Byte-level privacy proof comes from serialized `envelope.serialize()` wire tests plus a `52,335`-byte live Sentry span export audit (`0` of `7` synthetic markers, `0` disallowed keys).*

[INSERT SCREENSHOT 6: 06-sentry-monitors.png]
*Sentry Monitors: `MIRA — Inference Reasoning-Burn Token Waste` (`11391538`, `sentry-demo-local-ollama`) evaluated the live Before traces and fired an in-app `Critical` alert (`1 alert`), while `MIRA — Degraded or Failing MCP / RAG Tool` (`11391537`) watches `staging`. (External Slack/email routing was intentionally left unconnected.)*

### 2. Red-Teaming Our Own Checker Caught Two Real Bugs — So We Fixed Both Inside Sentry

After the Dec 26 traces looked clean, we ran an adversarial offline fixture experiment feeding deliberately wrong manual page numbers (`p.999`, missing page, `p.1610` even with `"PowerFlex 525"` removed, mixed/range pages `pp. 161-162`, and conflicting manual IDs) to `verify_maintenance_answer()`. None of the 6 recorded Sentry runs contained wrong pages — but our red-team immediately exposed **two real bugs**:

1. **Loose citation & page-number checking:** The original 2-line check (`"520-um001" in model_lower and ("161" in model_lower or "powerflex 525" in model_lower)`) let `"PowerFlex 525"` bypass `p.999` or a deleted page, and let bare `"161"` match `"1610"` as a substring even with the drive name removed.
2. **Post-flush verification blindness:** The root `gen_ai.invoke_agent` span closed and `sat.flush_sentry()` ran **before** `verify_maintenance_answer()` executed — so Sentry saw that the turn ran and stopped cleanly, but never received the verification verdict or caught citation failures in the waterfall.

Instead of shipping with two known holes, **we fixed both before submitting — and wired the exact same shared verifier into MIRA's live production technician engine (`mira-bots/shared/engine.py`)** (backed by `69` adversarial/wire tests in `test_sentry_verification_and_trace.py` and `10` live-engine tests in `test_sentry_engine_page_validation.py`, bringing the `mira-bots` Sentry suite to **123/123 passing**, `mira-mcp` to **10/10**, and all 10 engine/citation regression suites to **290/290**):

| Adversarial Citation Fixture (Valid Source Footer Still Intact) | Pre-Fix (`11d28d1fd74a` / `v3.505.1`) | Post-Fix (`18` Checks + In-Trace Span) | In-Trace Sentry Verdict (`execute_tool answer_verification`) |
|---|---|---|---|
| **Control — Exact `520-UM001 p.161`** | `PASS` | **`PASS` (`18/18`)** | `mira.verify.passed: true`, `mira.verify.page_check_status: "matched"`, `mira.tool.status: "ok"` |
| **Changed `p.161` -> `p.999`** | FALSE PASS | **`REJECTED`** | `status: "error"`, `mira.verify.passed: false`, `mira.verify.citation_ok: false`, `mira.verify.page_check_status: "wrong_page"`, `mira.tool.degraded_reason: "citation_mismatch"`, `error.type: "CitationVerificationError"` |
| **Deleted `p.161` completely** | FALSE PASS | **`REJECTED`** | `status: "error"`, `mira.verify.page_check_status: "missing_page"`, `mira.tool.degraded_reason: "citation_mismatch"` |
| **Changed `p.161` -> `p.1610` (no `"PowerFlex 525"`)** | FALSE PASS | **`REJECTED`** | `status: "error"`, `mira.verify.page_check_status: "wrong_page"`, `mira.tool.degraded_reason: "citation_mismatch"` |
| **Mixed / range pages (`p.161 and p.999`, `pp. 161-162`)** | FALSE PASS | **`REJECTED`** | `status: "error"`, `mira.verify.page_check_status: "extra_ungrounded_page"`, `mira.tool.degraded_reason: "citation_mismatch"` |
| **Conflicting manual ID (`520-UM999` / `22B-UM001`)** | Partial | **`REJECTED`** | `status: "error"`, `mira.verify.page_check_status: "wrong_manual_doc"`, `mira.tool.degraded_reason: "citation_mismatch"` |
| **Truncated / empty Before reply (`length`)** | Rejected post-flush | **`REJECTED` in-trace** | `status: "error"`, `mira.verify.passed: false`, `mira.verify.page_check_status: "empty_reply"`, `mira.tool.degraded_reason: "verification_failed"`, `error.type: "AnswerVerificationError"` |

What changed in code:
- **Single shared OEM verifier (`mira-bots/shared/citation_verifier.py`):** Pure-stdlib module shared by both `mira-bots/shared/engine.py` and `tools/sentry_demo/local_ollama_demo.py` (zero duplicated regexes). Evaluates `raw_model_reply` and final reply against retrieved manual doc IDs & page numbers, rejecting `p.999`, `p.1610`, `p.0161`, `p.161.2`, `p:999`, `p#999`, mixed/range pages (`pp. 161-162`, `pages 161, 165`), missing pages, and conflicting manual IDs (`520-UM999`, `22B-UM001`) while preserving industrial continuations (`, 480V`, `, 0V DC`, `, 3-minute wait`). In the local demo, `verify_maintenance_answer()` enforces **18** checks (`has_oem_manual_doc`, `has_exact_oem_page`, `no_wrong_oem_page` combined into `has_oem_citation`), removes a stray `(520-UM001 p.160)` from MCP `corrective_actions`, fixes footnote-annotated fault indexing (`F059(3)` -> `162`, `F091(3)` -> `163`), and rejects decimal non-3-minute discharge waits (`2.5 min`, `3.5 min`).
- **Live production `Supervisor.process_full()` + ADR-0040 compliance (`mira-bots/shared/engine.py`):** Emits `execute_tool answer_verification` inside the active `invoke_agent mira-supervisor` trace before `root_span` closes across Telegram, Slack, and FastAPI `mira-pipeline`. General help with zero retrieved manual pages stays non-blocking (`page_check_status: "not_applicable"`, `mira.verify.passed: true`), fabricated page citations without grounded pages are flagged (`page_check_status: "ungrounded_page_citation"`, `failed_checks: "no_ungrounded_page_citation"`), and wrong/extra/missing pages against retrieved manual chunks are flagged in-trace (`citation_mismatch` / `CitationVerificationError`) without blocking live technician help.
- **In-trace child span + fail-closed metadata allowlist:** `execute_tool answer_verification` runs strictly inside `invoke_agent mira-supervisor` (`trace_id == root.trace_id`, `parent_span_id == root.span_id`, finishing before `root_span` closes and `flush_sentry()` runs). All **9** `mira.verify.*` keys are synced across all 3 allowlists (`69` keys total, `10` page-check statuses, `2` scopes `automated_checks_only | engine_citation_check`, `20` check names) with fail-closed enum/type clamping under `MIRA_SENTRY_METADATA_ONLY=1` — leaking **0** raw replies, page excerpts, or privacy canaries.
- **New Sentry Alert Rule for failed in-trace verification:**
  ```text
  span.op:gen_ai.execute_tool tags[gen_ai.tool.name,string]:answer_verification (tags[mira.verify.passed,boolean]:false OR tags[mira.tool.status,string]:degraded OR span.status:internal_error OR span.status:unknown_error)
  ```
  *(Or isolate wrong/missing OEM pages specifically with `tags[mira.verify.citation_ok,boolean]:false OR tags[mira.tool.degraded_reason,string]:citation_mismatch`.)*

That gives me a separate, machine-verified answer to all three questions inside a single Sentry trace:

**Did it run? Did it finish? Can I check the answer? Now all three show up in the waterfall — with zero plant data leaving the box.**

*AI disclosure: I used AI tools to help analyze the code, run isolated tests, and draft this article.*
```

---

## 5. External Local V2 Staging Sync Status (`~/Documents/Skydive/sentry-challenge-v2/`)

All four local staging text/script files in `~/Documents/Skydive/sentry-challenge-v2/` have been synced directly to match Wave 1 (`384ba799c`) and Wave 2 (`631afa27b`):
1. `DEV-SUBMISSION-DRAFT-V2.md` — updated with the verified Wave 1 + Wave 2 fix story, shared `citation_verifier.py`, ADR-0040 live `engine.py` wiring, 8-span trace tree, Monitor 3 Spans query, and `123` / `10` / `290` test counts (zero deferred-fix text).
2. `TELEPROMPTER-SCRIPT-V2.md` — updated Beat 8 and guardrails for clean on-camera Skydive recording of the fixed state (`18/18` checks + live `engine.py` in-trace verification).
3. `MIRA-Sentry-Demo-V2-Template.srt` — matched word-for-word to the updated `TELEPROMPTER-SCRIPT-V2.md` (16 cues).
4. `V2-MANIFEST-AND-CHECKLIST.md` — updated commit timeline (`11d28d1fd74a` -> `4fedd324a` / `v3.505.1` -> `384ba799c` -> `631afa27b`), Finding #7/#8 resolved status, and optional 1-command live Sentry capture note for refreshing screenshots `02`, `03`, and `06` with the 8th span and Monitor 3.
