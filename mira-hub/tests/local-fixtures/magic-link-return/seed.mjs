#!/usr/bin/env node
/**
 * Seeds the disposable database for the magic-link return browser test (#5753).
 *
 * Builds only the schema the sign-in and source-viewer path reads, from the
 * real migration files (the same set the free-technician-signup integration
 * test uses, plus the parked-upload table), then writes one synthetic tenant,
 * one synthetic user and one generated 30-page PDF from `seed.json`.
 *
 * Two connections, like production: the bootstrap superuser
 * (MLR_ADMIN_DATABASE_URL) only creates the roles, the database and the
 * extensions; the migrations and rows run as the non-superuser Hub role
 * (MLR_DATABASE_URL), which therefore owns the tables the Hub reads. The Hub
 * role's password comes from MLR_HUB_DB_PASSWORD, never from argv.
 *
 * Refuses any database that is not a local Unix socket or loopback, and
 * requires MIRA_TEST_DB_CONFIRM=DISPOSABLE. Never point it at staging or
 * production.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import pg from "pg";

const require = createRequire(import.meta.url);
const PDFDocument = require("pdfkit");
const { parse: parseConnectionString } = require("pg-connection-string");

const here = path.dirname(fileURLToPath(import.meta.url));
const hubRoot = path.resolve(here, "..", "..", "..");
const repoRoot = path.resolve(hubRoot, "..");
const seed = JSON.parse(fs.readFileSync(path.join(here, "seed.json"), "utf8"));
const journey = process.env.MLR_SUITE === "journey";
const citationPdfPath = process.env.MLR_CITATION_PDF;

if (process.env.MIRA_TEST_DB_CONFIRM !== "DISPOSABLE") {
  throw new Error("Set MIRA_TEST_DB_CONFIRM=DISPOSABLE to confirm this database is throwaway");
}
/** The connection string in `name`, refused unless it is a local socket or loopback. */
function localUrl(name) {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is required`);
  // Parse it the way the driver will, so a `?host=` override cannot hide a remote host.
  const host = String(parseConnectionString(url).host ?? "");
  if (!(path.isAbsolute(host) || ["127.0.0.1", "localhost", "::1"].includes(host))) {
    throw new Error(`Refusing ${name}: host ${host || "(none)"} is not a local socket or loopback`);
  }
  return url;
}
const adminUrl = localUrl("MLR_ADMIN_DATABASE_URL");
const hubUrl = localUrl("MLR_DATABASE_URL");
const hubPassword = process.env.MLR_HUB_DB_PASSWORD;
if (!hubPassword || hubPassword.length < 32) throw new Error("MLR_HUB_DB_PASSWORD (per-run, 32+ chars) is required");
const hubConn = parseConnectionString(hubUrl);
const HUB_ROLE = hubConn.user;
const HUB_DB = hubConn.database;
if (!HUB_ROLE || !HUB_DB) throw new Error("MLR_DATABASE_URL must name a user and a database");

const MIGRATIONS = [
  path.join(repoRoot, "mira-core/mira-ingest/db/migrations/008_hub_users_tenants.sql"),
  // assertAuthMigrationReady() reads the legacy tenants table; the integration
  // test creates the same minimal shape.
  "CREATE TABLE IF NOT EXISTS tenants (id UUID PRIMARY KEY, name TEXT NOT NULL, contact_email TEXT NOT NULL)",
  ...["107_pilot_access.sql", "108_pilot_applications.sql", "109_hub_users_terms_consent.sql",
    "116_verified_personal_onboarding.sql", "117_auth_schema_and_identity_provenance.sql",
    // The source viewer's byte route reads namespace_direct_uploads (027), whose
    // node_id references kg_entities (001); 059 adds the stored content.
    "001_knowledge_graph.sql", "027_namespace_direct_uploads.sql", "059_namespace_filing_cabinet.sql"]
    .map((name) => path.join(hubRoot, "db", "migrations", name)),
];

if (journey) {
  MIGRATIONS.push(
    path.join(hubRoot, "db", "integration-fixtures", "000_base_cmms_rls.sql"),
    // The shared test schema trims Atlas columns that the browser asset form reads/writes.
    // Readiness counts non-null embeddings. This fixture only permits unembedded chunks.
    `CREATE TYPE criticalitylevel AS ENUM ('low', 'medium', 'high', 'critical');
     DROP POLICY cmms_equipment_tenant ON cmms_equipment;
     ALTER TABLE cmms_equipment DROP CONSTRAINT cmms_equipment_tenant_id_fkey;
     ALTER TABLE cmms_equipment ALTER COLUMN tenant_id TYPE text USING tenant_id::text;
     CREATE POLICY cmms_equipment_tenant ON cmms_equipment FOR ALL TO factorylm_app
       USING (tenant_id IN (current_setting('app.tenant_id', true), current_setting('app.current_tenant_id', true)))
       WITH CHECK (tenant_id IN (current_setting('app.tenant_id', true), current_setting('app.current_tenant_id', true)));
     ALTER TABLE cmms_equipment
       ALTER COLUMN slug DROP NOT NULL, ALTER COLUMN path DROP NOT NULL,
       ADD COLUMN model_number text, ADD COLUMN serial_number text, ADD COLUMN equipment_type text,
       ADD COLUMN location text, ADD COLUMN department text, ADD COLUMN criticality criticalitylevel,
       ADD COLUMN work_order_count integer, ADD COLUMN total_downtime_hours numeric,
       ADD COLUMN last_maintenance_date timestamptz, ADD COLUMN last_work_order_at timestamptz,
       ADD COLUMN last_reported_fault text, ADD COLUMN description text, ADD COLUMN installation_date date,
       ADD COLUMN parent_asset_id uuid, ADD COLUMN manufacturer_part_number text;
     ALTER TABLE knowledge_entries ADD COLUMN embedding double precision[] CHECK (embedding IS NULL);
     CREATE TABLE troubleshooting_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());`,
    // The disposable database has no traffic to keep live while this index is created.
    fs.readFileSync(path.join(repoRoot, "mira-core/mira-ingest/db/migrations/006_knowledge_tsvector.sql"), "utf8")
      .replace("CREATE INDEX CONCURRENTLY IF NOT EXISTS", "CREATE INDEX IF NOT EXISTS"),
    ...["003_kb_hardening.sql", "004_asset_enrichment.sql", "010_kg_uns_path.sql", "011_grant_app_kb_access.sql", "012_qr_permanent_binding.sql",
      "015_equipment_uns_path.sql", "018_relationship_proposals.sql", "026_kg_entities_dedupe_and_constraint.sql",
      "029_kg_approval_state.sql", "032_decision_traces.sql", "045_knowledge_entries_chunk_anchors.sql",
      "049_grant_app_knowledge_entries_insert.sql", "055_decision_trace_confidence_and_feedback.sql",
      "061_grant_app_asset_enrichment_reports.sql", "063_visual_sessions.sql", "068_hub_uploads.sql", "069_visual_tenant_text.sql", "070_decision_traces_tenant_text.sql",
      "071_decision_traces_context_manifest.sql",
      "072_hub_uploads_content_sha256.sql", "073_equipment_notebooks.sql", "075_workspace_file_links.sql",
      "077_ingest_claim.sql", "079_grant_app_knowledge_entries_update.sql", "080_decision_traces_provider_usage.sql",
      "081_notebook_asset_binding.sql", "082_namespace_uploads_node_nullable.sql",
      "084_notebook_turn_basis_and_source_origin.sql", "085_notebook_source_canonical_provenance.sql",
      "086_notebook_turn_owner.sql", "087_notebook_thread_identity.sql", "088_notebook_turn_idempotency.sql",
      "089_notebook_turn_request_claim.sql", "090_decision_traces_turn_packet.sql", "091_decision_traces_turn_lifecycle.sql",
      "092_decision_traces_lifecycle_append_only.sql", "093_turn_ingress.sql", "094_decision_traces_lifecycle_invariant.sql",
      "095_asset_fix_records.sql", "096_asset_fix_records_notebook_fk.sql",
      "097_asset_fix_records_idempotency.sql", "098_asset_fix_records_request_fingerprint.sql", "111_notebook_domain_events_outbox.sql",
      "112_notebook_domain_events_notebook_fk.sql", "113_asset_observations.sql", "120_shift_passdown_evidence.sql"].map(
      (name) => path.join(hubRoot, "db", "migrations", name),
    ),
    `GRANT SELECT, INSERT, UPDATE ON kg_entities, kg_relationships TO factorylm_app;
     GRANT SELECT, INSERT ON kg_triples_log TO factorylm_app;
     GRANT SELECT, INSERT, UPDATE ON relationship_proposals TO factorylm_app;
     GRANT SELECT, INSERT ON relationship_evidence TO factorylm_app;`,
  );
}

function manualPdf(pages, citationPages) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, size: "LETTER" });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    for (let n = 1; n <= pages; n += 1) {
      doc.addPage();
      if (citationPages) {
        doc.fontSize(12).text(citationPages[n - 1], 72, 120, { lineBreak: false });
      } else {
        doc.fontSize(28).text("Synthetic drive manual", 72, 72);
        doc.fontSize(48).text(`Page ${n}`, 72, 160);
        doc.fontSize(12).text("Generated for the FactoryLM magic-link return browser test. Not a real manual.", 72, 260);
      }
    }
    doc.end();
  });
}

if (citationPdfPath) {
  const { pages } = JSON.parse(fs.readFileSync(path.join(here, "citation-fixture.json"), "utf8"));
  fs.writeFileSync(citationPdfPath, await manualPdf(pages.length, pages), { flag: "wx" });
}

// ---- bootstrap, as the superuser: roles, database, extensions only ----------
{
  // Parsed config, not connectionString: pg lets a connection string override `database`.
  const adminConfig = parseConnectionString(adminUrl);
  const admin = new pg.Client({ ...adminConfig, database: "postgres" });
  await admin.connect();
  try {
    const role = admin.escapeIdentifier(HUB_ROLE);
    await admin.query("DO $$ BEGIN CREATE ROLE factorylm_app NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${admin.escapeLiteral(hubPassword)}`);
    await admin.query(`GRANT factorylm_app TO ${role}`);
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(HUB_DB)} OWNER ${role}`);
  } finally {
    await admin.end();
  }
  const adminDb = new pg.Client({ ...adminConfig, database: HUB_DB });
  await adminDb.connect();
  try {
    await adminDb.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
    await adminDb.query("CREATE EXTENSION IF NOT EXISTS ltree");
    if (journey) await adminDb.query("CREATE EXTENSION IF NOT EXISTS btree_gist");
  } finally {
    await adminDb.end();
  }
}

// ---- schema and rows, as the non-superuser Hub role ------------------------
const client = new pg.Client({ connectionString: hubUrl });
await client.connect();
try {
  const who = await client.query("SELECT current_user AS name, rolsuper FROM pg_roles WHERE rolname = current_user");
  if (who.rows[0]?.rolsuper !== false) throw new Error("the Hub role must not be a superuser");
  for (const step of MIGRATIONS) {
    await client.query(step.endsWith(".sql") ? fs.readFileSync(step, "utf8") : step);
  }
  // 008 carries a historical seed row; this database holds only the synthetic account.
  await client.query("DELETE FROM hub_users WHERE id = 'mike-owner'");
  await client.query("DELETE FROM hub_tenants WHERE id = 'mike'");

  await client.query("BEGIN");
  await client.query("INSERT INTO hub_tenants (id, name) VALUES ($1, $2)", [seed.tenantId, seed.tenantName]);
  await client.query(
    `INSERT INTO hub_users (id, email, tenant_id, name, role, status)
     VALUES ($1, $2, $3, 'E2E Technician', 'owner', 'approved')`,
    [seed.userId, seed.email, seed.tenantId],
  );
  await client.query("UPDATE hub_tenants SET owner_user_id = $1 WHERE id = $2", [seed.userId, seed.tenantId]);
  const pdf = await manualPdf(seed.pages);
  await client.query(
    `INSERT INTO namespace_direct_uploads (id, tenant_id, filename, mime_type, size_bytes, content, created_by)
     VALUES ($1, $2, $3, 'application/pdf', $4, $5, $6)`,
    [seed.fileId, seed.tenantId, seed.filename, pdf.length, pdf, seed.userId],
  );
  await client.query("COMMIT");
  console.log(JSON.stringify({ seeded: true, hubRole: HUB_ROLE, hubRoleSuperuser: false, tenant: seed.tenantId, file: seed.fileId, pages: seed.pages, pdfBytes: pdf.length }));
} finally {
  await client.end();
}
