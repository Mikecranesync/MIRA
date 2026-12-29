# CRA-308 offline recovery proof

Run from mira-hub with existing Hub dependencies, Playwright Chromium, Node 22, PostgreSQL 16 and pgvector. Use an **empty disposable loopback cluster** with a fresh database called mira_test. No production, staging, Doppler, customer material or network providers. The proof creates synthetic records. Dispose of that cluster after the run.

The example uses a dedicated port and the default local trust configuration of the disposable instance. The additional DDL supplies the search columns and uniqueness contract of the deployed knowledge table missing from the lightweight integration fixture. No product migration is required.

```bash
export PGHOST=127.0.0.1 PGPORT=56439 PGUSER=postgres PGDATABASE=mira_test
export TEST_DATABASE_URL=postgres://postgres@127.0.0.1:56439/mira_test
export MIRA_TEST_DB_CONFIRM=DISPOSABLE
export CRA308_PROOF="$(mktemp -d)"
set -eu
export MIRA_INTEGRATION_EXTRA_MIGRATIONS=016_component_templates.sql,017_installed_component_instances.sql,018_relationship_proposals.sql,021_namespace_builder.sql,023_grant_app_namespace_tables.sql,$(echo db/migrations/{049,076,077,082,095,096,097,098,100,101,102,104,111,112,118,119,120}_*.sql | sed 's@db/migrations/@@g;s/ /,/g'),$(sed -n 's/.*MIRA_INTEGRATION_EXTRA_MIGRATIONS: "\(032_decision.*\)"/\1/p' ../.github/workflows/ci.yml)
node scripts/setup-integration-db.mjs
psql -v ON_ERROR_STOP=1 <<'SQL'
CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE knowledge_entries ADD COLUMN IF NOT EXISTS content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english',content)) STORED, ADD COLUMN IF NOT EXISTS embedding vector(768), ADD COLUMN IF NOT EXISTS chunk_index int;
CREATE UNIQUE INDEX IF NOT EXISTS qa_chunk ON knowledge_entries(tenant_id,source_url,((metadata->>'chunk_index')::int)) WHERE (metadata->>'chunk_index') IS NOT NULL;
SQL
node_modules/.bin/vitest run --config vitest.integration.config.ts node-files-links.integration --reporter=verbose >"$CRA308_PROOF/pg.txt" 2>&1
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" TEST_DATABASE_URL="$TEST_DATABASE_URL" MIRA_TEST_DB_CONFIRM=DISPOSABLE CRA308_PROOF="$CRA308_PROOF" node_modules/.bin/vitest run --config vitest.integration.config.ts upload-browser.integration --reporter=verbose >"$CRA308_PROOF/browser.txt" 2>&1
```

The Chromium component host renders NewProjectSetup and NotebookChat. Its retry control calls the product uploadPdf and attachSource functions. The test serves the UI in memory and dispatches intercepted requests to the Hub handlers. The machine and file pickers start empty. Sessions are synthetic. The test interrupts linkFileToUpload once after the real PDF parser and PostgreSQL chunk writer finish. It checks the original IDs, source readiness, answer and citation, full reload, click to page 2, byte equality and three cross-tenant denials.

The synthetic answer stream and semantic judge run only when the random label from the PDF reaches their inputs. Retrieval is lexical with approved-source enforcement enabled. Embeddings remain offline. This proves component and handler behavior, with no claim of live model quality, authentication, deployed shell, representative OEM manual or physical device acceptance.
