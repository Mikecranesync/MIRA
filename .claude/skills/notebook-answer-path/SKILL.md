---
name: notebook-answer-path
description: "Use when a Hub equipment-notebook chat answer cites the wrong manual or page, misses content a manual has, drops a caution, or its citation opens the wrong place; when changing notebook retrieval, citations or NOTEBOOK_* flags; or when asked which of those flags are on."
---

> **Guidance loads automatically; actions ask first.** Reading code, local tests and public health are free. Ask first before anything that calls a model, spends money, writes (a turn, or a notebook's timestamps), reads a deployed database, or changes a flag or deploy.

# Notebook answer path

Notebook chat is TypeScript in `mira-hub`. It is not the Python `recall_knowledge` path (bots) and not asset chat. Python benches and bot tests say nothing about it. Read code on `origin/main`; line numbers move, so search by symbol.

## The path (under `mira-hub/src/`)

| Stage | Where |
|---|---|
| Route | `app/api/equipment-notebooks/[id]/chat/route.ts` |
| Search query | `buildRetrievalQuery` (`lib/notebook-query.ts`); optional `rewriteForManualSearch` |
| Which manuals are in scope | `capabilities/notebook-manual-identity.ts` plus the validated source doc ids |
| Retrieval | `lib/manual-rag.ts`: with notebook sources, `retrieveNodeChunks`; otherwise (general mode or no sources) `retrieveManualChunks` over the shared OEM library when a manufacturer is known, else nothing |
| Appended evidence | `retrieveSafetyChapterChunks`, `retrieveReferencedPageChunks` (notebook lane only; appended last so numbers do not move) |
| Chips | `buildCitations` in the route; one number per `citationSourceKey`; `citationsUsedInAnswer` keeps the markers the answer used |
| Quote | `capabilities/supporting-quote.ts` |
| Open | `citationHref` (`factorylm-ui/to-interaction.ts`); full passage: `GET .../sources/[docId]/passage?page=N` |

## Wrong or missing citation

1. Get the question, time, environment, notebook, the page on the chip and the page expected.
2. Read that turn's record with a session in the owning tenant (do not borrow or mint one): `GET /api/equipment-notebooks/{id}/turns/{turnId}/diagnostics`. To find the turn id, `.../turns/diagnostics?limit=` or `?client_request_id=`: that list route also updates the notebook's `last_opened_at`, so say so when you ask. Check `retrieval.strategy`, `executed`, `returned_doc_ids`, `zero_result_reason`, `oem_model` and `context.evidence_doc_ids`. It holds no question or answer text; only OEM-library entries carry a page (`url#pN`). The strategy reads `..._bm25` even when the vector lane ran.
3. Branch:

| What you see | Look at |
|---|---|
| Right passage, "wrong" number | Compare with the printed label in `metadata.page_label` first. The chip is `sourcePage` (node lane: `page_start`, else `source_page`), but the full-passage route filters on `source_page` only. OEM lane: `buildCitations` skips `displayPage`, the guard against legacy rows that stored a chunk number as the page |
| Right manual, wrong passage | Ranking in `retrieveNodeChunks`, or which `[n]` the model chose |
| Wrong manual | Source selection, superseded revision, sibling-model or vendor scope |
| Nothing retrieved | Lane, approval gate, then tenant scoping (`.claude/rules/knowledge-entries-tenant-scoping.md`) |

## Flags

The main flags, with compose defaults (not a complete list). A Doppler value does nothing unless the Hub's `environment:` block forwards the name.

| Flag | `docker-compose.saas.yml` (prod) | Effect |
|---|---|---|
| `NOTEBOOK_HYBRID_RETRIEVAL` | 0 | Vector lane fused with keyword search, notebook lane only; embed failure falls back to keyword |
| `NOTEBOOK_QUERY_REWRITE` | 0 | Restates the question in manual wording |
| `NOTEBOOK_GARBLE_DECODE` | 1 | Ingest-side decode of garbled text |
| `MIRA_ENFORCE_APPROVED_RETRIEVAL` | false | Approval gate on retrieval; also refuses (412) insufficiently grounded machine asks |
| `NOTEBOOK_ANSWER_GATE`, `NOTEBOOK_SEMANTIC_CHECK`, `NOTEBOOK_ENERGIZED_HARD_STOP` | 1 | Answer and safety checks; never turn off to make a test pass |
| `MIRA_CANONICAL_SEAM`, `MIRA_NOTEBOOK_MANUAL_ACQUISITION` | 0, 1 | Model cascade path; automatic manual search |
| `NOTEBOOK_REDRAFT_STEP_SUPPORT` | off (staging: shadow) | Record only |
| `NOTEBOOK_RERANK`, `NOTEBOOK_LEXICAL_V2` | not forwarded (staging compose only) | Rerank lane; LEXICAL_V2 bypasses production passes and its registry record must keep it off |

What is on now: match `gitSha` from `/api/health/` to the code you read; the same response has `approvedRetrievalEnforced` and `inferenceFingerprint.summary.optionalMetered.queryRewrite` and `telemetry.tracing`. Health does not report hybrid, rerank or the answer checks: that needs the container environment, with the owner's access. Compose defaults and `docs/architecture/convergence/CAPABILITY_CLOSURE.yaml` are not proof of the live value. Prod deploys layer `docker-compose.production.yml` on top, which sets none of these today. Prod compose forwards no `OTEL_` variable, so expect no prod traces such as `mira.retrieval.vector_lane`.

## Proving a retrieval or citation change

From `mira-hub/`: `bun run test` (CI "Hub Unit Tests", any `mira-hub/**` change, including every change below). Many route tests mock `manual-rag`, so green does not prove ranking.

Real SQL needs `vitest.integration.config.ts` and a disposable Postgres (`TEST_DATABASE_URL`, `MIRA_TEST_DB_CONFIRM=DISPOSABLE`, `node scripts/setup-integration-db.mjs`; copy the CI job's migrations if tables are missing). Confirm each file ran, not skipped.

| Integration test | CI on a PR |
|---|---|
| `tests/integration/lexical-v2-determinism` (covers the `NOTEBOOK_LEXICAL_V2` lane only), `cv101-catalog-scope`, `cv101-photo-recall` | `ci.yml` turn-lifecycle job, path-filtered |
| `approved-source-admission`, `manual-rag-model-scope` | Beta Gate, path-filtered |
| `referenced-pages`, `manual-rag-optional-reads`, `model-scope-gate`, `provenance-canonical-evidence`, `t2108-doc-chat`, `uploads` | no workflow names them: run the relevant ones yourself |

Beta Gate also runs two live "cited answer" jobs on staging. The path filters do not list `capabilities/reranker.ts` or `hybrid-retrieval.ts`: a change only there runs neither job. No single test pins citation numbering end to end, so add one for the behavior you change and watch it fail first (`.claude/rules/prove-the-test-fails.md`).

A new `NOTEBOOK_*` retrieval flag must be declared in `notebook-retrieval-flag-guard.test.ts`, and forwarded by each compose file whose environment needs to set it.

`scripts/eval-forum-retrieval.ts` checks whether the right page reaches the evidence, but only for its frozen forum cases, not your question (read-only, no model call, staging database secrets, ask first). It passes topK 6 and no rewritten query, so it is not the route's exact call.

## Common mistakes

- Diagnosing with `recall_knowledge`, the Python bot tests or the asset-chat SQL.
- Reading a stale checkout.
- Calling notebook retrieval keyword-only, or hybrid, without checking the flag.
- Replaying the question on production: it writes a turn and spends inference.
- Treating a staging reproduction as production behavior: the compose files differ.
