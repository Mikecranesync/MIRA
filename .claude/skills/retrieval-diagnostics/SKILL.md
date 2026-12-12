---
name: retrieval-diagnostics
description: "Diagnose MIRA retrieval misses on the production recall path. Use when an answer is ungrounded, refuses for content that should exist, cites the wrong vendor, a bench regressed, or a seed or upload needs to be confirmed retrievable. Read-only diagnosis loads automatically; the backfill asks first; the bench is disabled."
---

> **Guidance loads automatically; actions ask first.** Actions 1 and 2 are read-only reads on staging. Action 3 (backfill) writes embeddings and needs the user's explicit OK first, on staging only. Action 4 (bench) is disabled (#6209).

# Retrieval Diagnostics

A repeatable toolkit for diagnosing and repairing MIRA retrieval (the
`knowledge_entries` KB → `recall_knowledge` → grounded answer path). Codifies the
four actions that found and fixed two real retrieval bugs in one session
(cross-vendor false-drop #2083, NULL-embedding coverage gap #2085).

## The one rule: diagnose on the PRODUCTION path, raw

A benchmark result measured **through a harness wrapper** is inconclusive about the
production mechanism. `tests/mira_bench.py` applies a harness-only equipment rerank +
SQL fallback on top of recall; that layer can *mask or distort* what production
`recall_knowledge` actually returns. **Before you spec or commit a fix, run the
production function raw** (`mira-bots/shared/neon_recall.recall_knowledge`, no
harness) and look at what it really returns: ranks, `retrieval_streams`, and whether
the answer chunk is present at all. This is the F004/F0004 lesson
(`.claude/rules/debugging-conventions.md` §2) applied to retrieval.

> Worked example: the `mira_bench` Q01/Q10 "ranking misses" looked like an RRF
> ranking problem. One raw `recall_knowledge(Q01)` call showed the answer chunks had
> **NULL embeddings** and never entered the vector/product streams at all — an
> RRF-reweighting fix would have done nothing. Run it raw first.

## Two retrieval paths — diagnose the one the failing surface uses

**Hub equipment-notebook chat is not in this table: use `notebook-answer-path`.**

There are **two independent retrieval implementations**. A fix in one does NOT touch
the other. Identify which one the failing surface uses BEFORE you diagnose:

| Path | Code | Method | Surfaces |
|---|---|---|---|
| **Python recall** | `mira-bots/shared/neon_recall.recall_knowledge` | vector + product + BM25 + like, RRF-merged (needs embeddings) | Telegram, Slack, scan, `mira-pipeline` chat, the bench |
| **Hub TS BM25** | `mira-hub/src/lib/manual-rag.ts` (`retrieveManualChunks` → `runBm25Query`) | Postgres BM25 only (`content_tsv @@ plainto_tsquery`, no embeddings) | Hub **asset chat** (`/api/assets/[id]/chat`), **quickstart** (`/api/quickstart/ask`), node chat |

For the Hub path, run the raw diagnostic as the BM25 SQL itself (AND-tsquery then
OR-fallback) against staging via `node` + `mira-hub`'s `pg` — NOT `recall_knowledge`.
Staging's public `POST /api/quickstart/ask/` is unauthenticated and a fast check. It calls inference, so do not probe production from a session without the person's yes.

## Failure mode: hybrid-corpus tenant visibility (the surface sees 0 OEM chunks)

**Symptom:** a per-tenant surface refuses for *every* manufacturer ("I don't have
specific information…") even though `Knowledge → Manuals` shows thousands of chunks.

**Cause:** `knowledge_entries` is a HYBRID corpus — the shared OEM library is owned by
the **system tenant** (`78917b56…`) with `is_private = false`. A surface that filters
`WHERE tenant_id = $caller` (or runs under `withTenantContext`, whose RLS policy is
pure `tenant_id = app.tenant_id`) sees **zero** OEM rows for a real customer tenant.
This was the secret-shopper P0 (#2178/#2190): the asset chat saw 0 chunks for *every*
vendor. Discriminate it in one query:

```sql
-- if the corpus is all one system tenant + is_private=false, a per-tenant
-- (tenant_id=$caller / RLS) read returns ~0. Hybrid filter is required.
SELECT tenant_id::text, is_private, count(*) FROM knowledge_entries
WHERE manufacturer ILIKE '%<vendor>%' GROUP BY 1,2;
```

**Fix:** the hybrid read law — `(is_private = false OR tenant_id = $1)` on the **raw
owner pool** (BYPASSRLS), keeping any pure-tenant join (`cmms_equipment`) explicitly
`tenant_id = $caller`. Full law + reference impl: `.claude/rules/knowledge-entries-tenant-scoping.md`.

## Validity check: does the asked-for vendor/model/code even exist in the corpus?

Before concluding "retrieval is broken", confirm the **query data is valid** and the
content exists — a refusal can be *correct*. The secret shopper asked about a
**"Yaskawa GS20 F030"** that doesn't exist (GS20 is an **AutomationDirect** drive;
the corpus has no Yaskawa GS20 and no Yaskawa F030 — Yaskawa uses oC/oL/GF codes).
The honest post-fix behavior is to refuse, not fabricate. Discriminators:

```sql
-- which vendor actually documents this fault code?
SELECT manufacturer, count(*) FROM knowledge_entries WHERE content ILIKE '%<code>%' AND is_private = false GROUP BY 1 ORDER BY 2 DESC;
-- is this model tagged to the vendor the asset/user claims?
SELECT manufacturer, model_number, count(*) FROM knowledge_entries
WHERE (model_number ILIKE '%<model>%' OR content ILIKE '%<model>%') AND is_private = false GROUP BY 1,2 ORDER BY 3 DESC;
```

If the model/code is tagged to a *different* vendor than the asset, that's a data
problem (and `stripConflictingVendors`/`canonical_vendor` will correctly refuse or
re-scope, #2183/#2083) — not a retrieval bug. Re-test with a vendor/model that exists.

## When to use

- A bot/chat reply refuses or hedges for a question the KB should cover.
- A reply cites the wrong manufacturer, or drops the right one (cross-vendor).
- A seed (`tools/seeds/*.sql`) or upload just landed — confirm it's retrievable.
- `mira_bench` / a grounding eval regressed and you need the per-question cause.
- You're about to spec a retrieval fix — confirm the mechanism first.

## Environments (hard rules)

- Diagnose against **staging** (`doppler -p factorylm -c stg`). `recall_knowledge`
  reads are read-only. **Never `psql` prod** from a code session; verify prod state
  via `db-inspect.yml` (sanctioned read).
- The bench/diagnostic tenant is `QUICKSTART_TENANT_ID` (a UUID) — `MIRA_TENANT_ID`
  in stg is the literal string `"staging"` (not a valid UUID; will cast-error).
- Embedder: `nomic-embed-text` via Ollama (`OLLAMA_BASE_URL`, default
  `localhost:11434`). The stored column is `vector(768)` — any backfill MUST embed
  in the same model/dimension or cosine is silently meaningless.

## The four repeatable actions

### 1. Raw `recall_knowledge` diagnostic — "what does production actually return?"

The discriminating check. Run `/mira-diagnose-retrieval "<question>"` (see
`.claude/commands/mira-diagnose-retrieval.md`), or inline:

```python
# doppler run -p factorylm -c stg -- python
import os, httpx, sys; sys.path.insert(0, "mira-bots")
from shared.neon_recall import recall_knowledge
emb = httpx.post(f"{os.environ.get('OLLAMA_BASE_URL','http://localhost:11434')}/api/embeddings",
                 json={"model":"nomic-embed-text:latest","prompt":Q}, timeout=20).json()["embedding"]
rows = recall_knowledge(emb, os.environ["QUICKSTART_TENANT_ID"], limit=10, query_text=Q)
for i,r in enumerate(rows):
    print(i, r.get("manufacturer"), r.get("model_number"), "p"+str(r.get("source_page")),
          r.get("retrieval_streams"), r.get("rrf_score"))
```

Read: is the answer chunk present at all? At what rank? Via which **stream**
(`vector` / `product` / `bm25` / `like`)? **Zero `product`-stream rows when the
query names a product is the NULL-embedding smell** — go to action 2.

### 2. Corpus verify-before-spec — "does the answer even exist, and is it findable?"

Never spec a ranking/RRF fix for what is actually a content or embedding gap. Confirm:

```sql
-- answer exists?
SELECT manufacturer, model_number, source_page, left(content,120)
FROM knowledge_entries WHERE content ILIKE '%<answer phrase>%' AND is_private = false LIMIT 10;
-- never print rows with is_private = true: they are tenant uploads
-- is it embedded? (NULL embedding ⇒ invisible to vector + product streams)
SELECT source_type, count(*) total, count(*) FILTER (WHERE embedding IS NULL) no_emb
FROM knowledge_entries GROUP BY source_type ORDER BY no_emb DESC;
-- manufacturer tag variants (cross-vendor false-drop risk)
SELECT manufacturer, count(*) FROM knowledge_entries GROUP BY manufacturer ORDER BY 2 DESC;
```

Decide the layer from the evidence: exists + embedded but mis-ranked → ranking;
exists + NULL embedding → coverage (action 3); doesn't exist → seed it; wrong-tag
drop → cross-vendor (`uns_resolver.canonical_vendor`, #2083).

### 3. Embedding-coverage backfill + canary — "make seeded chunks retrievable"

**Writes the knowledge base: stop and get the user's OK before the non-dry-run backfill.**

SQL seeds insert text-only rows (no `embedding` column) → `embedding = NULL` →
invisible to the vector + product-name streams. Repair (full procedure:
`docs/runbooks/retrieval-embedding-coverage.md`). Never run the non-dry-run backfill against `prd`; a production repair goes through that runbook and a human, not this skill:

```bash
# dry-run, then backfill (staging; ANALYZE built-in)
doppler run -p factorylm -c stg -- python tools/backfill_knowledge_embeddings.py --dry-run
doppler run -p factorylm -c stg -- python tools/backfill_knowledge_embeddings.py
# lock it in — canary must stay green
NEON_DATABASE_URL=<stg> python -m pytest tests/test_embedding_coverage_canary.py -v
```

### 4. `mira_bench` before/after — disabled

> **Do not run `tests/mira_bench.py`.** Its retrieval admits the effective tenant's and the shared
> tenant's rows with no `is_private` filter, then puts that text into a cloud model request, so
> private uploads can leave the tenant boundary. It stays disabled until the runner restricts
> retrieval to the shared public corpus (tracked in #6209). Say so and stop if asked. Prove a
> retrieval change with actions 1 and 2 instead.

For reading a **previously recorded** run:

Compare **grounded total** and **grounded-vs-baseline** against the prior run, and
report **per-question net** (a +10 on Q01 is meaningless if two others go −6). The
bench bypasses the rag_worker cross-vendor filter, so it does NOT measure that layer
(#2083) — only the recall + answer path. Say which layer your change touched.

## Anti-patterns

- ❌ Concluding a retrieval cause from the bench's post-rerank output — run recall raw.
- ❌ Specifying an RRF/ranking fix before checking the chunk has an embedding.
- ❌ Backfilling with a non-768-dim / non-`nomic-embed-text` model (silent bad cosine).
- ❌ `psql` against prod to "just check" — use `db-inspect.yml`.
- ❌ Reporting a gross bench gain without the per-question net + regressions.

## Cross-references

- `.claude/commands/mira-diagnose-retrieval.md` — the raw-recall diagnostic command.
- `docs/runbooks/retrieval-embedding-coverage.md` — the backfill repair runbook.
- `tools/backfill_knowledge_embeddings.py` — the backfill tool (dim-guarded, idempotent).
- `tests/test_embedding_coverage_canary.py` — the NULL-embedding lock-in canary.
- `docs/superpowers/specs/2026-06-17-retrieval-null-embedding-coverage-gap.md` — the spec + recorded misdiagnosis.
- `.claude/skills/bot-grounding-tests/` — the regression net (run before pushing recall/RAG changes).
- `.claude/rules/knowledge-entries-tenant-scoping.md` — hybrid read law (is_private + shared corpus).
- `.claude/rules/debugging-conventions.md` §2 — verify schema/paths before guessing.
- `mira-bots/shared/neon_recall.py` — `recall_knowledge`, `_product_search`, `_merge_results`.
