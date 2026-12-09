# Investigation: notebook chat false refusals (#5710, #5677, #6004; carved out of PR #6030)

**Status:** behavior as implemented on `fix/notebook-false-refusals-core`, the part of #6030 that passed
review (owner option C, 2026-11-28). The table-row trimming was taken out and is tracked in #6200: **table
passages are bounded exactly as on main (1200 characters, then an ellipsis).** All evidence below is
synthetic regression input or local test output, not an OEM fact and not a staging or production
verification. Component line: `mira-hub` 2.70.2 (hotfix; no root `VERSION`, see `docs/versioning.md`).

## What was wrong

The Equipment Notebook answered "the excerpts do not contain..." although the answer was in text the
retrieval had already returned or pointed to:

1. **Context truncation (NOT fixed here, #6200).** A long table chunk is cut to a fixed prefix, so a late
   row (F081, P06.53, a solid-yellow LED row) never reaches the model. Every attempt to trim tables to the
   requested rows lost applicability text in review, so tables stay as on main.
2. **Duplicate and distinct passages.** Two distinct passages of one page, or the same passage retrieved
   both flattened and line-broken, were not handled as one page's evidence.
3. **Unfetched references.** A passage saying "see page 45" never brought page 45 into the prompt or the
   citations.
4. **Validators judged different text than the model saw**, and citation numbers could alias two
   documents that share a file name and page.
5. **Output hygiene.** Draft markers ("rewrite:") or an unexpected script could be released.

## What the code does now

| Area | Behavior | Where |
|---|---|---|
| Passage text | Unchanged from main: each passage is cut at 1200 characters. No row selection. | `lib/manual-rag.ts` |
| Passage set | Every DISTINCT passage of a page reaches the model under that page's one citation number. Copies that differ only in whitespace are one passage, shown once, and the line-broken copy wins over a flattened one. | `capabilities/context-selection.ts` (`modelVisibleChunks`) |
| Page references | One hop, upstream of citations: a retrieved notebook chunk's "see page N" is resolved by printed `page_label` to its single physical page **inside the same document and file**, read under the tenant, the validated document set and the approval predicate, with retrieval's model-admission rule applied. Bounded (5 targets, 8 chunks/page, 20 chunks, 2 queries, per-query timeout capped by a 4 s deadline). Section numbers are not pages. No label means nothing is added. The formatter no longer fetches pages itself. | `capabilities/referenced-pages.ts`, route |
| One evidence set | The added chunks are appended after retrieved and safety-chapter chunks, so the prompt, source chips, citations, cited-page safety read and validators all read the same list. | `chat/route.ts` |
| Source identity | `docId + file + physical page` for document-bound chunks (legacy OEM chunks keep file+page), shared by the prompt, chips, route citations, support/claim validators, safety statement and cited-page read. | `capabilities/citation-source-key.ts` |
| Validators | Support, supporting-quote and claim-shadow checks read the same passage set as the prompt (`modelVisibleChunks`) and the same 1200-character prefix as on main. A dropped duplicate is not evidence. | `supporting-quote.ts`, `claim-verifier-shadow.ts` |
| Output hygiene | One deterministic check for every candidate admitted to buffered release (first draft, quoted recovery, semantic redraft and its shown text). Expected scripts come from the technician's turn(s); an unexpected script run must appear verbatim in the evidence; draft markers are rejected. A failure shows an honest "I could not produce a clean reply" text with no basis and no citations, and is recorded and replayed as status `error` (a durable `output_hygiene_failure` marker; never "insufficient evidence", never a provider-exhaustion reason). A clear Latin-script turn overrides an earlier non-Latin turn; only an identifier-only follow-up keeps the thread's scripts; a non-Latin name is accepted only when it appears in text the model was actually shown. Gate off stays legacy (what was streamed is what is saved). `withAnswerLanguage` no longer calls a non-Latin question English. No new model, translation or judge call. | `capabilities/answer-hygiene.ts`, `answer-language.ts` |

## What this does NOT fix

- **Late table rows (#6200).** A row past character 1200 of its passage still does not reach the model,
  so the F081, S7-1200 yellow LED, GS10 P06.53, #5998 overcurrent and F16 P047 cases still refuse.
- **Retrieval ranking.** The #5998 root cause is that retrieval never returned pp.161-162 for "What causes
  overcurrent faults on a PowerFlex 525?". Nothing here touches BM25, vectors or boosts.
- **Unlabelled documents** get no page expansion (a printed page is never assumed equal to the PDF page).
  Plural ranges ("pp. 10-12") are not followed. The shared-OEM lane and the asset/namespace/quickstart
  routes are not expanded.
- **Field verification.** No staging, production or physical-device run was made. The notebook route tests
  use controlled auth, domain functions, ordinary retrieval and a stubbed provider; the expansion's SQL
  scope is proven separately on a disposable Postgres.
- **Type debt.** Full `tsc` output is identical to accepted `main` (all diagnostics pre-existing, none in
  the touched files). The Next.js `SecurityFatalError` advisory in the Hub build is a pre-existing,
  unresolved gate and is not addressed by this PR.

## How it is tested (real commands)

From `mira-hub/`:

```bash
# unit + route tests (default CI): passage set, expansion, identity, hygiene, Hub eval fixtures
npx vitest run src/lib/__tests__/manual-rag-context-survival.test.ts \
  src/capabilities/__tests__/evidence-identity-visibility.test.ts \
  src/capabilities/__tests__/evidence-identity-visibility.route.test.ts \
  src/capabilities/__tests__/referenced-page-expansion.route.test.ts \
  src/capabilities/__tests__/output-hygiene-release.route.test.ts \
  src/capabilities/__tests__/hub-eval-fixtures.route.test.ts \
  src/lib/__tests__/manual-rag-cross-ref.test.ts
# real Postgres (disposable database only: TEST_DATABASE_URL + MIRA_TEST_DB_CONFIRM=DISPOSABLE)
node scripts/setup-integration-db.mjs
npx vitest run --config vitest.integration.config.ts src/capabilities/__tests__/referenced-pages.integration.test.ts
npx tsc --noEmit --incremental false -p .
```

From the repo root: `python3 -m pytest tests/eval/test_hub_profile_fixtures.py` and
`python3 tools/qa/security/check_knowledge_entries_filters.py`.

Fixtures `tests/eval/fixtures/73` and `76` carry a `hub_notebook` block and `runner: hub_notebook` (the
late-table-row fixtures 70, 71, 72, 74 and 75 left with the trimming; see #6200): they are
executed by the Hub harness (complete row visible to the provider, answered status, resolved citation
document **and** physical page, stream equals persisted reply). The `/v1/chat/completions` pipeline runner
excludes and logs them, because its any-keyword grading cannot distinguish an answer from a refusal that
repeats a keyword.

Every guard was shown to fail on its regression by an applied-and-restored narrow mutation; the first
failures and mutation results are summarised in the PR body.
