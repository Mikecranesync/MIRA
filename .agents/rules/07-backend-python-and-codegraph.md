---
paths:
  - "**/*.py"
  - "**/*.ts"
  - "**/*.tsx"
  - "**/*.js"
  - "**/*.mjs"
  - "**/*.sh"
  - "mira-bots/**"
---

# Python Standards, Fast-Path Optimization & CodeGraph Usage

Scoped rulebook consolidating `python-standards`, `fast-path-optimization`, and `codegraph-usage`.

---

## 1. Python Standards (`pyproject.toml`)

- **Runtime & tooling:** Python 3.12 | `uv` (not pip/poetry/conda) | `ruff` (`ruff check --fix` + `ruff format`; not flake8/pylint/black; `ruff check .` is CI-gated).
- **HTTP & YAML:** Always `httpx` (`AsyncClient`, never `requests` or `urllib`). Always `yaml.safe_load()` (never `yaml.load()`).
- **Databases:** SQLAlchemy for NeonDB MUST use `NullPool`, `connect_args={"sslmode": "require"}`, `pool_pre_ping=True` (Neon PgBouncer pools; never pool app-side). SQLite uses stdlib `sqlite3` with `PRAGMA journal_mode=WAL`.
- **Async & types:** `asyncio` throughout (`asyncio_mode = "auto"`); never call `asyncio.run()` inside async functions. Use Python 3.12 type syntax (`list[str]`, `dict[str, int]`, `str | None`, `from __future__ import annotations`).
- **Logging, errors, imports, secrets:** Use `logging` stdlib (never `print()`), service-named loggers (`logging.getLogger("mira-gsd")`). Catch specific exceptions (no bare `except:`); log context before re-raising/fallback; LLM calls always return fallback rather than raising to users. Imports: stdlib → third-party → local (`ruff I`), relative within packages, absolute `from shared...` in bot adapters. Never hardcode or default secret env vars to real values.

---

## 2. Supervisor Fast-Path Optimization Pattern (`mira-bots/**`)

A **fast-path** is a read-only, deterministic answer path inside a bot adapter or API endpoint that answers one narrow question without invoking the Supervisor FSM (`mira-bots/ask_api/drive_pack.py`, `mira-bots/shared/wiring_profile/ask.py`, `mira-bots/telegram/bot.py::_try_print_translator_reply`).

**Hard rule — all five must hold:**
1. **Read-only:** Zero writes to `wiring_connections`, `kg_entities`, `kg_relationships`, work orders, or any persistent store (logging only).
2. **Reuses existing seams verbatim:** Calls existing tested helpers in `shared/` (`answer_question`, `answer_wiring_question`, `build_theory_messages`, etc.) — never copies extraction, normalization, or citation logic.
3. **Falls through gracefully on miss or error:** Cheap-reject on caption/metadata first; return `False` / `None` / `UNRESOLVED` on non-match or exception (log the error — never swallow silently, never crash or eat the turn).
4. **Never bypasses one-pipeline law:** Never creates a second tag normalizer, allowlist, batch shape, or ingest pipeline (`.agents/rules/08-data-migrations-and-ingest.md`).
5. **Never skips citation compliance:** Every claim cites a grounded source via `mira-bots/shared/citation_compliance.py` or admits ignorance (`answer_source="none"`). Never fabricates.

**Edit `mira-bots/shared/engine.py` instead** whenever a feature needs FSM/multi-turn state, writes/proposals/work orders, UNS/intent normalization, or core troubleshooting reasoning. Never build a second UNS resolver, second citation checker, or hidden FSM fork.

---

## 3. CodeGraph Usage (Primary Code-Navigation Graph)

Reference: `wiki/references/codegraph.md`. CodeGraph is the **sole** code-navigation graph (Graphify is excluded — `.agents/rules/04-evidence-and-engineering.md`).

**Trust model — earned, not assumed:** Symbol lookup (`search`/`query`/`node`/`files`) is reliable on any non-broken index, but **call-graph edges (`callers`, `callees`, `trace`, `impact`) are trusted ONLY after freshness + health pass:**
1. Run `tools/codegraph-preflight.sh ["task description"]` before non-doc code work (verdict `READY` / `STALE` / `BROKEN`).
2. If `STALE` or `BROKEN`, stop and fix first (`npx -y @colbymchenry/codegraph sync`, or `index --force` on corruption) before trusting call edges. Wait ~500 ms or run `sync` after edits/branch operations.
3. Use `tools/codegraph-benchmark.sh` periodically/in CI to catch regressions.

**Navigation rules:**
- First 1–3 calls for symbol/architecture/call-path questions go to CodeGraph (`codegraph_context` to map a task area, `codegraph_trace` for dynamic hops, `codegraph_explore` for multi-symbol surveys — don't loop `codegraph_node` or re-read source CodeGraph already returned).
- Run `codegraph_impact` **before** editing `mira-bots/shared/engine.py`, `inference/router.py`, `uns_resolver.py`, `citation_compliance.py`, `guardrails.py`, `mira-crawler/ingest/uns.py`, `mira-mcp/server.py`, or any module imported by `>5` files; never ignore unexpected blast-radius items.
- Skip CodeGraph only for plain-text/comment/prompt/markdown/log/env-var/shell searches (`Grep`) or fresh never-seen files (`Read`).
- If CodeGraph and grep disagree outside known blind spots, document the defect in the PR and add a benchmark case.

**Five known blind spots — always cross-check with `grep`:**
1. **Class instantiation `ClassName()` is not a caller edge** (`colbymchenry/codegraph#774`) — grep `ClassName(`.
2. **`impact <Class>` returns containment, not dependents** — use `callers` on constructors + grep.
3. **Import-alias calls (`from m import f as _f`) aren't resolved** — grep the alias.
4. **Same-name symbols aggregate across definitions** (`resolve_uns_path`, `process`, `__init__`) — grep the specific file when scoping matters.
5. **Nested worktrees outside allowlisted gitignored dirs (`.claude/worktrees/`, `.worktrees/`, `.audit-worktrees/`) pollute counts** — act on preflight `⚠ NESTED WORKTREE` warnings, gitignore, and run `index --force`.

---

## Cross-References

- `pyproject.toml` + `wiki/references/codegraph.md`
- `tools/codegraph-preflight.sh` + `tools/codegraph-benchmark.sh`
- `.agents/rules/04-evidence-and-engineering.md` — Graphify exclusion & Karpathy principles
- `.agents/rules/08-data-migrations-and-ingest.md` — one-pipeline ingest law
