# MIRA — Build State

**Version:** derived from latest `v*` tag (`docs/versioning.md`) | **Updated:** 2026-12-26
**One-liner:** MIRA = AI assistant for industrial maintenance; FactoryLM = industrial context layer underneath.
**Inference:** `INFERENCE_BACKEND=cloud` → OpenAI → OpenRouter (live cascade; Groq/Together deprecated, Anthropic removed PR #610; historical PrintSynth vision opt-in carve-out PR #2661 defaults to OpenAI and is flagged for explicit replacement review per [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) — see `docs/known-issues.md`) | `local` → Open WebUI → qwen2.5vl:7b
**Chat path (VPS):** User phone → Open WebUI / Hub → mira-pipeline (:9099) → Supervisor (`shared/engine.py`) → OpenAI / OpenRouter

---

## Shared delivery coordination — required for every agent

At session start/resume, read [DELIVERY.md](DELIVERY.md) for goals, ET deadlines and lane ownership, then refresh your existing owner status in [#5232](https://github.com/Mikecranesync/MIRA/issues/5232). Record the plan revision you read; update at material changes, handoff and session end, and link that comment from delivery PRs. Follow the plan's evidence and same-lane ownership rules. This adds no merge/deploy/spend authority or replacement for existing claims/reviews. Coordination roles, message templates and the review-operator rule: [docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md).

Follow its **Product convergence operating loop**: the orchestrator Mike designates ([docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md)) is the single sequencing and dispatch authority. Per Owner Decision [#6594](https://github.com/Mikecranesync/MIRA/issues/6594) (effective `2026-12-15`), Claude is retired indefinitely across MIRA (no new Claude assignments, reviews, required credentials, inference, or failover); Codex and Google Antigravity are the paid AI development tools (approved no-cost tools remain permitted). Codex independently audits and CLI/swarm workers execute existing claims. Report intended outcome, plan, reuse, progress/evidence, blockers and next action using its template. Consume the linked acceptance/recovery crosswalk; recover and reuse before new code. Active sessions acknowledge the exact revision; existing ownership and safety/SDLC gates persist.

## Authoritative product vision

`docs/adr/0040-mira-ai-assistant-universal-technician.md` (owner decision 2026-12-01): MIRA is the AI assistant for industrial maintenance; FactoryLM is the industrial layer underneath. Help never waits on setup; missing evidence changes the label, not whether help is given; labels never replace safety checks or justify unsupported critical specifications. Invariants I1–I7 bind every change; narrowing them needs a new owner decision.

## Canonical Agent Rules (`.agents/rules/`) & Skills

Single source of truth for all agents (Codex and Google Antigravity; legacy 5-line `CLAUDE.md` shim retained for historical tooling compatibility per [#6594](https://github.com/Mikecranesync/MIRA/issues/6594); wherever referenced rulebooks or SDLC/governance docs still assign Claude implementation, remediation, or specialist reviews, Owner Decision #6594 supersedes Claude with Codex or Google Antigravity while preserving independent Codex review, required specialist findings, safety controls, and existing approval gates):
- **Always-on:** `.agents/rules/01-safety-and-security.md` (destructive floor, secrets/PII/Docker, fieldbus read-only, train-before-deploy) · `.agents/rules/02-uns-and-tenant-law.md` (UNS paths, ADR-0040 gate, direct connections, hybrid `knowledge_entries` scoping) · `.agents/rules/03-session-and-tdd-protocol.md` (multi-session claims/adversarial gate, session discipline, worktrees, workflow guardrails, skill routing, red-before-green TDD) · `.agents/rules/04-evidence-and-engineering.md` (materialized evidence, zero-token spend law, Karpathy principles, debugging, Graphify excluded) · `.agents/rules/05-unified-ui-cutover.md` (shared shell cutover & lifecycle guard, [#3626](https://github.com/Mikecranesync/MIRA/issues/3626)).
- **Path-scoped:** `.agents/rules/06-frontend-and-ui-style.md` (tokens `--fl-*`, commodity-before-custom) · `.agents/rules/07-backend-python-and-codegraph.md` (Python 3.12/ruff/httpx, fast-path pattern, CodeGraph preflight) · `.agents/rules/08-data-migrations-and-ingest.md` (`mira-hub` migrations, OEM crawler trust, one-pipeline ingest).
- **Skills:** `.agents/skills/<name>/SKILL.md` (symlinks into `.claude/skills/`; lint via `python3 tools/skills_lint.py`). Consult `bot-grounding-tests`, `retrieval-diagnostics`, `qa`, `finish-capability`, `session-handoff` before broad exploration. Acting skills require manual invocation.
- **Coding Principles:** `wiki/references/coding-principles.md` | **KANBAN:** `wiki/references/kanban.md`

---

## Hard Constraints (PRD §4)

1. **Licenses:** Apache 2.0 or MIT ONLY.
2. **Cloud egress:** OpenAI + OpenRouter + NeonDB (Doppler-managed secrets), plus the narrow governed Together exception in `docs/zta/together-governed-cloud-exception.md` for the FactoryLM AI paid-training workstream only, and identity-only Serper manual discovery (manufacturer slug + part/model token + optional catalog number; never chat text, notebook content, serials, or PII), capped and authenticated, per `docs/adr/0036-hub-nameplate-vision-and-discovery-egress.md` § "Accepted Serper scope".
3. **No:** LangChain, TensorFlow, n8n, or any framework that abstracts the LLM API call.
4. **Secrets:** All via Doppler (`factorylm/{dev,stg,prd}`). Never in `.env` files committed to git. Enable local hooks per clone: `git config core.hooksPath .githooks`.
5. **Containers:** One per service. `restart: unless-stopped` + healthcheck. Pinned image versions.
6. **Commits:** Conventional format (`feat/fix/security/docs/refactor/test/chore/BREAKING`).

---

## Repo Map

```
MIRA/
├── mira-core/       # Open WebUI + MCPO proxy + ingest service
├── mira-bots/       # Telegram, Slack adapters + shared diagnostic engine (shared/engine.py)
├── mira-bridge/     # Node-RED orchestration, SQLite WAL shared state
├── mira-mcp/        # FastMCP server, NeonDB recall, equipment diagnostic tools
├── mira-pipeline/   # OpenAI-compat API wrapping Supervisor — active VPS chat path
├── mira-web/        # PLG funnel — Hono/Bun, Stripe, /cmms landing + Mira AI chat
├── mira-hub/        # Command Center (app.factorylm.com) — namespace builder, training, approval
├── mira-cmms/       # Atlas CMMS — work orders, PM scheduling, asset registry
├── mira-crawler/    # KB ingest + OEM discovery pipeline (UNS builders in ingest/uns.py)
├── mira-relay/      # Cloud relay for Ignition factory→cloud tag streaming (SaaS-only in saas.yml)
├── mira-connect/    # ⚠️ DEFERRED — Modbus/PLC drivers (post-MVP, "Config 4")
├── packages/        # Shared FactoryLM UI shell (factorylm-theme, -interaction, -ui)
├── simlab/          # Headless simulated factory benchmark (`python -m simlab`)
├── wiki/            # LLM-maintained ops wiki — read `wiki/hot.md` at start, update at end
├── tests/           # Regime-based test framework + architecture/lifecycle contracts
├── docs/            # PRD, ADRs, architecture, runbooks, env-vars, known-issues
├── tools/           # Hooks, ingest, migration, container-map generator, ops scripts
└── plc/             # PLC program files (read-only analysis; no customer-shipped writes)
```

See local `AGENTS.md` in each module for deep context.

## Runtime, Containers & Nodes (Canonical Sources)

- **Containers & ports:** `docs/architecture/container-map.md` (generated from `docker-compose.yml` + `docker-compose.saas.yml` via `python3 tools/gen_container_map.py --write`; start: `doppler run --project factorylm --config prd -- docker compose up -d`; smoke: `bash install/smoke_test.sh`).
- **Cluster nodes & SSH:** `deployment/network.yml` (public template; canonical hostnames/IPs in private `Mikecranesync/factorylm` `CLUSTER.md` & Doppler `SSH_NETWORK_TOPOLOGY`; SSH keys in Doppler `factorylm/prd`).
- **Env vars:** `docs/env-vars.md` | **Environments:** `docs/environments.md` | **Resume:** `wiki/hot.md` | **Offline evals:** `tests/eval/README.md`

---

## Gotchas & Key Pointers

- **Gotchas:** macOS keychain over SSH (`doppler configure set token-storage file` on Bravo); NeonDB SSL `channel_binding` fails on Windows; intent classifier defaults to `industrial` (short greetings `<20` chars only); one Telegram poller per bot token; live cloud cascade is OpenAI → OpenRouter only (Groq/Together/Gemini deprecated/blocked).
- **Architecture & SDLC:** `docs/ARCHITECTURE.md` · `docs/architecture/FACTORYLM_MIRA_ARCHITECTURE_CONVERGENCE.md` · `docs/architecture/convergence/REGISTRY.yaml` · `docs/architecture/convergence/CAPABILITY_CLOSURE.yaml` · `docs/architecture/mira-sdlc-v1.md` · `docs/QUALITY_SCORE.md` · `docs/known-issues.md` · `docs/adr/`
- **Ops & Plans:** `wiki/hot.md` · `wiki/SCHEMA.md` · `wiki/references/dev-loop.md` · `.planning/STATE.md` · `docs/plans/2026-04-19-mira-90-day-mvp.md`
- **Unified UI Cutover:** `docs/architecture/convergence/UNIFIED_UI_CUTOVER.md` + `.agents/rules/05-unified-ui-cutover.md` ([#3626](https://github.com/Mikecranesync/MIRA/issues/3626))

---

## Deferred / Archived Modules

| Module | Status | Why | Where to find it |
|---|---|---|---|
| `mira-hud` | **Archived 2026-04-19** | AR HMI demo, hardware-gated (Ignition + MCI badge reader), not in any compose, not customer-shippable in MVP window | branch `archive/mira-hud-2026-04` |
| `mira-prototype` | **Archived 2026-04-19** | Pre-VIM Flask MJPEG prototype, replaced by mira-pipeline + qwen2.5vl | branch `archive/mira-prototype-2026-04` |
| `mira-sidecar` | **Archived 2026-12-21** | Legacy ChromaDB RAG removed from `docker-compose.saas.yml` (ADR-0014); replaced by mira-pipeline + Open WebUI native KB. | tag `archive/week2-dead-modules-2026-12` |
| `mira-scan-monday` | **Archived 2026-12-21** | Ported into `mira-bots/shared/manual_search/` (PR #3042); zero runtime callers. | tag `archive/week2-dead-modules-2026-12` |
| `mira-bots/reddit` | **Archived 2026-12-21** | Dormant Reddit bot; zero external/CI/compose callers. | tag `archive/week2-dead-modules-2026-12` |
| `mira-ignition-exchange` | **Archived 2026-12-22** | Standalone Ignition Exchange packaging bundle; zero compose/CI/test/code callers. | tag `archive/week2-orphan-modules-2026-12` |
| `mira-machine-logic-graph` | **Archived 2026-12-22** | Experimental Bun/TS ST parser duplicating `mira-plc-parser`; zero tests or callers. | tag `archive/week2-orphan-modules-2026-12` |
| `paperclip` | **Archived 2026-12-22** | April 2026 Claude multi-agent dev experiment (DBT-023); zero callers. | tag `archive/week2-orphan-modules-2026-12` |
| `mira-connect` | **Deferred to "Config 4"** (post-MVP) | Modbus TCP / PLC drivers; not in MVP critical path | still in repo, dormant |
| `mira-relay` | **Active SaaS infrastructure** (NOT deferred) | Cloud endpoint for Ignition factory→cloud tag streaming; powers MIRA Connect activation flow on `factorylm.com`. Lives in `docker-compose.saas.yml` only. | still in repo + saas.yml |

To restore an archived module: `git checkout archive/<branch> -- <module-dir>` then commit on a new branch.

---

## PR lifecycle (every agent — Codex, Google Antigravity)

- One PR per slice. Substantial work uses the exact-head adversarial review gate (`docs/architecture/mira-sdlc-v1.md` §4.3): `GREEN` or `CONVERGED` (zero BLOCKER/HIGH + `[REVIEW-FOLLOWUPS]` issue per MEDIUM) clears review; merge/deploy remain human-gated.
- **Idle PRs are swept** (`docs/architecture/mira-sdlc-v1.md` §1.5): 14 days idle → `stale`; 7 more days → closed (branch kept). Label `keep` only for owner-preserved work.
- Scheduled reports go to one rolling branch/PR per producer, never one PR per run (`tools/eval_fixer_fragment.py --publish`).

## AGENTS.md Maintenance

This file targets **<= 140 lines** (map, not encyclopedia; enforced by `tests/test_agents_md_portability.py`). Canonical rules live in `.agents/rules/` (never duplicated across `AGENTS.md` and root `CLAUDE.md`, which is a 5-line shim). Check `wc -l AGENTS.md`.
