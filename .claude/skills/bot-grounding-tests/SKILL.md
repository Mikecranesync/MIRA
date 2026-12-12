---
name: bot-grounding-tests
description: "Select or run the existing offline regression tests for MIRA retrieval and grounded bot answers. Use when asked which tests cover a recall/RAG change, missing or empty embeddings, lexical/BM25 fallback, retrieval-stream quality gates, or chunks reaching the engine prompt; also use before pushing changes to neon_recall.py, rag_worker.py, engine recall, inference routing, or grounding goldens."
---

# Bot grounding checks

**Guidance loads automatically; actions ask first.** Reading and selecting existing tests is read-only. The default tests below are hermetic and free. Run them when the task authorizes testing. Paid LLM evaluation requires an approved budget and staging configuration; never load production secrets.

## Default offline selection

For a retrieval/grounding change, start with these three existing test files. Run from the repository root, in two invocations because the two test trees have separate `conftest.py` files:

```bash
python3 -m pytest mira-bots/tests/test_recall_no_embedding_fallthrough.py \
  mira-bots/tests/test_engine_no_embedding_gs11.py -v
python3 -m pytest tests/test_quality_gate_stream_aware.py -v
```

| Check | What it establishes | Limit |
|---|---|---|
| `test_recall_no_embedding_fallthrough.py` | Real recall orchestration still calls BM25 for `None`/empty embeddings and preserves the hybrid path. | Database streams are mocked. |
| `test_quality_gate_stream_aware.py` | Real merge output has retrieval-stream tags; a mirrored gate keeps lexical evidence and rejects weak vector-only evidence. | The gate assertions use a test-local copy, not the live gate implementation. |
| `test_engine_no_embedding_gs11.py` | `RAGWorker.process()` passes a missing embedding to recall and puts returned GS11 chunks in the captured LLM prompt. | Recall and the LLM are mocked: this file alone does not test real lexical retrieval. |

For a request to **find checks**, verify these paths and inspect the relevant assertions once if needed. Stop once the requested layers are covered; do not rediscover the whole test tree or investigate runtime imports unless the files are missing, their assertions changed, or the user asks to execute/debug them. Report selected commands, each check's protection and limits, and whether execution actually occurred.

For a failure, inspect the layer that failed. Do not remove lexical fallback, treat BM25 scores as cosine similarity, bypass tenant/vendor filtering, or loosen a quality gate to make a test pass.

## Load further detail only when needed

- History, extension examples, paid-evaluation procedure, and failure interpretation: [grounding guide](references/grounding-guide.md).
- Repository command: `.claude/commands/mira-test-bot-grounding.md`.
- Runbook: `wiki/references/bot-grounding-tests.md`.
