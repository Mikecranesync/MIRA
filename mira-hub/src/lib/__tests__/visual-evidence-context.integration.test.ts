/**
 * Visual-evidence context against REAL Postgres (migrations 063 + 069 applied
 * by scripts/setup-integration-db.mjs). Proves, on the actual schema and RLS:
 *
 *   - `promoteVisualObservations` and `loadVisualEvidenceForAsset` execute
 *     with NO Postgres error — before the fix, every call threw SQLSTATE
 *     42883 ("operator does not exist: text = uuid") because `tenant_id` on
 *     visual_session/evidence_item/observation is TEXT since migration 069,
 *     but the code compared it against a `::uuid`-cast bind param.
 *   - promotion matches EXACTLY the submitted observation ids, scoped to the
 *     bound asset and the confirmed photo — never a sibling, another photo,
 *     another asset, or another tenant.
 *   - `loadVisualEvidenceForAsset` isolates by asset and by tenant, and maps
 *     review_state to the trust the chat prompt renders.
 *   - the write path (`recordNameplateObservations`) round-trips through the
 *     read path end to end with a real TEXT tenant_id.
 *
 * Run: cd mira-hub && TEST_DATABASE_URL=… MIRA_TEST_DB_CONFIRM=DISPOSABLE \
 *   npm run db:integration:setup && \
 *   npx vitest run --config vitest.integration.config.ts src/lib/__tests__/visual-evidence-context.integration
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TENANT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const TENANT_B = "bbbbbbbb-0000-4000-8000-00000000000b";

// vi.mock factories are hoisted above every import, so the pool the mock hands
// to `@/lib/db` must itself be created in a hoisted block.
const { pool } = await vi.hoisted(async () => {
  const pg = await import("pg");
  return { pool: new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }) };
});

vi.mock("@/lib/db", () => ({ default: pool }));
vi.mock("@/lib/workspace-files", async (original) => ({
  ...await original<typeof import("@/lib/workspace-files")>(),
  sha256Hex: (b: Buffer) => `sha:${b.length}`,
  parkOrReuseFile: vi.fn(), claimIngest: vi.fn(),
  linkFileToUpload: vi.fn(), releaseIngestClaim: vi.fn(),
}));
vi.mock("@/lib/node-knowledge-ingest", () => ({
  ingestTextToNode: vi.fn(), deleteOrphanNodeIngest: vi.fn(),
}));
import { parkOrReuseFile, claimIngest, linkFileToUpload, releaseIngestClaim } from "../workspace-files";
import { ingestTextToNode } from "../node-knowledge-ingest";
import { keepPhotoAsSource } from "../../capabilities/photo-source";

import {
  correctVisualObservations,
  loadVisualEvidenceForAsset,
  loadVisualEvidenceForPhoto,
  loadRecentLookObservations,
  promoteVisualObservations,
  recordLookObservation,
  recordNameplateObservations,
} from "../visual-evidence-context";
import { attachSource, findVisibleOriginSource, getSourceResolution, validateChatSources } from "../equipment-notebooks";
import { withTenantContext } from "../tenant-context";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** Seed with the OWNER pool — bypasses RLS (superuser in the disposable
 *  container), matching prod's neondb_owner before SET LOCAL ROLE. */
async function q(sql: string, values: unknown[] = []) {
  const c = await pool.connect();
  try {
    return await c.query(sql, values);
  } finally {
    c.release();
  }
}

const ASSET_A1 = "a55e7a11-0000-4000-8000-0000000000a1";
const ASSET_A2 = "a55e7a11-0000-4000-8000-0000000000a2";
const FILE_1 = "f11e0000-0000-4000-8000-000000000001";
const FILE_2 = "f11e0000-0000-4000-8000-000000000002";

type SeededObservation = {
  id: string;
  sessionId: string;
  evidenceId: string;
  text: string;
};

let sessionA1: string;
let sessionA1Photo2: string;
let sessionA2: string;
let sessionB: string;
let evidenceA1Photo1: string;
let evidenceA1Photo2: string;
let evidenceA2: string;
let evidenceB: string;

let obsA1P1_mfr: SeededObservation; // photo 1, manufacturer — the one confirmed
let obsA1P1_model: SeededObservation; // photo 1, model — sibling, NOT submitted
let obsA1P2_serial: SeededObservation; // photo 2 on the SAME asset
let obsA2: SeededObservation; // another asset, same tenant
let obsB: SeededObservation; // another tenant
let obsAlreadyConfirmed: SeededObservation;
let obsRejected: SeededObservation;
let obsSuperseded: SeededObservation;

async function insertSession(tenantId: string, assetId: string): Promise<string> {
  const r = await q(
    `INSERT INTO visual_session (tenant_id, asset_id, title) VALUES ($1, $2::uuid, 'it-test')
     RETURNING session_id::text AS id`,
    [tenantId, assetId],
  );
  return String(r.rows[0].id);
}

async function insertEvidence(sessionId: string, tenantId: string, fileId: string): Promise<string> {
  const r = await q(
    `INSERT INTO evidence_item (session_id, tenant_id, source_type, original_hash, capture_meta)
     VALUES ($1::uuid, $2, 'nameplate', 'deadbeef', $3::jsonb)
     RETURNING evidence_id::text AS id`,
    [sessionId, tenantId, JSON.stringify({ file_id: fileId })],
  );
  return String(r.rows[0].id);
}

async function insertObservation(
  sessionId: string,
  tenantId: string,
  evidenceId: string,
  text: string,
  opts: { reviewState?: string; evidenceState?: string; supersededBy?: string | null } = {},
): Promise<SeededObservation> {
  const { reviewState = "unreviewed", evidenceState = "VISIBLE", supersededBy = null } = opts;
  const r = await q(
    `INSERT INTO observation
       (session_id, tenant_id, evidence_id, obs_kind, raw_value, normalized_value,
        evidence_state, confidence, extractor, review_state, superseded_by)
     VALUES ($1::uuid, $2, $3::uuid, 'property', $4, $4, $5, 0.9, 'nameplate', $6, $7::uuid)
     RETURNING observation_id::text AS id`,
    [sessionId, tenantId, evidenceId, text, evidenceState, reviewState, supersededBy],
  );
  return { id: String(r.rows[0].id), sessionId, evidenceId, text };
}

run("visual-evidence-context (integration)", () => {
  beforeAll(async () => {
    await q("DELETE FROM equipment_notebook_sources WHERE notebook_id='a55e7a11-0000-4000-8000-000000000077'");
    await q("DELETE FROM equipment_notebooks WHERE id='a55e7a11-0000-4000-8000-000000000077'");
    await q("DELETE FROM workspace_file_links WHERE file_id='f11e0000-0000-4000-8000-000000000077'");
    await q("DELETE FROM namespace_direct_uploads WHERE id='f11e0000-0000-4000-8000-000000000077'");
    await q("DELETE FROM knowledge_entries WHERE doc_id='d4643000-0000-4000-8000-000000000077' AND is_private = true AND tenant_id IN ($1,$2)", [TENANT_A,TENANT_B]);
    await q("DELETE FROM hub_uploads WHERE id='d4643000-0000-4000-8000-000000000077'");
    sessionA1 = await insertSession(TENANT_A, ASSET_A1);
    sessionA1Photo2 = await insertSession(TENANT_A, ASSET_A1);
    sessionA2 = await insertSession(TENANT_A, ASSET_A2);
    sessionB = await insertSession(TENANT_B, ASSET_A1); // same asset UUID, other tenant

    evidenceA1Photo1 = await insertEvidence(sessionA1, TENANT_A, FILE_1);
    evidenceA1Photo2 = await insertEvidence(sessionA1Photo2, TENANT_A, FILE_2);
    evidenceA2 = await insertEvidence(sessionA2, TENANT_A, FILE_1);
    evidenceB = await insertEvidence(sessionB, TENANT_B, FILE_1);

    obsA1P1_mfr = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "manufacturer: DURApulse");
    obsA1P1_model = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "model: GS10");
    obsA1P2_serial = await insertObservation(sessionA1Photo2, TENANT_A, evidenceA1Photo2, "serial: SN-2");
    obsA2 = await insertObservation(sessionA2, TENANT_A, evidenceA2, "manufacturer: OtherAsset");
    obsB = await insertObservation(sessionB, TENANT_B, evidenceB, "manufacturer: TenantB");
    obsAlreadyConfirmed = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "already: confirmed", {
      reviewState: "confirmed",
    });
    obsRejected = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "rejected: reading", {
      evidenceState: "REJECTED",
    });
    const superseder = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "superseder");
    obsSuperseded = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "superseded: reading", {
      supersededBy: superseder.id,
    });
  });

  afterAll(async () => {
    await q(`DELETE FROM observation WHERE tenant_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    await q(`DELETE FROM evidence_item WHERE tenant_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    await q(`DELETE FROM visual_session WHERE tenant_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    await q("DELETE FROM workspace_file_links WHERE file_id = 'f11e0000-0000-4000-8000-000000000099'");
    await q("DELETE FROM namespace_direct_uploads WHERE id = 'f11e0000-0000-4000-8000-000000000099'");
    await q("DELETE FROM workspace_file_links WHERE file_id = 'f11e0000-0000-4000-8000-000000000088'");
    await q("DELETE FROM namespace_direct_uploads WHERE id = 'f11e0000-0000-4000-8000-000000000088'");
    await q("DELETE FROM equipment_notebook_sources WHERE notebook_id=$1 AND tenant_id=$2", [ASSET_A1, TENANT_A]);
    await q("DELETE FROM equipment_notebooks WHERE id=$1 AND tenant_id=$2", [ASSET_A1, TENANT_A]);
    await q("DELETE FROM hub_uploads WHERE id IN ('d4643000-0000-4000-8000-000000000001','d4643000-0000-4000-8000-000000000002') AND tenant_id=$1", [TENANT_A]);
    await q("DELETE FROM equipment_notebook_sources WHERE notebook_id='a55e7a11-0000-4000-8000-000000000077'");
    await q("DELETE FROM equipment_notebooks WHERE id='a55e7a11-0000-4000-8000-000000000077'");
    await q("DELETE FROM workspace_file_links WHERE file_id='f11e0000-0000-4000-8000-000000000077'");
    await q("DELETE FROM namespace_direct_uploads WHERE id='f11e0000-0000-4000-8000-000000000077'");
    await q("DELETE FROM knowledge_entries WHERE doc_id='d4643000-0000-4000-8000-000000000077' AND is_private = true AND tenant_id IN ($1,$2)", [TENANT_A,TENANT_B]);
    await q("DELETE FROM hub_uploads WHERE id='d4643000-0000-4000-8000-000000000077'");
    await pool.end();
  });

  describe("promoteVisualObservations — real Postgres executes without error, and matches EXACT identity", () => {
    it("P1: correct tenant+asset+photo+exact observation id promotes exactly that id and flips review_state", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: [obsA1P1_mfr.id],
      });
      expect(out.promotedIds).toEqual([obsA1P1_mfr.id]);

      const row = await q(`SELECT review_state FROM observation WHERE observation_id = $1::uuid`, [obsA1P1_mfr.id]);
      expect(row.rows[0].review_state).toBe("confirmed");
    });

    it("P2: sibling observation on the SAME photo, not submitted, stays unreviewed", async () => {
      const before = await q(`SELECT review_state FROM observation WHERE observation_id = $1::uuid`, [
        obsA1P1_model.id,
      ]);
      expect(before.rows[0].review_state).toBe("unreviewed");

      await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: [obsA1P1_mfr.id], // deliberately NOT obsA1P1_model.id
      });

      const after = await q(`SELECT review_state FROM observation WHERE observation_id = $1::uuid`, [
        obsA1P1_model.id,
      ]);
      expect(after.rows[0].review_state).toBe("unreviewed");
    });

    it("P3: an observation from ANOTHER PHOTO on the same asset promotes 0", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1, // wrong photo — obsA1P2_serial belongs to FILE_2
        observationIds: [obsA1P2_serial.id],
      });
      expect(out.promotedIds).toEqual([]);
      const row = await q(`SELECT review_state FROM observation WHERE observation_id = $1::uuid`, [
        obsA1P2_serial.id,
      ]);
      expect(row.rows[0].review_state).toBe("unreviewed");
    });

    it("P4: an observation from ANOTHER ASSET (same tenant) promotes 0", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1, // wrong asset — obsA2 belongs to ASSET_A2
        fileId: FILE_1,
        observationIds: [obsA2.id],
      });
      expect(out.promotedIds).toEqual([]);
    });

    it("P5: an observation from ANOTHER TENANT promotes 0, row unchanged when read via the owner pool", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: [obsB.id], // belongs to TENANT_B
      });
      expect(out.promotedIds).toEqual([]);
      const row = await q(`SELECT review_state, tenant_id FROM observation WHERE observation_id = $1::uuid`, [
        obsB.id,
      ]);
      expect(row.rows[0].review_state).toBe("unreviewed");
      expect(row.rows[0].tenant_id).toBe(TENANT_B);
    });

    it("P6: all-malformed observationIds promotes 0, no rows changed, never enters the DB", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: ["", "not-a-uuid"],
      });
      expect(out.promotedIds).toEqual([]);
    });

    it("P7: boundEntityId null and fileId non-UUID promote 0", async () => {
      expect(
        await promoteVisualObservations({
          tenantId: TENANT_A,
          boundEntityId: null,
          fileId: FILE_1,
          observationIds: [obsA1P1_mfr.id],
        }),
      ).toEqual({ promotedIds: [] });
      expect(
        await promoteVisualObservations({
          tenantId: TENANT_A,
          boundEntityId: ASSET_A1,
          fileId: "not-a-uuid",
          observationIds: [obsA1P1_mfr.id],
        }),
      ).toEqual({ promotedIds: [] });
    });

    it("P8: already-confirmed / REJECTED / superseded rows are not live candidates — promote 0", async () => {
      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: [obsAlreadyConfirmed.id, obsRejected.id, obsSuperseded.id],
      });
      expect(out.promotedIds).toEqual([]);
    });
  });

  describe("P9: a promotion is visible through the UNCHANGED Slice 1 read path (order-independent)", () => {
    it("promote → loadVisualEvidenceForAsset shows that exact row as verified; its sibling stays candidate", async () => {
      // Own rows so this holds regardless of what P1–P8 did to the shared fixtures.
      const session = await insertSession(TENANT_A, ASSET_A1);
      const evidence = await insertEvidence(session, TENANT_A, FILE_1);
      const target = await insertObservation(session, TENANT_A, evidence, "voltage: 480V (P9)");
      const sibling = await insertObservation(session, TENANT_A, evidence, "frequency: 60Hz (P9)");

      const before = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1, 100));
      expect(before.find((r) => r.observationId === target.id)).toMatchObject({ trust: "candidate" });

      const out = await promoteVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        observationIds: [target.id],
      });
      expect(out.promotedIds).toEqual([target.id]);

      const after = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1, 100));
      expect(after.find((r) => r.observationId === target.id)).toMatchObject({ text: "voltage: 480V (P9)", trust: "verified", fileId: FILE_1 });
      expect(after.find((r) => r.observationId === sibling.id)).toMatchObject({ text: "frequency: 60Hz (P9)", trust: "candidate" });
    });
  });

  describe("loadVisualEvidenceForAsset — real Postgres executes without error, and isolates by asset + tenant", () => {
    it("R1+R4: returns exactly asset A1's active observations, fileId + photoHash populated, trust reflects review_state", async () => {
      const rows = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1));
      const byText = new Map(rows.map((r) => [r.text, r]));

      // The confirmed one from P1 above is verified; the untouched sibling is candidate.
      expect(byText.get("manufacturer: DURApulse")).toMatchObject({ trust: "verified", fileId: FILE_1 });
      expect(byText.get("model: GS10")).toMatchObject({ trust: "candidate", fileId: FILE_1 });
      expect(byText.get("serial: SN-2")).toMatchObject({ trust: "candidate", fileId: FILE_2 });
      expect(byText.get("serial: SN-2")?.photoHash).toBe("deadbeef");

      // REJECTED / superseded rows never surface as active evidence.
      expect(byText.has("rejected: reading")).toBe(false);
      expect(byText.has("superseded: reading")).toBe(false);
    });

    it("R2: cross-asset isolation — asset A2's rows never appear for A1 and vice versa", async () => {
      const a1 = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1));
      const a2 = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A2));

      expect(a1.some((r) => r.text === "manufacturer: OtherAsset")).toBe(false);
      expect(a2.some((r) => r.text === "manufacturer: OtherAsset")).toBe(true);
      expect(a2.some((r) => r.text === "manufacturer: DURApulse")).toBe(false);
    });

    it("R3: cross-tenant isolation — tenant B's rows never appear for tenant A's asset id, even though the asset UUID collides", async () => {
      const asTenantA = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1));
      expect(asTenantA.some((r) => r.text === "manufacturer: TenantB")).toBe(false);

      const asTenantB = await withTenantContext(TENANT_B, (c) => loadVisualEvidenceForAsset(c, TENANT_B, ASSET_A1));
      expect(asTenantB.map((r) => r.text)).toEqual(["manufacturer: TenantB"]);
    });

    it("R5: both functions resolve with no thrown Postgres error", async () => {
      await expect(
        withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1)),
      ).resolves.toBeDefined();
      await expect(
        promoteVisualObservations({ tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1, observationIds: [] }),
      ).resolves.toBeDefined();
    });
  });

  describe("recordNameplateObservations — write path round-trips through the read path (TEXT tenant_id, end to end)", () => {
    it("a fresh capture is written and immediately readable via loadVisualEvidenceForAsset", async () => {
      const written = await recordNameplateObservations({
        tenantId: TENANT_A,
        equipmentEntityId: ASSET_A2,
        fileId: FILE_2,
        photoHash: "roundtrip-hash",
        facts: [{ field: "voltage", rawText: "480V", value: "480V", confidence: 0.95 }],
        createdBy: "it-test",
        title: "round trip",
      });
      expect(written).not.toBeNull();
      expect(written?.observations).toHaveLength(1);

      const rows = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A2));
      const found = rows.find((r) => r.observationId === written?.observations[0].observationId);
      expect(found).toMatchObject({ text: "voltage: 480V", trust: "candidate", photoHash: "roundtrip-hash" });
    });
  });

  // ── Slice 3: a technician CORRECTION supersedes the exact vision reading it
  //    replaces — never destroys evidence, changes which observation is active.
  //    Real schema (063 + 069: TEXT tenant_id), real RLS, real transaction.
  describe("correctVisualObservations — correction supersedes the exact reading, preserves the trail", () => {
    let misread: SeededObservation; // "model: GS1O" — OCR misread on photo 1 of asset A1
    let siblingOk: SeededObservation; // "frequency: 60Hz" — same photo, untouched
    const readA1 = () => withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1, 100));
    const ownerRow = async (id: string) =>
      (await q(
        `SELECT raw_value, normalized_value, evidence_state, review_state, superseded_by::text AS superseded_by,
                extractor, session_id::text AS session_id, evidence_id::text AS evidence_id, metadata
           FROM observation WHERE observation_id = $1::uuid`,
        [id],
      )).rows[0];

    beforeAll(async () => {
      misread = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "model: GS1O");
      siblingOk = await insertObservation(sessionA1, TENANT_A, evidenceA1Photo1, "frequency: 60Hz");
    });

    it("C2–C7: another photo / another asset / another tenant / already-confirmed / nonexistent / foreign bound asset correct NOTHING", async () => {
      const base = { tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1, correctedBy: "it-tech" };
      for (const target of [obsA1P2_serial.id, obsA2.id, obsB.id, obsAlreadyConfirmed.id, "deadbeef-0000-4000-8000-000000000000"]) {
        const out = await correctVisualObservations({ ...base, corrections: [{ observationId: target, value: "X" }] });
        expect(out, target).toEqual({ corrected: [], mismatched: [] });
      }
      const foreign = await correctVisualObservations({
        ...base,
        boundEntityId: "deadbeef-0000-4000-8000-000000000000",
        corrections: [{ observationId: misread.id, value: "GS10" }],
      });
      expect(foreign).toEqual({ corrected: [], mismatched: [] });
      // Nothing was superseded anywhere and no replacement row appeared.
      const n = await q(`SELECT count(*)::int AS n FROM observation WHERE extractor = 'technician' AND tenant_id IN ($1,$2)`, [TENANT_A, TENANT_B]);
      expect(n.rows[0].n).toBe(0);
      expect((await ownerRow(misread.id)).evidence_state).toBe("VISIBLE");
    });

    it("C1 + C9: correcting 'model: GS1O' → 'GS10' inserts a technician/corrected replacement on the SAME photo, supersedes the misread with a pointer, and the chat read flips", async () => {
      // BEFORE: the misread is an active candidate in chat context.
      const before = await readA1();
      expect(before.find((r) => r.observationId === misread.id)).toMatchObject({ text: "model: GS1O", trust: "candidate" });

      const out = await correctVisualObservations({
        tenantId: TENANT_A,
        boundEntityId: ASSET_A1,
        fileId: FILE_1,
        corrections: [{ observationId: misread.id, value: " GS10 " }], // trimmed
        correctedBy: "it-tech",
      });
      expect(out.corrected).toHaveLength(1);
      expect(out.corrected[0].supersededId).toBe(misread.id);
      const replacementId = out.corrected[0].replacementId;

      // Replacement: human reading, verified trust, same session + evidence (photo), reverse pointer.
      const rep = await ownerRow(replacementId);
      expect(rep).toMatchObject({
        normalized_value: "model: GS10",
        raw_value: null,
        extractor: "technician",
        review_state: "corrected",
        evidence_state: "VISIBLE",
        superseded_by: null,
        session_id: misread.sessionId,
        evidence_id: misread.evidenceId,
      });
      expect(rep.metadata).toMatchObject({ corrected_from: misread.id, corrected_by: "it-tech", field: "model" });

      // Trail: the misread still exists, its own values untouched, pointing at the replacement.
      const old = await ownerRow(misread.id);
      expect(old).toMatchObject({
        raw_value: "model: GS1O",
        normalized_value: "model: GS1O",
        review_state: "unreviewed",
        evidence_state: "SUPERSEDED",
        superseded_by: replacementId,
      });

      // Sibling on the same photo untouched.
      expect(await ownerRow(siblingOk.id)).toMatchObject({ evidence_state: "VISIBLE", review_state: "unreviewed", superseded_by: null });

      // AFTER (the UNMODIFIED Slice 1 read): misread gone from context, correction present as verified.
      const after = await readA1();
      expect(after.find((r) => r.observationId === misread.id)).toBeUndefined();
      expect(after.find((r) => r.observationId === replacementId)).toMatchObject({ text: "model: GS10", trust: "verified" });
      expect(after.find((r) => r.observationId === siblingOk.id)).toMatchObject({ text: "frequency: 60Hz", trust: "candidate" });
    });

    it("C8 (Codex round 3 F1): a retry with the same correction writes nothing and is reported SATISFIED with the existing pair — never as lost", async () => {
      const ptr = await q(`SELECT superseded_by::text AS rep FROM observation WHERE observation_id = $1::uuid`, [misread.id]);
      const replacementId = ptr.rows[0].rep as string;
      const again = await correctVisualObservations({
        tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1,
        corrections: [{ observationId: misread.id, value: "GS10" }], correctedBy: "it-tech",
      });
      expect(again).toEqual({ corrected: [{ supersededId: misread.id, replacementId }], mismatched: [] });
      const reps = await q(`SELECT count(*)::int AS n FROM observation WHERE metadata->>'corrected_from' = $1`, [misread.id]);
      expect(reps.rows[0].n).toBe(1);
    });

    it("C8b: a retry with a DIFFERENT value for the already-corrected reading is not satisfied and writes nothing", async () => {
      const again = await correctVisualObservations({
        tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1,
        corrections: [{ observationId: misread.id, value: "GS20" }], correctedBy: "it-tech",
      });
      expect(again).toEqual({ corrected: [], mismatched: [] });
      const reps = await q(`SELECT count(*)::int AS n FROM observation WHERE metadata->>'corrected_from' = $1`, [misread.id]);
      expect(reps.rows[0].n).toBe(1);
    });

    it("same-value 'correction' is a no-op (that is a confirm, not a correction)", async () => {
      const out = await correctVisualObservations({
        tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1,
        corrections: [{ observationId: siblingOk.id, value: "60Hz" }], correctedBy: "it-tech",
      });
      expect(out).toEqual({ corrected: [], mismatched: [] });
      expect((await ownerRow(siblingOk.id)).evidence_state).toBe("VISIBLE");
    });

    it("C10: no row was ever deleted — the correction added exactly one observation", async () => {
      const n = await q(`SELECT count(*)::int AS n FROM observation WHERE extractor = 'technician' AND tenant_id = $1`, [TENANT_A]);
      expect(n.rows[0].n).toBe(1);
    });

    it("C8d (Codex F1): a replay that contradicts the identity confirmed by the same request is a mismatch, never satisfied", async () => {
      const out = await correctVisualObservations({
        tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1,
        corrections: [{ observationId: misread.id, value: "GS10" }], correctedBy: "it-tech",
        expected: { model: "GS20" },
      });
      expect(out).toEqual({ corrected: [], mismatched: [{ observationId: misread.id, field: "model" }] });
    });

    it("C8c (Codex F3): once the replacement is itself superseded, the replay is no longer satisfied and still writes nothing (run last: mutates the replacement)", async () => {
      const ptr = await q(`SELECT superseded_by::text AS rep FROM observation WHERE observation_id = $1::uuid`, [misread.id]);
      const replacementId = ptr.rows[0].rep as string;
      await q(`UPDATE observation SET evidence_state = 'SUPERSEDED' WHERE observation_id = $1::uuid`, [replacementId]);
      const again = await correctVisualObservations({
        tenantId: TENANT_A, boundEntityId: ASSET_A1, fileId: FILE_1,
        corrections: [{ observationId: misread.id, value: "GS10" }], correctedBy: "it-tech",
      });
      expect(again).toEqual({ corrected: [], mismatched: [] });
      const n = await q(`SELECT count(*)::int AS n FROM observation WHERE extractor = 'technician' AND tenant_id = $1`, [TENANT_A]);
      expect(n.rows[0].n).toBe(1);
    });
  });

  // ── #3788 — a Sensor LOOK observation persisted by `recordLookObservation`
  //    round-trips through `loadVisualEvidenceForPhoto`, keyed on the SERVER-VERIFIED
  //    file id, on an UNBOUND session (asset_id NULL). Isolates by tenant AND by
  //    file id, and stays INVISIBLE to the asset-keyed loader (no double-surfacing).
  //    Real schema (063 + 069 TEXT tenant), real RLS — the write goes through
  //    withTenantContext → SET LOCAL ROLE factorylm_app, not the owner seed helper.
  //    Nested inside this run() so it shares the pool (the shared afterAll ends it).
  describe("recordLookObservation / loadVisualEvidenceForPhoto — LOOK round-trips by file id, isolates by tenant", () => {
  const LOOK_FILE = "10041000-0000-4000-8000-0000000000f1";
  const OTHER_FILE = "10041000-0000-4000-8000-0000000000f2";
  const OBS_TEXT = "green indicator lit; no burn marks; terminal cover seated";

  beforeAll(async () => {
    const w = await recordLookObservation({
      tenantId: TENANT_A,
      fileId: LOOK_FILE,
      photoHash: "look-roundtrip-hash",
      text: OBS_TEXT,
      model: "together/vision-it",
      hazards: [{ code: "exposed_conductor", confidence: 0.93 }],
      capturedAt: "2026-09-19T12:00:00.000Z",
      createdBy: "it-look",
    });
    expect(w).not.toBeNull();
  });

  it("L1: the observation is readable by its file id, marked candidate, on an unbound session", async () => {
    const row = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForPhoto(c, TENANT_A, LOOK_FILE));
    expect(row).not.toBeNull();
    expect(row).toMatchObject({
      text: OBS_TEXT,
      trust: "candidate",
      fileId: LOOK_FILE,
      photoHash: "look-roundtrip-hash",
      hazards: [{ code: "exposed_conductor", confidence: 0.93 }],
    });
  });

  it("L2 (isolation CONTROL — must go red if tenant/file scoping breaks): a foreign tenant and a wrong file id both read NOTHING", async () => {
    const foreignTenant = await withTenantContext(TENANT_B, (c) => loadVisualEvidenceForPhoto(c, TENANT_B, LOOK_FILE));
    expect(foreignTenant).toBeNull();
    const wrongFile = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForPhoto(c, TENANT_A, OTHER_FILE));
    expect(wrongFile).toBeNull();
  });

  it("L3: the LOOK observation (asset_id NULL) is INVISIBLE to the asset-keyed loader — no double-surfacing", async () => {
    const byAsset = await withTenantContext(TENANT_A, (c) => loadVisualEvidenceForAsset(c, TENANT_A, ASSET_A1, 100));
    expect(byAsset.some((r) => r.text === OBS_TEXT)).toBe(false);
  });
  });



describe("LOOK conversation association without completed chat turns", () => {
  it("round-trips thread, owner and notebook scope even when photo bytes are reused", async () => {
    const fileId = "f11e0000-0000-4000-8000-000000000099";
    const scope = { notebookId: "22222222-2222-4222-8222-222222222222", ownerUserId: "scope-owner-a", threadId: "scope-thread-a" };
    const base = { tenantId: TENANT_A, fileId, photoHash: "same-bytes", text: "my original photo description", model: "fixture", capturedAt: "2026-09-24T12:00:00Z", createdBy: scope.ownerUserId, notebookId: scope.notebookId, threadId: scope.threadId };
    const own = await recordLookObservation(base);
    await recordLookObservation({ ...base, threadId: "scope-thread-b", text: "other thread description", hazards: [{ code: "arcing", confidence: 0.99 }] });
    await recordLookObservation({ ...base, createdBy: "scope-owner-b", text: "other owner description" });
    await recordLookObservation({ ...base, notebookId: "33333333-3333-4333-8333-333333333333", text: "other notebook description" });
    expect(await withTenantContext(TENANT_A, (c) => loadRecentLookObservations(c, TENANT_A, scope))).toEqual([]);
    await q("INSERT INTO namespace_direct_uploads (id, tenant_id, filename, mime_type) VALUES ($1, $2, 'scope-test.jpg', 'image/jpeg')", [fileId, TENANT_A]);
    await q("INSERT INTO workspace_file_links (tenant_id, file_id, target_type, target_id, role) VALUES ($1, $2, 'equipment_notebook', $3, 'photo')", [TENANT_A, fileId, scope.notebookId]);
    const rows = await withTenantContext(TENANT_A, (c) => loadRecentLookObservations(c, TENANT_A, scope));
    expect(rows).toHaveLength(1);
    expect(rows[0].observationId).toBe(own?.observationId);
    expect(rows[0].text).toBe("my original photo description");
    expect(rows[0].hazards).toEqual([{ code: "arcing", confidence: 0.99 }]);
    expect(await withTenantContext(TENANT_B, (c) => loadRecentLookObservations(c, TENANT_B, scope))).toEqual([]);
    await q("UPDATE observation SET review_state = 'rejected' WHERE observation_id = $1::uuid", [own?.observationId]);
    expect(await withTenantContext(TENANT_A, (c) => loadRecentLookObservations(c, TENANT_A, scope))).toEqual([]);
  });
});

  it("publishes an edited retry through the real Keep capability after ingestion fails after commit", async () => {
    const fileId = "f11e0000-0000-4000-8000-000000000077";
    const notebook = { id: "a55e7a11-0000-4000-8000-000000000077", nodeId: ASSET_A1, displayName: "retry test" };
    const scope = { notebookId: notebook.id, ownerUserId: "retry-tech", threadId: "retry-thread" };
    const docId = "d4643000-0000-4000-8000-000000000077";
    const original = await recordLookObservation({
      tenantId: TENANT_A, fileId, photoHash: "retry-photo", text: "-F53.3 /150",
      model: "fixture", capturedAt: "2026-09-24T12:00:00Z",
      createdBy: scope.ownerUserId, notebookId: notebook.id, threadId: scope.threadId,
    });
    await q("INSERT INTO equipment_notebooks (id,tenant_id,display_name,node_id) VALUES ($1,$2,'retry test',$3)", [notebook.id,TENANT_A,notebook.nodeId]);
    await q("INSERT INTO namespace_direct_uploads (id,tenant_id,filename,mime_type) VALUES ($1,$2,'retry.jpg','image/jpeg')", [fileId,TENANT_A]);
    await q("INSERT INTO workspace_file_links (tenant_id,file_id,target_type,target_id,role) VALUES ($1,$2,'equipment_notebook',$3,'photo')", [TENANT_A,fileId,notebook.id]);
    await q("INSERT INTO hub_uploads (id,tenant_id,filename,status,provider) VALUES ($1,$2,'review.txt','parsed','itest')", [docId,TENANT_A]);
    await q("INSERT INTO knowledge_entries (tenant_id,doc_id,content,verified,is_private) VALUES ($1,$3,'reviewed chunk',false,true),($2,$3,'foreign chunk',false,true)", [TENANT_A,TENANT_B,docId]);
    vi.mocked(parkOrReuseFile).mockResolvedValue({ fileId, uploadId: null } as never);
    vi.mocked(claimIngest).mockResolvedValue({ claimed: true, claimToken: "test-claim" } as never);
    vi.mocked(linkFileToUpload).mockResolvedValue(true);
    vi.mocked(releaseIngestClaim).mockResolvedValue(undefined as never);
    vi.mocked(ingestTextToNode).mockRejectedValueOnce(new Error("controlled ingestion failure"));
    const opts = { tenantId: TENANT_A, userId: scope.ownerUserId, notebook, fileId, threadId: scope.threadId };
    const attempted = { observationId: original!.observationId, text: "-F55.3 /150" };
    await expect(keepPhotoAsSource({ ...opts, reviewed: attempted })).rejects.toThrow("controlled ingestion failure");
    expect(await findVisibleOriginSource(TENANT_A, notebook.id, fileId)).toBeNull();
    const current = await withTenantContext(TENANT_A, c => loadVisualEvidenceForPhoto(c,TENANT_A,fileId,scope));
    expect(current).toMatchObject({ text: attempted.text, trust: "verified" });
    expect(current!.observationId).not.toBe(attempted.observationId);
    const editedText = "-F55.3 /15.0";
    // The original ID cannot overwrite a committed correction with new text.
    expect(await keepPhotoAsSource({ ...opts, reviewed: { ...attempted, text: editedText } })).toMatchObject({ ok: false, error: "photo_review_conflict" });
    vi.mocked(ingestTextToNode).mockResolvedValueOnce({ uploadId: docId, chunkCount: 1 } as never);
    const result = await keepPhotoAsSource({ ...opts, reviewed: { observationId: current!.observationId, text: editedText } });
    expect(result).toMatchObject({ ok: true, docId });
    const chunks = (await q("SELECT tenant_id::text,verified FROM knowledge_entries WHERE doc_id=$1 AND is_private = true AND tenant_id IN ($2,$3) ORDER BY tenant_id", [docId,TENANT_A,TENANT_B])).rows;
    expect(chunks).toEqual([{tenant_id:TENANT_A,verified:true},{tenant_id:TENANT_B,verified:false}]);
    expect((await findVisibleOriginSource(TENANT_A, notebook.id, fileId))?.docId).toBe(docId);
    expect(await withTenantContext(TENANT_A, c => loadVisualEvidenceForPhoto(c,TENANT_A,fileId,scope))).toMatchObject({ text: editedText, trust: "verified" });
    expect((await q("SELECT coalesce(normalized_value,raw_value) AS normalized_value FROM observation WHERE observation_id=$1", [original!.observationId])).rows[0].normalized_value).toBe("-F53.3 /150");
  });

  it("rejects delayed publication from an older independent conversation correction", async () => {
    const fileId = "f11e0000-0000-4000-8000-000000000066";
    const nb = "a55e7a11-0000-4000-8000-000000000066";
    const docs = ["d4643000-0000-4000-8000-000000000066", "d4643000-0000-4000-8000-000000000067"];
    const a = { notebookId: nb, ownerUserId: "tech-a", threadId: "conversation-a" };
    const b = { notebookId: nb, ownerUserId: "tech-b", threadId: "conversation-b" };
    await q("INSERT INTO equipment_notebooks (id,tenant_id,display_name,node_id) VALUES ($1,$2,'independent chains',$1)", [nb,TENANT_A]);
    await q("INSERT INTO namespace_direct_uploads (id,tenant_id,filename,mime_type) VALUES ($1,$2,'same-photo.jpg','image/jpeg')", [fileId,TENANT_A]);
    await q("INSERT INTO workspace_file_links (tenant_id,file_id,target_type,target_id,role) VALUES ($1,$2,'equipment_notebook',$3,'photo')", [TENANT_A,fileId,nb]);
    for (const doc of docs) await q("INSERT INTO hub_uploads (id,tenant_id,filename,status,provider) VALUES ($1,$2,'reading.txt','parsed','itest')", [doc,TENANT_A]);
    try {
      const observations = [];
      const photo = {
        tenantId: TENANT_A, fileId, photoHash: "publication-photo", model: "fixture",
        capturedAt: "2026-09-24T12:00:00Z", notebookId: nb,
      };
      for (const scope of [a, b]) {
        observations.push(await recordLookObservation({
          ...photo, text: "-F53.3 /150", createdBy: scope.ownerUserId, threadId: scope.threadId,
        }));
      }
      const correct = (scope: typeof a, observationId: string, value: string) => correctVisualObservations({ tenantId:TENANT_A,boundEntityId:null,fileId,correctedBy:scope.ownerUserId,conversation:scope,corrections:[{observationId,value}] });
      const ra = await correct(a, observations[0]!.observationId, "-F55.3 /150");
      const loadedA = await withTenantContext(TENANT_A,c=>loadVisualEvidenceForPhoto(c,TENANT_A,fileId,a));
      expect(loadedA!.observationId).toBe(ra.corrected[0].replacementId);
      // A is paused after reading load, before materialization/publication.
      const rb = await correct(b, observations[1]!.observationId, "-F55.3 /15.0");
      const publish = (scope: typeof a, id: string, doc: string) => attachSource(TENANT_A,nb,doc,{originFileId:fileId,addedBy:scope.ownerUserId,reviewedPhoto:{observationId:id,threadId:scope.threadId}});
      // A later model LOOK must not replace a committed review while B's
      // source materialization is pending, even though its observation is new.
      const late = await recordLookObservation({
        ...photo, text: "model reread", capturedAt: "2026-09-24T12:01:00Z",
        createdBy: "tech-c", threadId: "conversation-c",
      });
      expect(await attachSource(TENANT_A,nb,docs[0],{originFileId:fileId,addedBy:"tech-c",candidatePhoto:{observationId:late!.observationId,threadId:"conversation-c"},reuseVisibleOrigin:true})).toEqual({ok:false,error:"photo_review_conflict"});
      expect((await publish(b,rb.corrected[0].replacementId,docs[1])).ok).toBe(true);
      expect(await publish(a,loadedA!.observationId,docs[0])).toEqual({ok:false,error:"photo_review_conflict"});
      expect((await findVisibleOriginSource(TENANT_A,nb,fileId))?.docId).toBe(docs[1]);
      expect(await validateChatSources(TENANT_A,nb,[docs[1]])).toMatchObject({ok:true,docIds:[docs[1]]});
      expect((await validateChatSources(TENANT_A,nb,[docs[0]])).ok).toBe(false);
      // A's conversation reading remains readable; only publication is obsolete.
      expect((await withTenantContext(TENANT_A,c=>loadVisualEvidenceForPhoto(c,TENANT_A,fileId,a)))?.text).toBe("-F55.3 /150");
    } finally {
      await q("DELETE FROM equipment_notebook_sources WHERE notebook_id=$1",[nb]);
      await q("DELETE FROM equipment_notebooks WHERE id=$1",[nb]);
      await q("DELETE FROM workspace_file_links WHERE file_id=$1",[fileId]);
      await q("DELETE FROM namespace_direct_uploads WHERE id=$1",[fileId]);
      await q("DELETE FROM hub_uploads WHERE id=ANY($1::uuid[])",[docs]);
    }
  });

  it("print correction preserves original, rejects foreign scope, and recalls exact punctuation with hazards", async () => {
    const fileId = "f11e0000-0000-4000-8000-000000000088";
    const scope = { notebookId: ASSET_A1, ownerUserId: "print-tech", threadId: "print-thread" };
    const reading = await recordLookObservation({
      tenantId: TENANT_A, fileId, photoHash: "print-photo", text: "-F53.3 /150",
      model: "fixture", capturedAt: "2026-09-24T12:00:00Z",
      createdBy: scope.ownerUserId, notebookId: scope.notebookId, threadId: scope.threadId,
      hazards: [{ code: "arcing", confidence: 0.99 }],
    });
    expect(reading).not.toBeNull();
    await q("INSERT INTO namespace_direct_uploads (id, tenant_id, filename, mime_type) VALUES ($1, $2, 'print.jpg', 'image/jpeg') ON CONFLICT (id) DO NOTHING", [fileId, TENANT_A]);
    await q("INSERT INTO workspace_file_links (tenant_id, file_id, target_type, target_id, role) VALUES ($1, $2, 'equipment_notebook', $3, 'photo') ON CONFLICT DO NOTHING", [TENANT_A, fileId, scope.notebookId]);
    const docs = ["d4643000-0000-4000-8000-000000000001", "d4643000-0000-4000-8000-000000000002"];
    await q("INSERT INTO equipment_notebooks (id, tenant_id, display_name, node_id) VALUES ($1,$2,'print test',$1)", [scope.notebookId, TENANT_A]);
    for (const doc of docs) await q("INSERT INTO hub_uploads (id,tenant_id,filename,status,provider) VALUES ($1,$2,'review.txt','parsed','itest')", [doc,TENANT_A]);
    const candidate = { originFileId: fileId, addedBy: scope.ownerUserId, reuseVisibleOrigin: true, candidatePhoto: { observationId: reading!.observationId, threadId: scope.threadId } };
    expect((await attachSource(TENANT_A, scope.notebookId, docs[0], candidate)).ok).toBe(true);
    const value = "-F55.3 /15.0\n" + "Reviewed drawing line. ".repeat(20).trim();
    const opts = { tenantId: TENANT_A, boundEntityId: null, fileId, correctedBy: scope.ownerUserId, conversation: scope, corrections: [{ observationId: reading!.observationId, value }] };
    for (const change of [
      { tenantId: TENANT_B }, { fileId: FILE_2 },
      { conversation: { ...scope, notebookId: ASSET_A2 } },
      { conversation: { ...scope, threadId: "other-thread" } },
      { correctedBy: "other-tech", conversation: { ...scope, ownerUserId: "other-tech" } },
    ]) expect((await correctVisualObservations({ ...opts, ...change })).corrected).toEqual([]);
    const results = await Promise.all([correctVisualObservations(opts), correctVisualObservations(opts)]);
    expect(results[0].corrected).toHaveLength(1);
    expect(results[1]).toEqual(results[0]);
    // No replacement source has been materialized yet. The obsolete source
    // must already be excluded from fresh retrieval, while old citations survive.
    expect(await findVisibleOriginSource(TENANT_A, scope.notebookId, fileId)).toBeNull();
    expect((await validateChatSources(TENANT_A, scope.notebookId, [docs[0]])).ok).toBe(false);
    expect((await getSourceResolution(TENANT_A, scope.notebookId, docs[0]))?.docId).toBe(docs[0]);
    expect(await attachSource(TENANT_A, scope.notebookId, docs[0], {
      originFileId: fileId, addedBy: scope.ownerUserId, reuseVisibleOrigin: true,
      candidatePhoto: { observationId: reading!.observationId, threadId: scope.threadId },
    })).toEqual({ok:false,error:"photo_review_conflict"});
    const original = (await q("SELECT coalesce(normalized_value, raw_value) AS text, evidence_state, superseded_by::text FROM observation WHERE observation_id = $1", [reading!.observationId])).rows[0];
    expect(original.text).toBe("-F53.3 /150");
    expect(original.evidence_state).toBe("SUPERSEDED");
    expect(original.superseded_by).toBe(results[0].corrected[0].replacementId);
    const retained = await withTenantContext(TENANT_A, c => loadVisualEvidenceForPhoto(c, TENANT_A, fileId, scope));
    expect(retained?.text).toBe(value);
    expect(retained?.trust).toBe("verified");
    expect(retained?.hazards).toEqual([{ code: "arcing", confidence: 0.99 }]);
    expect((await withTenantContext(TENANT_A, c => loadRecentLookObservations(c, TENANT_A, scope)))[0]?.text).toBe(value);
    const revision = await correctVisualObservations({ ...opts, corrections: [{ observationId: retained!.observationId, value: value + "\nReviewed again." }] });
    expect(revision.corrected).toHaveLength(1);
    expect((await withTenantContext(TENANT_A, c => loadVisualEvidenceForPhoto(c, TENANT_A, fileId, scope)))?.text).toBe(value + "\nReviewed again.");
    expect((await correctVisualObservations(opts)).corrected).toEqual([]); // obsolete replay cannot revive old text
    // A delayed materialization of the previous review cannot replace its revision.
    const attachOpts = { originFileId: fileId, addedBy: scope.ownerUserId, sourceRole: "photo",
      reviewedPhoto: { observationId: retained!.observationId, threadId: scope.threadId } };
    try {
      expect(await attachSource(TENANT_A, scope.notebookId, docs[0], attachOpts))
        .toEqual({ ok: false, error: "photo_review_conflict" });
      expect(await findVisibleOriginSource(TENANT_A, scope.notebookId, fileId)).toBeNull();
      await attachSource(TENANT_A, scope.notebookId, docs[0], { originFileId: fileId, reuseVisibleOrigin: true });
      const fresh = { ...attachOpts, reviewedPhoto: { ...attachOpts.reviewedPhoto, observationId: revision.corrected[0].replacementId } };
      expect((await attachSource(TENANT_A, scope.notebookId, docs[1], fresh)).ok).toBe(true);
      expect((await findVisibleOriginSource(TENANT_A, scope.notebookId, fileId))?.docId).toBe(docs[1]);
      expect(await validateChatSources(TENANT_A, scope.notebookId, [docs[0]])).toMatchObject({ok:true,docIds:[docs[1]]});
      const late = await attachSource(TENANT_A, scope.notebookId, docs[0], candidate);
      expect(late).toEqual({ ok: true, docId: docs[1], alreadyAttached: true });
      expect((await q("SELECT doc_id FROM equipment_notebook_sources WHERE notebook_id=$1 AND superseded_at IS NULL", [scope.notebookId])).rows).toEqual([{doc_id:docs[1]}]);
      // Force both requests to wait on the notebook, then release together.
      // Whichever wins scheduling, the reviewed revision must be the only source.
      await q("DELETE FROM equipment_notebook_sources WHERE notebook_id=$1", [scope.notebookId]);
      const barrier = await pool.connect();
      await barrier.query("BEGIN");
      await barrier.query("SELECT id FROM equipment_notebooks WHERE id=$1 FOR UPDATE", [scope.notebookId]);
      const pending = Promise.all([
        attachSource(TENANT_A, scope.notebookId, docs[0], candidate),
        attachSource(TENANT_A, scope.notebookId, docs[1], fresh),
      ]);
      let waiting = 0;
      try {
        for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
          const blocked = await q(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock'
              AND query LIKE 'SELECT id FROM equipment_notebooks WHERE tenant_id%'`);
          waiting = blocked.rows[0].n;
          if (waiting < 2) await new Promise(resolve => setTimeout(resolve, 10));
        }
      } finally {
        await barrier.query("COMMIT");
        barrier.release();
      }
      const [oldSave, reviewedSave] = await pending;
      expect(reviewedSave.ok).toBe(true);
      if (oldSave.ok) expect(oldSave.docId).toBe(docs[1]);
      else expect(oldSave.error).toBe("photo_review_conflict");
      expect(waiting).toBe(2);
      expect((await q("SELECT doc_id FROM equipment_notebook_sources WHERE notebook_id=$1 AND superseded_at IS NULL", [scope.notebookId])).rows).toEqual([{doc_id:docs[1]}]);
      expect(await attachSource(TENANT_A, scope.notebookId, docs[0], { ...fresh, addedBy: "other-tech" })).toEqual({ok:false,error:"photo_review_conflict"});
      expect(await attachSource(TENANT_A, scope.notebookId, docs[0], { ...fresh, reviewedPhoto: { ...fresh.reviewedPhoto, threadId: "other-thread" } })).toEqual({ok:false,error:"photo_review_conflict"});
    } finally {
      await q("DELETE FROM equipment_notebook_sources WHERE notebook_id=$1", [scope.notebookId]);
      await q("DELETE FROM equipment_notebooks WHERE id=$1", [scope.notebookId]);
      await q("DELETE FROM hub_uploads WHERE id=ANY($1::uuid[])", [docs]);
    }
    await q("DELETE FROM workspace_file_links WHERE file_id = $1", [fileId]);
    await q("DELETE FROM namespace_direct_uploads WHERE id = $1", [fileId]);
  });

});
