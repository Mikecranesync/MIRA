# Claude / Anthropic Retirement Inventory (`#6594` / `CRA-317`)

**Owner Decision:** `Mikecranesync/MIRA#6594` (effective `2026-12-15`, clarified `2026-12-18`).
**Policy:** Claude is retired across MIRA. **Codex** and **Google Antigravity** are the active development tools; **OpenAI API** (verified credits) is the preferred Voice runtime with zero Claude/Anthropic fallbacks. Historical receipts, legacy shims, and archived fixtures are preserved for auditability.
**Inventory Baseline:** `Mikecranesync/MIRA` `origin/main` @ `f3a4e70f3` (`2026-12-26`).

---

## 1. Active Governance & Workflow Updates Completed in This PR

| File | Previous Active Claude Reference | Resolution |
| :--- | :--- | :--- |
| `DELIVERY.md` | Dated `2026-11-27`; assigned active `CHARLIE Claude`, `BRAVO Claude`, `Claude Desktop` coordinator, and Claude/Codex review split; linked retired `.claude/rules/multi-session-protocol.md` | Updated active lanes to **Codex + Antigravity** (`CHARLIE-CODEX`, `CHARLIE-ANTIGRAVITY`, `BRAVO-CODEX`, `BRAVO-ANTIGRAVITY`), updated coordinator/review wording, linked `.agents/rules/03-session-and-tdd-protocol.md`, and preserved historical `#5232` lane-tag notes. |
| `AGENTS.md` | Named `Claude Desktop` in active convergence loop and `Claude` as an active PR lifecycle agent | Updated active coordination and PR lifecycle roles to **Codex + Antigravity** while preserving the 5-line `CLAUDE.md` compatibility shim and historical `paperclip` archive entry (stays within `<= 140`-line budget in `tests/test_agents_md_portability.py`). |
| `docs/ORCHESTRATOR.md` | Designated a cloud `Claude` session as orchestrator, `Claude Desktop` as coordinator, and Claude Code native messaging as an active channel | Updated active orchestrator/coordinator roles and channels to **Codex + Antigravity** + `claude-peers` + `#5232` (with Linear read-only unless authorized) while preserving the historical `2026-11-27` adoption record. |
| `docs/FLEET_ARCHITECTURE.md` | Listed `claude.ai` orchestrator and Claude-to-Claude native messaging (`~/.claude/settings.json`) as active required components | Updated active fleet coordination layer to **Antigravity + Codex + `claude-peers` + GitHub `#5232`** (keeping Linear read-only unless Mike separately authorizes an update), marking legacy Claude Code native messaging retired per `#6594`. |
| `.agents/rules/05-unified-ui-cutover.md` | Lines 210 & 221 stated `Claude owns implementation and remediation` and `Claude/subagent review output` | Updated to role-based `assigned implementer (Antigravity or separate worker)` and `Author/subagent review output` while keeping independent Codex exact-head merge gate intact. |
| `wiki/hot.md` | Top entry stale since `2026-11-28` | Prepended `2026-12-26` build/Linear/governance snapshot preserving all prior historical entries below. |

---

## 2. Verified Already Zero-Claude / Zero-Anthropic

- **MIRA Voice (`mira-voice-twilio/`):** Verified **zero** runtime Anthropic/Claude packages, imports, or env vars. Enforced by automated guard tests:
  - `mira-voice-twilio/tests/test_clean_install_imports.py`
  - `mira-voice-twilio/tests/test_ov_ui_and_readme.py`
  - `mira-voice-twilio/tests/test_w10_ops_contracts.py` (`test_zero_anthropic_claude_langchain_deps`, `test_zero_claude_or_anthropic_env_vars`)
  - `mira-voice-twilio/tests/test_w7_scaffold.py` (`test_zero_claude_or_anthropic_references_in_package`)
- **Primary Inference Router (`mira-bots/shared/inference/router.py`):** Anthropic removed in PR `#610`; live cloud cascade is OpenAI → OpenRouter.
- **CI Automated Code Review (`.github/workflows/code-review.yml`):** Already runs Groq → Cerebras → Gemini with zero Anthropic calls (only a cosmetic `/tmp/claude-review.md` temp filename and footer note remain; left untouched in this docs PR because the workflow carries pre-existing `actionlint`/shellcheck warnings on lines 32/43/70/184).
- **Consolidated Rules (`.agents/rules/`):** Legacy `.claude/rules/*.md` already removed and enforced empty by `tests/test_agents_md_portability.py::test_legacy_claude_rules_directory_has_no_rule_files`.

---

## 3. Repository-Wide Executable Anthropic / Claude Dependency Ledger (Flagged for Owner Decision)

**Scan scope & method:** Repository-wide `git grep` at `origin/main` (`f3a4e70f3`) across executable code (`*.py`, `*.ts`, `*.tsx`, `*.js`, `*.mjs`, `*.sh`), package manifests (`*requirements*.txt`, `*pyproject.toml`, `package.json`), Docker/Compose files (`Dockerfile*`, `docker-compose*.yml`), and workflows (`.github/workflows/*`), matching `import anthropic`, `from anthropic`, `api.anthropic.com`, `ANTHROPIC_API_KEY`, `CLAUDE_MODEL`, `CLAUDE_BIN`, and `claude-*` model identifiers (excluding tests, historical fixtures, docs, and archived `paperclip/`). Runtime usage frequency in production/off-host crons is marked `unverified` where not proved from repo code alone.

Per `#6594` (*"Where a non-Voice runtime still depends on Claude, flag it for an explicit replacement decision rather than silently rerouting live traffic or breaking a release"*), none of these executable paths were silently mutated in this governance PR. **Do not revoke `ANTHROPIC_API_KEY` globally before resolving or retiring the active/required entries below:**

### 3A. Runtime, Service, Packaging & Compose Consumers

| Path & Evidence | Classification | Current Behavior | Follow-Up Owner Decision |
| :--- | :--- | :--- | :--- |
| `printsense/interpret.py:50,60,355,721,749`, `mira-bots/shared/engine.py:1877,1906`, `mira-bots/telegram/bot.py:2243` | **Optional fallback** | Default `PRINT_VISION_PROVIDER` is `openai` (since `2026-07-16`), and CI (`printsense-grader-gate.yml`) omits the `anthropic` SDK; however `"anthropic"` (`claude-opus-4-8`) stays selectable and in the fallback tuple at `interpret.py:749`. | Dedicated runtime PR to remove `"anthropic"` fallback & rename legacy `_interpret_print_anthropic*` helpers with PrintSense regression tests. |
| `printsense/requirements.txt:11`, `mira-bots/telegram/requirements.txt:21`, `mira-bots/slack/requirements.txt:17`, `tools/requirements.txt:3` (`mira-bots/telegram/Dockerfile:12`) | **Optional SDK packaging** | Installs the `anthropic` SDK behind opt-in knobs (not invoked by default; `PRINT_VISION_PROVIDER` defaults to `openai`). | Remove SDK pins once 3A/3B consumers are retired or ported. |
| Default root deployment (`docker-compose.yml:8–16` `include:`): `mira-core/docker-compose.yml:179–180` (`mira-pipeline`), `mira-bots/docker-compose.yml:23–24` (`*bot-common-env` → `telegram-bot`, `slack-bot`, `teams-bot`, `whatsapp-bot`, `reddit-bot`), `mira-crawler/docker-compose.yml:37–38` (`mira-celery-worker`) | **Default-deploy env passthrough (mixed consumption)** | Distributes `ANTHROPIC_API_KEY` and `CLAUDE_MODEL` across the default Compose stack: `mira-pipeline` and dormant bots are **passthrough-only** (no active Anthropic calls); `telegram-bot`/`slack-bot` consume only if `PRINT_VISION_PROVIDER=anthropic`; `mira-celery-worker` actively consumes via `mira-crawler/tasks/linkedin.py`. | Strip `ANTHROPIC_API_KEY`/`CLAUDE_MODEL` from all three included Compose manifests in an authorized retirement PR after resolving `linkedin.py` and PrintSense. |
| Overlay Compose manifests: `docker-compose.saas.yml:33–34,326,444`, `docker-compose.staging-vps.yml:682`, `docker-compose.pathb.yml:35` | **Overlay env passthrough** | Passes `ANTHROPIC_API_KEY` (and `CLAUDE_MODEL` in `docker-compose.saas.yml:34`) into SaaS, staging-VPS, and Path B containers behind opt-in knobs. | Remove env passthrough alongside default Compose cleanup. |
| `mira-crawler/tasks/linkedin.py:31,161-164,185`, `mira-crawler/celery_app.py:45`, `mira-crawler/celeryconfig.py:265` | **Registered Celery worker task — required key (external schedule & prod activity unverified)** | Worker task `linkedin.draft_post` posts to `api.anthropic.com/v1/messages` (default `claude-sonnet-4-6`) and returns an error if `ANTHROPIC_API_KEY` is unset. Excluded from the repo's Celery Beat `beat_schedule` (`celeryconfig.py` has no `linkedin.draft_post` entry); `celeryconfig.py:265` notes external Trigger.dev scheduling (Mon/Wed/Fri 12:00 UTC), which is not defined in tracked repo code and must be verified externally in Trigger.dev before credential retirement. | Verify & disable/port any live Trigger.dev schedule externally, then port `linkedin.py` to OpenAI/free cascade or retire the worker task. |
| `mira_copy/client.py:31-33,150,158` | **Optional selectable provider** | Default `COPY_PROVIDER` is `cerebras` (free), with `groq` and selectable `"claude"` (`api.anthropic.com/v1/messages`, `ANTHROPIC_API_KEY`, default `claude-sonnet-4-6`). | Remove `"claude"` provider branch in a dedicated `mira_copy` PR. |
| `mira-crawler/agents/self_healer.py:146` | **Passive env-check allowlist** | Lists `ANTHROPIC_API_KEY` as one of 6 `any_of` LLM keys in `mira-ask` health checks; makes no Anthropic API calls itself. | Drop `ANTHROPIC_API_KEY` from the `mira-ask` `any_of` tuple in a crawler cleanup PR. |

### 3B. Manual / Offline Ingestion, Content & Active-Learning Scripts

| Path & Evidence | Classification | Current Behavior | Follow-Up Owner Decision |
| :--- | :--- | :--- | :--- |
| `mira-core/scripts/extract_fault_codes.py:35,86-89,167,174-175` | **Manual CLI — required key (usage unverified)** | Exits if `ANTHROPIC_API_KEY` is unset; posts chunks to `api.anthropic.com/v1/messages` (default `claude-sonnet-4-6`). | Port to OpenAI/Gemini or archive if fault-code extraction is superseded. |
| `mira-core/scripts/ingest_equipment_photos.py:74,186,813` | **Manual CLI — required key (usage unverified)** | Lazy-imports `anthropic` for equipment-photo vision classification (`CLAUDE_MODEL`, default `claude-sonnet-4-20250514`). | Port to OpenAI vision or retire. |
| `mira-core/scripts/survey_equipment_photos.py:32,166,386,396-398` | **Manual CLI — required key (usage unverified)** | Top-level `import anthropic`; requires `ANTHROPIC_API_KEY` (`claude-haiku-4-5-20251001`). | Port or archive after photo survey is complete. |
| `mira-core/scripts/build_case_corpus.py:134,152-153,177,182` | **Manual CLI — optional mode** | `--seed-only` has zero Anthropic calls; Reddit-thread structuring mode imports `anthropic` and requires `ANTHROPIC_API_KEY` (`claude-haiku-4-5-20251001`). | Port Reddit-structuring path or restrict to `--seed-only`. |
| `tools/google_photos_ingest.py:40,241,285-287` | **Manual CLI — required key (usage unverified)** | Imports `anthropic` for nameplate filtering (`claude-sonnet-4-20250514`). | Port to OpenAI vision or archive. |
| `tools/hybrid_classify_takeout.py:204,207,237-243,263` | **Manual CLI — optional Stage 3** | Stages 1–2 are local/free; Stage 3 imports `anthropic` (`claude-sonnet-4-20250514`) if `ANTHROPIC_API_KEY` is set. | Port Stage 3 or archive. |
| `marketing/comic-pipeline/scripts/generate_vfd_comic.py:42,440,445,523-526` | **Manual CLI — required key (usage unverified)** | Top-level `import anthropic`; raises if `ANTHROPIC_API_KEY` is unset (`claude-haiku-4-5-20251001`). | Port focal calibration to OpenAI vision or archive. |
| `mira-bots/tools/active_learner.py:43-44,114,625`, `mira-bots/tools/fix_proposer.py:49-50,321,362,635`, `mira-bots/tools/synthetic_pair_gen.py:37-38,164-165,362-364` | **Manual/batch CLIs — required key (cron usage unverified)** | Post to `api.anthropic.com/v1/messages` with `ANTHROPIC_API_KEY` (default `claude-sonnet-4-6`). | Port to OpenAI/Codex or retire. |

### 3C. Offline Benchmarks, Live RAG Evals & Measurement Harnesses (Zero Live Production Traffic)

| Path & Evidence | Classification | Current Behavior | Follow-Up Owner Decision |
| :--- | :--- | :--- | :--- |
| `evals/query_stub.py:101,149-160,179-180`, `evals/run_eval.py:12,127` | **Live RAG eval runner — optional key (silent degradation if unset)** | `query_stub.py --live` reads `ANTHROPIC_API_KEY` and posts to `api.anthropic.com/v1/messages` (default `CLAUDE_MODEL=claude-sonnet-4-6`); if unset, logs a warning and degrades to contexts-only answers (`run_eval.py` documents `ANTHROPIC_API_KEY` as a live-eval env var). | Port `evals/query_stub.py --live` to MIRA's OpenAI/free inference router before retiring `ANTHROPIC_API_KEY`. |
| `tools/benchmarks/competitive_advantage_eval.py:145-149,754,785-795,942-943,1080-1115` | **Optional competitor/model benchmark runner (paid execution gated)** | Implements a selectable `"anthropic"` HTTP runner (`ANTHROPIC_API_KEY`, default `claude-3-5-haiku-latest`) alongside OpenAI/Gemini for explicit live paid benchmark runs; requires key only when Anthropic arm is selected. | Retain strictly behind explicit opt-in competitor-benchmark flags or remove `"anthropic"` arm. |
| `tools/benchmarks/four_arm_eval.py:98,128-141,828,908-909,1107-1153,2010` | **Optional 4-arm competitor benchmark runner (paid execution gated)** | Implements selectable live Anthropic model specs (`claude-fable-5-2`, `claude-opus-5-5`, etc.) using `ANTHROPIC_API_KEY` when explicitly invoked; fails on missing key only if Anthropic models are selected. | Retain strictly behind explicit opt-in competitor-benchmark flags or remove Anthropic model entries. |
| `tools/benchmarks/alldata_before_after_eval.py:957-985,1222` | **Optional `--mode live-compare` provider (`offline-replay` default is `$0`)** | Default `--mode offline-replay` makes zero Anthropic calls; `--mode live-compare --provider anthropic` selects `ANTHROPIC_API_KEY` / `claude-3-5-haiku-latest` and requires a key when explicitly run. | Keep `offline-replay` default and either remove `--provider anthropic` or exempt as competitor benchmarking. |
| `answer_radar/ai_panel.py:48,58,70,151-152` | **Optional competitor-measurement probe** | Queries external assistants (`openai`, `anthropic` / `claude-opus-5-5`, `gemini`) when `ANTHROPIC_API_KEY` is supplied to measure external AI visibility. | Keep explicitly exempted as external competitor benchmarking or disable the Anthropic column. |
| `mira-bots/scripts/benchmark_loop.py:28,344,350`, `mira-bots/scripts/prejudged_benchmark_run.py:67-70,127,210,275`, `printsense/benchmarks/variance_study.py:22,49-51,69-75`, `tools/crew/believability.py:94,102-104,116-119` | **Optional / manual eval harnesses** | Offline benchmark/judge scripts (`prejudged_benchmark_run.py` already supports `--provider together`; `believability.py` skips the optional Anthropic judge when `ANTHROPIC_API_KEY` is unset). | Port judges to OpenAI/free cascade or archive. |

### 3D. Governance Tooling, Non-Calling Scrubbers & Remaining `#6594` Gates

1. **Autonomous remediation CLI default in `scripts/adversarial-review-loop.sh:66`:**
   - `--review-only` uses Codex read-only with zero Claude dependency, but autonomous remediation mode defaults `CLAUDE_BIN="${CLAUDE_BIN:-claude}"`.
   - **Action needed:** Dedicated trusted-base governance PR (`docs/adversarial-review-workflow.md`) to retire headless Claude remediation or swap to Antigravity/manual remediation.
2. **Mission Control default lane tuple (`tools/mission-control/model.py:16`):**
   - `reports.py` (`MARKER_RE`) and `model.py:90` already dynamically parse and render `CHARLIE-ANTIGRAVITY` and `BRAVO-ANTIGRAVITY`, while `LANES` still hardcodes the original 4-lane tuple (`CHARLIE-CODEX`, `CHARLIE-CLAUDE`, `BRAVO-CODEX`, `BRAVO-CLAUDE`) asserted by `tests/test_mission_control_page.py:138`.
   - **Action needed:** Dedicated Mission Control PR updating `LANES` and its synthetic fixtures once legacy `#5232` Claude lane comments are archived.
3. **Verified non-consumers matched by raw grep (no API call):**
   - `tools/unseen_lane_runner.py:23` actively strips `ANTHROPIC_API_KEY` (`os.environ.pop(...)`) so the free lane cannot spend.
   - `tools/factorylm_ai/review_console_v2/server.py:1245` uses `"claude-sonnet-independent"` only as a synthetic `--selftest` fixture string; zero API calls.
   - `mira-bots/shared/inference/router.py:90` and `mira-hub/src/lib/inference/canonical-cascade.ts:76` actively *block* `anthropic`/`claude` model strings.
4. **Voice phone verification & billing gate (`#6594` acceptance criterion #4):**
   - Reconciling `#6592` vs `#6591` and running an ordinary-phone mid-call equipment correction test on verified OpenAI credits remains **OPEN / HUMAN-GATED** (requires explicit billing/cost approval and live call verification; not satisfied by this governance PR).

---

## 4. Historical & Compatibility Artifacts Intentionally Preserved

Per `#6594` (Dec 18 clarification: *"Existing historical receipts and legacy filenames may remain"*):
- Root `CLAUDE.md` (5-line compatibility shim enforced by `tests/test_agents_md_portability.py`).
- `.claude/skills/` symlinks and `.claude/settings.json` hook guards (checked by `tools/skills_lint.py` and `.github/workflows/web-review-canary.yml`).
- `claude-peers` local MCP broker naming (shared inter-agent transport used by Codex and Antigravity).
- Archived modules (`paperclip`), historical benchmark corpora/fixtures (`printsense/fixtures/`, `mira-bots/benchmarks/`), and historical `#5232` / PR receipts.
