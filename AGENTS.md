# MIRA — Build State

**Version:** v3.4.0 | **Updated:** 2026-12-20
**One-liner:** AI-powered industrial maintenance diagnostic platform
**Inference:** `INFERENCE_BACKEND=cloud` → OpenAI → OpenRouter (cascade; Groq/Together deprecated, Anthropic removed PR #610 — see `docs/known-issues.md`) | `local` → Open WebUI → qwen2.5vl:7b
**Chat path (VPS):** User phone → Open WebUI / Hub → mira-pipeline (:9099) → GSDEngine → OpenAI / OpenRouter

---

## Shared delivery coordination — required for every agent

At session start/resume, read [DELIVERY.md](DELIVERY.md) for goals, ET deadlines and lane ownership, then refresh your existing owner status in [#5232](https://github.com/Mikecranesync/MIRA/issues/5232). Record the plan revision you read; update at material changes, handoff and session end, and link that comment from delivery PRs. Follow the plan's evidence and same-lane ownership rules. This adds no merge/deploy/spend authority or replacement for existing claims/reviews. Coordination roles, message templates and the review-operator rule: [docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md).

Follow its **Product convergence operating loop**: the orchestrator Mike designates ([docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md)) is the single sequencing and dispatch authority, Claude Desktop supports coordination, Codex Desktop independently audits, and CLI workers execute existing claims. Report intended outcome, plan, reuse, progress/evidence, blockers and next action using its template. Consume the linked acceptance/recovery crosswalk; recover and reuse before new code. Active sessions acknowledge the exact revision; existing ownership and safety/SDLC gates persist.

## Authoritative product vision

`docs/adr/0040-mira-ai-assistant-universal-technician.md` (owner decision 2026-12-01): MIRA is the AI assistant for industrial maintenance; FactoryLM is the industrial layer underneath. Help never waits on setup; missing evidence changes the label, not whether help is given; labels never replace safety checks or justify unsupported critical specifications. Invariants I1–I7 bind every change; narrowing them needs a new owner decision.

## Reuse task guidance & workflow guardrails

- **Skills:** Before broad exploration, consult `.agents/skills/<name>/SKILL.md`: retrieval regression → `bot-grounding-tests`; retrieval failures → `retrieval-diagnostics`; QA → `qa`; completion → `finish-capability`; handoff/resume → `session-handoff` (`.claude/rules/skill-routing.md`). Guidance adds no action authority.
- **System-driven guardrails:** `.claude/rules/agent-workflow-guardrails.md` — single source of truth (no split-brain rules; `.agent/rules/` pointer-only if added), explicit verification loop with exact command + result before claiming done, reusable skills/tools over repeated prompts, and non-destructive Draft PRs by default for structural/rule changes.
- **Coding Principles:** `wiki/references/coding-principles.md` | **KANBAN:** `wiki/references/kanban.md`

---

## Hard Constraints (PRD §4)

1. **Licenses:** Apache 2.0 or MIT ONLY.
2. **No cloud except:** Anthropic Codex API + NeonDB (Doppler-managed secrets), plus the narrow governed Together exception in `docs/zta/together-governed-cloud-exception.md` for the FactoryLM AI paid-training workstream only. Also: identity-only Serper manual discovery (manufacturer slug + part/model token + optional catalog number; never chat text, notebook content, serials or PII), capped and authenticated, per `docs/adr/0036-hub-nameplate-vision-and-discovery-egress.md` § "Accepted Serper scope" (owner decision D1, 2026-09-30).
3. **No:** LangChain, TensorFlow, n8n, or any framework that abstracts the Codex API call.
4. **Secrets:** All via Doppler (`factorylm/prd`). Never in `.env` files committed to git.
5. **Containers:** One per service. `restart: unless-stopped` + healthcheck. Pinned image versions.
6. **Commits:** Conventional format (`feat/fix/security/docs/refactor/test/chore/BREAKING`).

---

## Repo Map

```
MIRA/
├── mira-core/       # Open WebUI + MCPO proxy + ingest service
├── mira-bots/       # Telegram, Slack adapters + shared diagnostic engine
├── mira-bridge/     # Node-RED orchestration, SQLite WAL shared state
├── mira-mcp/        # FastMCP server, NeonDB recall, equipment diagnostic tools
├── mira-pipeline/   # OpenAI-compat API wrapping GSDEngine — active VPS chat path
├── mira-web/        # PLG funnel — Hono/Bun, Stripe, /cmms landing + Mira AI chat
├── mira-cmms/       # Atlas CMMS — work orders, PM scheduling, asset registry
├── mira-relay/      # Cloud relay endpoint for Ignition factory→cloud tag streaming (SaaS-only, in saas.yml)
├── mira-connect/    # ⚠️ DEFERRED — Modbus/PLC drivers (post-MVP, "Config 4")
├── wiki/            # LLM-maintained ops wiki (Karpathy pattern) — Obsidian vault
├── tests/           # 5-regime testing framework (76 offline tests, 39 golden cases)
├── docs/            # PRD, ADRs, C4 diagrams, runbooks, CHANGELOG, env-vars, known-issues
├── tools/           # Photo pipeline, Google Drive ingest, migration scripts
└── plc/             # PLC program files
```

See local `AGENTS.md` in each module for deep context.

## Runtime, Containers & Nodes (Canonical Sources)

- **Containers & ports:** `docker-compose.yml` + `docker-compose.saas.yml` (start: `doppler run --project factorylm --config prd -- docker compose up -d`; smoke: `bash install/smoke_test.sh`).
- **Cluster nodes & SSH:** `deployment/network.yml` (public template; canonical hostnames/IPs in private `Mikecranesync/factorylm` `CLUSTER.md` & Doppler `SSH_NETWORK_TOPOLOGY`; SSH keys in Doppler `factorylm/prd`).
- **Env vars:** `docs/env-vars.md` (Doppler `factorylm/prd`) | **Resume:** `wiki/hot.md` | **Offline evals:** `tests/eval/README.md`

---

## Gotchas

- **macOS keychain over SSH** — `docker build`/`doppler` fail on Bravo/Charlie. Workaround: `docker cp` + restart. Bravo fixed with `doppler configure set token-storage file`.
- **NeonDB SSL from Windows** — `channel_binding` fails. Use macOS hosts instead.
- **Intent classifier** — defaults to `industrial` for unrecognized queries (biased toward helping); short greetings route to `greeting` only when <20 chars AND contain a greeting word. Fixed 2026-04-15 in #280. Still: test with realistic phrasing before assuming a bounce is a bug.
- **Competing Telegram pollers** — Only one process per bot token. Check CHARLIE for stale pollers.
- **Gemini key blocked** — 403 in Doppler. Cascade falls through to Groq/Codex.

---

## Pointers

- **Architecture (layer map + dependency rules):** `docs/ARCHITECTURE.md`
- **Quality score (domain grades):** `docs/QUALITY_SCORE.md`
- **Harness plan (security/measurement/arch phases):** `docs/superpowers/plans/2026-04-17-harness-engineering-industrial-grade.md`
- **Release notes:** `docs/CHANGELOG.md`
- **All env vars:** `docs/env-vars.md`
- **Known issues / deferred / abandoned:** `docs/known-issues.md`
- **ADRs:** `docs/adr/`
- **Ops wiki:** `wiki/` — **Session start: read `wiki/hot.md`. Session end: update it.**
- **Wiki schema:** `wiki/SCHEMA.md`
- **Skills:** `.claude/skills/<name>/SKILL.md` (single source); Codex reads the same files through the symlinks in `.agents/skills/` (every skill; the marketing collection is reached through top-level aliases). Skills that act (merge, deploy, spend, write data) are manual-only: `disable-model-invocation: true` for Claude and `agents/openai.yaml` with `allow_implicit_invocation: false` for Codex. Five guidance skills (qa, retrieval-diagnostics, bot-grounding-tests, finish-capability, session-handoff) use automatic task routing in both tools. Guidance adds no action authority; honor existing user authorization and ask only when authorization is missing. `python3 tools/skills_lint.py` checks all of this. The links need a checkout with symlinks enabled (`git config core.symlinks` true, the default on macOS and Linux; on Windows turn on Developer Mode, set it, and re-checkout). With symlinks off they arrive as plain text files and Codex finds none of them
- **Sprint state:** `.planning/STATE.md`
- **Active 90-day MVP plan:** `docs/plans/2026-04-19-mira-90-day-mvp.md` — locked 2026-04-19 → 2026-07-19; **read its "Currently in-flight" section + run the 3-command coordination check before claiming any work**
- **Dev loop (pre-commit + watcher):** `wiki/references/dev-loop.md`
- **FactoryLM Unified UI Cutover (new UI work goes to the shared shell, not the legacy public/Hub/mobile trees):** `docs/architecture/convergence/UNIFIED_UI_CUTOVER.md` (charter) + `.claude/rules/factorylm-unified-ui-cutover.md` — mission `FACTORYLM-UNIFIED-UI-CUTOVER-001`, coordination issue [#3626](https://github.com/Mikecranesync/MIRA/issues/3626)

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

## PR lifecycle (every agent — Claude, Codex, Cursor)

- One PR per slice. Superseding a PR? Close the old one in the same step, with a link to the new one.
- **Idle PRs are swept** (`docs/architecture/mira-sdlc-v1.md` §1.5): 14 days with no commit, comment or review → `stale` notice; 7 more idle days → closed (branch kept, `gh pr reopen` restores). Label `keep` only for owner-preserved work.
- Scheduled reports go to one rolling branch/PR per producer, never one PR per run (`tools/eval_fixer_fragment.py --publish` is the reference).

## AGENTS.md Maintenance

This file targets **~120 lines** (map, not encyclopedia; compliance drops past ~150). Deep rules belong in `.claude/rules/` (never duplicated across `AGENTS.md`, `CLAUDE.md`, or `.agent/rules/`). Repeated multi-step workflows become reusable scripts/skills rather than extra lines here. Check `wc -l AGENTS.md`.
