# Materialized Evidence, Zero-Token Architecture, Karpathy Principles & Debugging

Canonical always-on engineering rulebook consolidating `materialized-evidence`, `zero-token-architecture`, `karpathy-principles`, `debugging-conventions`, and `graphify-excluded`.

---

## 1. Materialized Evidence & Recall-First Architecture (ADR-0029, ADR-0033)

> **Infer once. Materialize every expensive discovery. Validate and approve stable truth. Compile it into Capability Packs. Recall it unless the evidence changed.**

Docs: `docs/architecture/materialized-evidence.md`, `docs/adr/0029-materialized-evidence.md`, `docs/architecture/materialized-evidence-inventory.md` (seed: `printsense/cas.py`).

**The 15 engineering rules:**
1. **Recall before recompute:** Search for compatible existing evidence before running any expensive stage (OCR, vision, transcription, video, embedding, large-doc parse, PLC analysis, graph extraction, telemetry features, classification, large search, human-reviewed interpretation).
2. **State why when recomputing:** Record an explicit reason code (`recomputed_source_changed`, `recomputed_algorithm_changed`, `recomputed_schema_changed`, `recomputed_prompt_changed`, `recomputed_missing_output`, `recomputed_corrupt`, `recomputed_human_requested`).
3. **Chat is never the only store:** Write expensive discoveries to the evidence layer, never only chat transcripts, logs, or temp files.
4. **Preserve intermediate stage outputs:** Checkpoint each expensive stage so downstream failures never discard valid upstream evidence.
5. **Include source + dependency hashes:** Carry content-addressed source hashes and `parent_dataset_versions` (not filenames/timestamps).
6. **Keep inference versions in lineage:** Record `model_provider`, `model_id`, and `prompt_contract_version` so prompt updates don't invalidate OCR beneath them.
7. **Deterministic keys, idempotent writes:** Key derived artifacts on `(source_sha, stage, producer/prompt version)` (`printsense/cas.py` pattern); reruns on unchanged inputs are no-ops returning the same version.
8. **Invalidate only downstream dependents:** Follow lineage edges (never broad cache clears).
9. **Never self-promote model output to trusted truth:** Model outputs are `candidate`; promotion to `approved` goes only through canonical FactoryLM approval systems (`ai_suggestions` / `relationship_proposals` / KG approval, ADR-0017).
10. **Keep large data out of Temporal workflow history:** Pass tenant/source/dataset IDs and hashes; store PDFs, images, video, OCR corpora, PLC projects, historian streams, and large model payloads in FactoryLM storage.
11. **Ship a Developer Repair Package:** Document registry location, recall-key calculation, reuse/recompute reason inspection, lineage traversal, staleness marking, single-item rebuild, downstream pack discovery, Temporal replay, reproduction, model-off mode, and rollback.
12. **Add model-off recall tests:** Prove supported queries work with inference disabled and unchanged follow-ups make zero expensive perception calls.
13. **Record cost + runtime:** Log provider, model, units, wall/queue/compute time, `$` cost where known, recall-hit, records produced, and retries.
14. **Prefer query + recall over raw-source reinspection:** Follow-up questions start from materialized evidence (a model may re-explain recalled evidence without rerunning perception).
15. **Do not build a second registry:** Use ONE shared evidence contract with typed payload schemas; never create parallel evidence/pack/approval/workflow registries.

**Four distinct layers (never blur):** Materialized Evidence (discovered, candidate) ≠ Approved Context (human-validated) ≠ Capability Pack (promoted immutable runtime skill referencing exact evidence versions) ≠ Temporal (orchestrator, not data store).

**Runtime context contract (`materialized_evidence/context_contract.py`, `mira-bots/shared/technician_context.py`, flag `MIRA_CONTEXT_CONTRACT` default-off, ADR-0033):**
- `TechnicianContext` is the single per-answer case file; products are `task_mode` tags, never separate personas/models.
- One flag, one context, one manifest: new evidence families add pure `evidence_from_<source>(dict) -> list[EvidenceItem]` adapters folded into `build_turn_context` (pre-RAG) or `augment_with_retrieval` (post-RAG), re-manifested onto `parsed["_context_manifest"]`.
- `trust="candidate"` by default; `validate_context()` fails closed on any write-shaped `allowed_action` or non-`read_only` `authorization_state`.
- Byte-stable `to_prompt_block()` / `manifest_of()` persisted to `decision_traces.context_manifest` (migration 071). **Never add fields to `EvidenceManifest`** (its hash is a recall key). Do not double-render manual chunks already in `[Source: label]`.

---

## 2. Zero-Token Architecture (The Spend Law)

**"Infer once, export, and run without inference."** (`docs/research/2026-07-16-kelsey-hightower-zero-token-architecture.md`, `docs/research/2026-07-17-printsense-inference-burn-study.md`, `docs/adr/0028-vision-zero-token-architecture.md`).

1. **Hard Rule 1 — Paid inference is a validation instrument, never a development tool:** Metered paid inference runs ONLY for bounded acceptance tests, phase gates, calibrations, or qualifications with a declared dollar budget (`--budget-usd` hard stop) before running. Debugging, iterating, and fixing belong to the coding agent against hermetic fixtures and the deterministic spine (if a dev question needs a paid call, build the missing fixture). Re-validation on unchanged inputs is banned.
2. **Hard Rule 2 — The 5-question decision rule** (required for any PR adding/keeping a runtime LLM call):
   1. What varies per invocation?
   2. What reasoning is actually stable?
   3. Can the stable part become code, data, config, or a cache?
   4. Can we test it well enough to trust repeated execution?
   5. What exact change invalidates it and reopens inference?
   Default to **hybrid**: deterministic common path + explicit inference fallback for genuine perception/novel synthesis (exemplars: `printsense/designations/`, `printsense/xref_extractor.py`, `is_print_question`, `PRINT_VISION_EFFORT=medium`, A0–A12 rules, drive packs).
3. **Hard Rule 3 — Exported artifacts pass human-code gates:** Narrow I/O contract, representative + edge cases, hermetic tests, risk-proportional human approval, versioning, and a declared invalidation trigger. Never weaken a grader/threshold to make a deterministic path pass; never hide cost by omitting a paid provider from `_COST_PER_MTOK`.

---

## 3. Karpathy Coding Principles (MIRA-Adapted)

*(Use judgment on trivial single-line/typo fixes; apply in full to non-trivial work.)*

1. **Think Before Coding:** State assumptions explicitly; present forks when ambiguous; push back when a simpler design exists; pause and ask when confused. Read or draft a spec (`docs/superpowers/specs/`) or brief plan before coding.
2. **Simplicity First:** Minimum code that solves the problem; no "while I'm here" scope creep; no abstractions for single-use code; no speculative config knobs/hooks; rewrite 200 lines into 50 when possible. No LangChain/n8n-style indirection over LLM calls or pipelines.
3. **Surgical Changes:** Do not refactor unrelated working code; match existing local style; note unrelated dead code without sweeping it in; remove only imports/symbols *your* diff made unused. Every hunk must trace to the request.
4. **Goal-Driven Execution:** Convert vague tasks into verifiable goals with explicit test/eval/screenshot criteria before coding. Evidence beats assertion (verify with `tests/`, `tests/eval/`, or `docs/promo-screenshots/`).

---

## 4. Debugging & Verification Conventions

1. **Performance problems are multi-cause by default:** Never declare a latency fix done after removing one bottleneck. State the dominant layer, fix it, **re-measure**, and iterate until the numeric target is met (e.g. AskMira 45s → 2.3s required 4 sequential layers). Report per-layer p50/p95 before → after reductions.
2. **Verify schema and API paths from the codebase before guessing:** Resolve exact table/column names from migrations (`docs/migrations/`, `mira-*/migrations/`) or CodeGraph, and exact auth/API routes from route definitions (e.g. NextAuth `/<base>/api/auth/...`). A `MISSING`/404/401 against an unverified name or path is **inconclusive**, not a finding.

---

## 5. Graphify Excluded from AI Code Navigation

**Status:** ACTIVE exclusion (override only by Mike explicitly, or once `tools/codegraph-benchmark.sh` reaches 100% with zero Tier-2 limitations).

- **CodeGraph is the single code-navigation graph for this repo.** Never use Graphify to answer code/architecture/call-path/symbol questions (overrides any global `graphify` skill fast path).
- **Forbidden:** using `graphify-out/graph.json` at repo root as a code index (preflight emits non-blocking `⚠ GRAPHIFY`), adding a Graphify MCP server to `.mcp.json`, adding Graphify hooks/runbook steps for code questions, or recommending Graphify for code navigation.
- **Preserved carve-out (NOT code navigation):** `wiki/orchestrator/kg/` (`graph.json` / `graph.html` / `GRAPH_REPORT.md`) — the orchestrator-pulse product knowledge graph consumed by `tools/orchestrator/render.py` and `kg_query.py` (rebuilt in temp `$RUN/build/graphify-out/` per `wiki/orchestrator/kg/README.md`). Boundary: product KG = allowed; code navigation = excluded.

---

## Cross-References

- `.agents/rules/03-session-and-tdd-protocol.md` — TDD red-before-green and session discipline
- `.agents/rules/07-backend-python-and-codegraph.md` — CodeGraph preflight, blind spots, and fast-path pattern
- `.agents/rules/08-data-migrations-and-ingest.md` — one-pipeline ingest law
