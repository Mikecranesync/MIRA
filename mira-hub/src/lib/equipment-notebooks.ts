/**
 * Equipment Notebook domain — persistence + validation.
 *
 * One physical machine = one notebook = one bounded source set. A notebook
 * wraps a kg_entities node (node_id) so the existing v2 ingest and doc-scoped
 * retrieval serve it unchanged; these helpers own only the product semantics.
 *
 * Pool discipline (audit §8): notebook tables + kg_entities run inside
 * withTenantContext (UUID family, RLS in-type); hub_uploads has no RLS/grant
 * and is queried on the raw pool with an explicit tenant predicate, comparing
 * hub_uploads.tenant_id (TEXT) against the session UUID as text.
 */

import type { PoolClient } from "pg";
import { acceptedTurnContext, requestPayloadSql, turnRequestEnvelope, wrapTurnRequest, type AcceptedTurnContext } from "@/capabilities/turn-recovery/accepted-context";
import pool from "@/lib/db";
import { withTenantContext } from "@/lib/tenant-context";
import { deriveReadiness, deriveSearchable, type Readiness, type SearchableFix } from "@/lib/document-readiness";
import { embedOnWriteEnabled } from "@/lib/node-knowledge-ingest";
import { insertWithUniqueFallback } from "@/lib/pg-unique-retry";
import { clearConfirmedNumbers } from "@/capabilities/confirmed-numbers";

/** Short disambiguator for an internal backing-node name. Never user-facing. */
function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}

export type IdentityStatus = "unknown" | "candidate" | "user_confirmed" | "verified";
export type MatchState = "candidate" | "user_confirmed" | "verified" | "rejected";

export type EquipmentNotebook = {
  id: string;
  displayName: string;
  manufacturer: string | null;
  model: string | null;
  catalogNumber: string | null;
  serialNumber: string | null;
  equipmentType: string | null;
  assetTag: string | null;
  locationLabel: string | null;
  identityStatus: IdentityStatus;
  identityConfidence: number | null;
  identitySourceType: string | null;
  nodeId: string;
  sourceCount: number;
  lastOpenedAt: string | null;
  createdAt: string;
  /** Canonical asset binding (081). `null` when the notebook is unbound. */
  asset: NotebookAssetBinding | null;
};

/**
 * How the asset arrived. A QR scan is a SELECTION, not a confirmation —
 * stickers get swapped during a rebuild, and two identical bench conveyors are
 * indistinguishable to a sticker. Confirmation is a separate, human act.
 *
 * There is no `gps` member: GPS cannot resolve one machine from its neighbour
 * indoors, so recording it as identity provenance would launder a guess.
 */
/**
 * Entity types a notebook may be bound to: a MACHINE, never a place.
 *
 * Two vocabularies exist and both are legitimate. Seeded/bridged rows carry
 * `equipment` (the CV-101 bridge, and every notebook's own backing node), while
 * the namespace builder's API mints `asset` — its allowed kinds are site, plant,
 * area, line, production_line, asset, component, ... with no `equipment` at all.
 * Accepting only `equipment` meant a machine created through the UI could never
 * be bound, which is the gap this set closes.
 *
 * What stays excluded is the point: `area`, `line`, `site`, `plant`,
 * `production_line`. Every user-created node is minted `verified` with a
 * uns_path regardless of kind, so without this exclusion a notebook could bind
 * to a LINE — and a later live-evidence probe scoped by `uns_path <@` would
 * scale to the whole line and render a sibling machine's reading as this
 * machine's current state. Silent and plausible.
 */
export const MACHINE_ENTITY_TYPES = new Set(["equipment", "asset"]);

export const ASSET_SELECTION_METHODS = [
  "asset_picker",
  "qr",
  "nfc",
  "work_order",
  "nameplate",
  "manual_entry",
] as const;
export type AssetSelectionMethod = (typeof ASSET_SELECTION_METHODS)[number];

export type NotebookAssetBinding = {
  /** kg_entities.entity_id — the cmms_equipment UUID as text. */
  entityId: string;
  /**
   * The bound asset's CURRENT technician-facing identity, resolved live from
   * kg_entities on the read path (Slice 0) — never the notebook's frozen
   * display_name/asset_tag. `name` is kg_entities.name (e.g. "Discharge
   * Conveyor"); `assetTag` is properties->>'asset_tag' (e.g. "CV-101", the
   * sticker/search handle). Both null on write-path RETURNING (no join there)
   * and for a binding whose asset row is missing/unverified — callers fall back
   * to the notebook's own fields. See docs/prd Slice 0 + dogfood-cv101-identity.
   */
  name: string | null;
  assetTag: string | null;
  selectedVia: AssetSelectionMethod | null;
  /** Null means selected-but-unconfirmed; the UI must show that state. */
  confirmedBy: string | null;
  confirmedAt: string | null;
};

export type NotebookSource = {
  docId: string;
  filename: string | null;
  status: string | null;
  enabledByDefault: boolean;
  matchState: MatchState;
  sourceRole: string | null;
  pages: number | null;
  fileId: string | null; // namespace_direct_uploads id for the byte-serving viewer
  /** 084: the canonical file this doc DERIVES from — the nameplate photograph
   *  behind a materialized nameplate text doc. The viewer shows this as the
   *  primary object; the doc's own bytes become "source details". */
  originFileId: string | null;
  /** Persisted applicability evidence (075 match_evidence) — matched tokens,
   *  evidence pages, decision method, discovery/final URLs, confidence. */
  matchEvidence: unknown | null;
  /** "Ready to Ask" contract (see lib/document-readiness.ts). Derived, not
   *  stored — a projection of upload status + materialized chunk facts. The
   *  composer gates on `readiness.canChat`, which never depends on embeddings.
   *  TEXT readiness only — says nothing about approval/enabled/completeness.
   *  Any renderer that needs to say whether chat will actually search this
   *  document reads `searchable`/`searchableLabel` below, never this label
   *  raw (#5456: an OFF/partial candidate can carry `readiness.label ===
   *  "Ready to ask"`). */
  readiness: Readiness;
  /** #5456 — derived projection of matchState + enabledByDefault + readiness +
   *  manual-completeness (see lib/document-readiness.ts `deriveSearchable`).
   *  THE answer to "will chat search this document right now". */
  searchable: boolean;
  /** Short, technician-facing copy for `searchable` — says "off" or "partial"
   *  plainly instead of letting a raw `readiness.label` contradict the chat. */
  searchableLabel: string;
  /** Whether a renderer must show `searchableLabel` (anything but a plain
   *  "Ready to ask") — true for an enabled partial manual too. */
  searchableWarning: boolean;
  /** The one next step for an unsearchable document ("use" | "full_manual" |
   *  "wait"), null when there is none. Renderers offer exactly this. */
  searchableFix: SearchableFix;
  /** Garage pilot L2: pages the ingest flagged `text_repair = unmapped_glyph`
   *  (a number whose glyph the PDF cannot map — "5�1" for 5.1). Counted
   *  beside readiness, never folded into it: "N pages did not read cleanly". */
  unreadablePages: number;
  /** Garage pilot PR-6: the `metadata.extraction_version` the document's stored
   *  chunks carry — null when ANY chunk is unstamped (pre-PR-1 flat rows still
   *  present) or when there are no chunks. The staging read-back after a
   *  reprocess checks this equals the current EXTRACTION_VERSION. */
  extractionVersion: number | null;
};

export const LEGACY_THREAD_ID = "legacy";
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

export function normalizeNotebookThreadId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return THREAD_ID_RE.test(trimmed) ? trimmed : null;
}

function storedThreadId(threadId: string | null | undefined): string | null {
  return threadId && threadId !== LEGACY_THREAD_ID ? threadId : null;
}

function publicThreadId(stored: unknown): string {
  return stored == null ? LEGACY_THREAD_ID : String(stored);
}

function threadTitleFromQuestion(question: string): string {
  const words = question.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  const title = words.slice(0, 8).join(" ");
  return title || "New chat";
}

// Aliased for SELECTs that join the source-count subquery (needs `n.`).
const NOTEBOOK_COLS = `
  n.id::text AS id, n.display_name, n.manufacturer, n.model, n.catalog_number,
  n.serial_number, n.equipment_type, n.asset_tag, n.location_label,
  n.identity_status, n.identity_confidence, n.identity_source_type,
  n.node_id::text AS node_id, n.last_opened_at, n.created_at,
  n.equipment_entity_id, n.asset_selected_via, n.asset_confirmed_by, n.asset_confirmed_at`;
// Un-aliased for RETURNING / single-table SELECTs — a RETURNING clause has no
// table alias, so the `n.` form errors ("missing FROM-clause entry for n").
const NOTEBOOK_COLS_BARE = NOTEBOOK_COLS.replace(/\bn\./g, "");

// Slice 0 — resolve the technician-facing machine identity from the CURRENTLY
// BOUND asset, not the notebook's frozen display_name/asset_tag. The CV-101 bug:
// notebook display_name "Sensor v0 overnight 2026-08-28" masks its bound asset
// (kg_entities.name "Discharge Conveyor", properties->>'asset_tag' "CV-101").
//
// The key equipment_notebooks.equipment_entity_id stores coalesce(entity_id,
// id::text) of the asset's kg_entities row (createAndBindNotebookTx), so match
// EITHER — a bridged/seeded asset carries entity_id (the CV-101 case); a
// picker-created asset may key on id. LATERAL + LIMIT 1 keeps this strictly
// single-row so a notebook is never duplicated in the list; the verified
// equipment/asset identity node wins, preferring the entity_id-bearing row.
// Runs under withTenantContext (RLS + the explicit ae.tenant_id = n.tenant_id,
// both UUID); the notebook's OWN backing node (entity_id NULL, id = node_id)
// can never match equipment_entity_id, so it is not a candidate here.
// Only in the read paths (list/get) — NOT in NOTEBOOK_COLS, which
// NOTEBOOK_COLS_BARE reuses for RETURNING clauses that have no FROM to join.
const BOUND_ASSET_COLS = `ba.bound_asset_name, ba.bound_asset_tag`;
const SOURCE_COUNT = `(SELECT count(*)::int FROM equipment_notebook_sources s
  WHERE s.tenant_id = n.tenant_id AND s.notebook_id = n.id AND s.match_state <> 'rejected') AS source_count`;
const BOUND_ASSET_JOIN = `
  LEFT JOIN LATERAL (
    SELECT ae.name AS bound_asset_name,
           ae.properties->>'asset_tag' AS bound_asset_tag,
           ae.id AS bound_asset_node_id, ae.entity_id AS bound_asset_entity_id,
           ae.uns_path AS bound_asset_path
      FROM kg_entities ae
     WHERE ae.tenant_id = n.tenant_id
       AND ae.entity_type IN ('equipment', 'asset')
       AND ae.approval_state = 'verified'
       AND coalesce(ae.entity_id, ae.id::text) = n.equipment_entity_id
     ORDER BY (ae.entity_id IS NOT NULL) DESC
     LIMIT 1
  ) ba ON true`;

function rowToNotebook(r: Record<string, unknown>, sourceCount = 0): EquipmentNotebook {
  return {
    id: String(r.id),
    displayName: String(r.display_name),
    manufacturer: (r.manufacturer as string) ?? null,
    model: (r.model as string) ?? null,
    catalogNumber: (r.catalog_number as string) ?? null,
    serialNumber: (r.serial_number as string) ?? null,
    equipmentType: (r.equipment_type as string) ?? null,
    assetTag: (r.asset_tag as string) ?? null,
    locationLabel: (r.location_label as string) ?? null,
    identityStatus: (r.identity_status as IdentityStatus) ?? "unknown",
    identityConfidence: r.identity_confidence == null ? null : Number(r.identity_confidence),
    identitySourceType: (r.identity_source_type as string) ?? null,
    nodeId: String(r.node_id),
    sourceCount,
    lastOpenedAt: r.last_opened_at ? String(r.last_opened_at) : null,
    createdAt: String(r.created_at),
    // Without this the read path cannot see what the write path stored — the
    // binding would be invisible everywhere except the database.
    asset: r.equipment_entity_id
      ? {
          entityId: String(r.equipment_entity_id),
          // Live from the bound asset (Slice 0). Present only on the read paths
          // (BOUND_ASSET_JOIN); undefined on write-path RETURNING → null.
          name: (r.bound_asset_name as string) ?? null,
          assetTag: (r.bound_asset_tag as string) ?? null,
          selectedVia: (r.asset_selected_via as AssetSelectionMethod) ?? null,
          confirmedBy: (r.asset_confirmed_by as string) ?? null,
          confirmedAt: r.asset_confirmed_at ? String(r.asset_confirmed_at) : null,
        }
      : null,
  };
}

/** Pure projection for read-only navigation; unlike getNotebook, this never changes recency. */
export const notebookReadProjection = {
  columns: `${NOTEBOOK_COLS}, ${BOUND_ASSET_COLS}, ${SOURCE_COUNT}`,
  boundAssetJoin: BOUND_ASSET_JOIN,
  decode: (row: Record<string, unknown>) => rowToNotebook(row, Number(row.source_count ?? 0)),
};

export async function readNotebookHeader(client: PoolClient, tenantId: string, notebookId: string): Promise<EquipmentNotebook | null> {
  const { rows } = await client.query(`SELECT to_jsonb(h) AS header FROM equipment_notebooks n
    ${notebookReadProjection.boundAssetJoin}
    CROSS JOIN LATERAL (SELECT ${notebookReadProjection.columns}) h
    WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid`, [tenantId, notebookId]);
  return rows[0] ? notebookReadProjection.decode(rows[0].header) : null;
}

export type CreateNotebookInput = {
  displayName: string;
  manufacturer?: string | null;
  model?: string | null;
  catalogNumber?: string | null;
  serialNumber?: string | null;
  equipmentType?: string | null;
  assetTag?: string | null;
  locationLabel?: string | null;
  identityStatus?: IdentityStatus;
  identityConfidence?: number | null;
  identitySourceType?: "manual" | "nameplate_image" | "user" | "existing_asset" | null;
  identityObservation?: unknown;
  createdBy?: string | null;
};

export async function createNotebook(
  tenantId: string,
  input: CreateNotebookInput,
): Promise<EquipmentNotebook> {
  const name = (input.displayName ?? "").trim();
  if (!name) throw new Error("display_name_required");
  if (name.length > 200) throw new Error("display_name_too_long");

  return withTenantContext(tenantId, async (c) => {
    // Backing node — approval_state MUST be pinned 'verified' or chat 404s
    // (audit trap #6; the migration-set default is contradictory).
    //
    // Savepoint-fenced for the same reason as createAndBindNotebookTx: this
    // name shares the kg_entities natural key with every asset identity node
    // and every other notebook's backing node, so a technician naming a
    // notebook after a machine they own would otherwise 500. The suffix is
    // internal — display_name is what gets read.
    const node = await insertWithUniqueFallback<{ id: string }>(
      c,
      `INSERT INTO kg_entities (entity_type, name, uns_path, tenant_id, approval_state)
       VALUES ('equipment', $1, NULL, $2::uuid, 'verified')
       RETURNING id::text AS id`,
      [name, tenantId],
      [`${name} · notebook ${randomSuffix()}`, tenantId],
    );
    const nodeId = String(node.rows[0].id);
    const res = await c.query(
      `INSERT INTO equipment_notebooks
         (tenant_id, display_name, manufacturer, model, catalog_number, serial_number,
          equipment_type, asset_tag, location_label, identity_status, identity_confidence,
          identity_source_type, identity_observation, node_id, created_by)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::uuid, $15)
       RETURNING ${NOTEBOOK_COLS_BARE}`,
      [
        tenantId,
        name,
        input.manufacturer ?? null,
        input.model ?? null,
        input.catalogNumber ?? null,
        input.serialNumber ?? null,
        input.equipmentType ?? null,
        input.assetTag ?? null,
        input.locationLabel ?? null,
        input.identityStatus ?? "unknown",
        input.identityConfidence ?? null,
        input.identitySourceType ?? null,
        input.identityObservation ? JSON.stringify(input.identityObservation) : null,
        nodeId,
        input.createdBy ?? null,
      ],
    );
    return rowToNotebook(res.rows[0]);
  });
}

async function readNotebooks(
  c: PoolClient,
  tenantId: string,
  opts: { equipmentEntityId?: string | null },
): Promise<EquipmentNotebook[]> {
  // The bound asset lets a nameplate/sticker lookup land on its notebook.
  const assetFilter = opts.equipmentEntityId ? ` AND n.equipment_entity_id = $2` : "";
  const args: unknown[] = opts.equipmentEntityId ? [tenantId, opts.equipmentEntityId] : [tenantId];
  const res = await c.query(
    `SELECT ${notebookReadProjection.columns}
       FROM equipment_notebooks n${BOUND_ASSET_JOIN}
      WHERE n.tenant_id = $1::uuid${assetFilter}
      ORDER BY n.last_opened_at DESC NULLS LAST, n.created_at DESC
      LIMIT 100`,
    args,
  );
  return res.rows.map((r: Record<string, unknown>) =>
    rowToNotebook(r, Number(r.source_count ?? 0)),
  );
}

export async function listNotebooks(
  tenantId: string,
  opts: { equipmentEntityId?: string | null } = {},
): Promise<EquipmentNotebook[]> {
  return withTenantContext(tenantId, (c) => readNotebooks(c, tenantId, opts));
}

export async function listNotebooksWithThreads(
  tenantId: string,
  viewerUserId: string | null | undefined,
): Promise<(EquipmentNotebook & { threads: NotebookThreadSummary[] })[]> {
  // The list and all visible conversation groups use one leased connection.
  return withTenantContext(tenantId, async (c) => {
    const notebooks = await readNotebooks(c, tenantId, {});
    const threads = await readNotebookThreads(c, tenantId, notebooks.map(({ id }) => id), 20, viewerUserId);
    return notebooks.map((notebook) => ({ ...notebook, threads: threads.get(notebook.id) ?? [] }));
  }, { readOnly: true });
}

export async function getNotebook(
  tenantId: string,
  notebookId: string,
): Promise<EquipmentNotebook | null> {
  return withTenantContext(tenantId, async (c) => {
    // #4130: one round trip, not two. A data-modifying CTE always executes, and
    // the outer SELECT reads the statement's starting snapshot — so the row is
    // returned as it was BEFORE the touch, exactly as the old SELECT-then-UPDATE
    // did, and a missing/foreign id still touches nothing and returns null.
    const res = await c.query(
      `WITH touched AS (
         UPDATE equipment_notebooks SET last_opened_at = now(), updated_at = now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid
       )
       SELECT ${NOTEBOOK_COLS}, ${BOUND_ASSET_COLS}
         FROM equipment_notebooks n${BOUND_ASSET_JOIN}
        WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid`,
      [tenantId, notebookId],
    );
    if (res.rows.length === 0) return null;
    return rowToNotebook(res.rows[0]);
  });
}

export async function updateNotebook(
  tenantId: string,
  notebookId: string,
  patch: Partial<CreateNotebookInput>,
): Promise<boolean> {
  const fields: Record<string, unknown> = {};
  const map: Record<string, string> = {
    displayName: "display_name",
    manufacturer: "manufacturer",
    model: "model",
    catalogNumber: "catalog_number",
    serialNumber: "serial_number",
    equipmentType: "equipment_type",
    assetTag: "asset_tag",
    locationLabel: "location_label",
    identityStatus: "identity_status",
    identityConfidence: "identity_confidence",
    identitySourceType: "identity_source_type",
  };
  for (const [k, col] of Object.entries(map)) {
    if (k in patch) fields[col] = (patch as Record<string, unknown>)[k];
  }
  if (Object.keys(fields).length === 0) return false;
  const cols = Object.keys(fields);
  const sets = cols.map((col, i) => `${col} = $${i + 3}`);
  // A CHANGED machine identity is a new identity. `model` and `identity_status`
  // are independent columns here, so until 2026-10-18 a PATCH could rewrite the
  // model while the row stayed `user_confirmed` — and retrieval (#4484) scopes a
  // notebook's manuals to its model only because a person confirmed it. If the
  // caller writes manufacturer or model without saying what the new status is,
  // the status drops to `candidate` — but ONLY when the stored value actually
  // differs (Codex #4484 F3: re-saving the same "GS10" used to revoke the
  // confirmation, and migration 104's trigger then disabled the auto-acquired
  // manuals). The comparison is done in the UPDATE itself, against the row's
  // old values, so it is atomic with the write. The identity-confirm route sets
  // the status explicitly and is untouched.
  if (("model" in patch || "manufacturer" in patch) && !("identityStatus" in patch)) {
    const changed: string[] = [];
    for (const col of ["manufacturer", "model"] as const) {
      const i = cols.indexOf(col);
      if (i >= 0) changed.push(`${col} IS DISTINCT FROM $${i + 3}`);
    }
    sets.push(`identity_status = CASE WHEN ${changed.join(" OR ")} THEN 'candidate' ELSE identity_status END`);
  }
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `UPDATE equipment_notebooks
          SET ${sets.join(", ")}, updated_at = now()
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, notebookId, ...Object.values(fields)],
    );
    const ok = (res.rowCount ?? 0) > 0;
    // #6085: an identity status or source written by hand drops the ticked numbers; only the
    // identity card adds one (confirmed-numbers.ts).
    if (ok && ("identityStatus" in patch || "identitySourceType" in patch)) {
      await clearConfirmedNumbers(c, tenantId, notebookId);
    }
    return ok;
  });
}

/** Attach an existing tenant document (hub_uploads row) as a notebook source.
 *  Validates the doc belongs to THIS tenant before attaching (IDOR guard). */
/**
 * Bind a notebook to a canonical asset (migration 081).
 *
 * The predicate is the whole security and correctness story, so it is spelled
 * out rather than assembled:
 *
 *   entity_type = 'equipment'  — LOAD-BEARING. Every user-created namespace node
 *     is minted `verified` with a uns_path regardless of kind
 *     (api/namespace/node/route.ts:102-110), so without this a notebook could
 *     legally bind to an AREA. A later live-evidence probe scoped by `uns_path <@`
 *     would then scale to the whole area and render a sibling machine's
 *     "Motor_Speed: 1740 rpm" as this conveyor's current state on a stopped belt.
 *     That failure is silent and plausible, which is the worst combination.
 *
 *   approval_state = 'verified' — an unapproved graph row is a proposal, and a
 *     proposal must not become an asset identity by being bound to.
 *
 *   uns_path IS NOT NULL — a notebook's own backing node has no uns_path, so this
 *     also refuses the degenerate self-binding.
 *
 *   (id::text = $2 OR entity_id = $2) — accepts either the kg row id or the
 *     cmms UUID mirrored into entity_id, matching how every other resolver in
 *     the Hub accepts an asset reference.
 *
 * Distinct error codes because they mean different things to a technician:
 * `asset_not_equipment` is "you picked a line, not a machine";
 * `asset_not_found` is "that is not yours, or does not exist".
 */
export type BindAssetResult =
  | { ok: true; notebook: EquipmentNotebook }
  | { ok: false; error: "asset_not_found" | "asset_not_equipment" | "asset_not_verified" | "notebook_not_found" | "asset_already_bound"; boundNotebookId?: string };

/**
 * Open — or create — THE notebook for an asset, in ONE transaction.
 *
 * WHY THIS IS NOT create-then-bind.
 * `withTenantContext` opens a pooled connection and wraps its callback in
 * BEGIN…COMMIT, and `createNotebook` is exactly one such call. Composing
 * create-then-bind therefore COMMITS the notebook and its backing kg_entities
 * row before the bind runs. If the bind then fails — a 422 case, or the
 * partial-unique index rejecting a concurrent double-tap at the machine — the
 * result is an orphan notebook plus an orphan kg_entities row whose `name` now
 * occupies the (tenant, type, name) natural key. The retry then 500s on the
 * duplicate display name, so the second tap is WORSE than the first. A
 * technician tapping twice because the first tap seemed slow is not an edge
 * case; it is what happens at a machine.
 *
 * So the asset resolve, both INSERTs and the binding UPDATE all run inside one
 * callback. A unique violation (23505) is caught INSIDE it and returned as a
 * conflict — the transaction rolls back and leaves nothing behind.
 *
 * `node_id` deliberately stays the notebook's OWN private node with a NULL
 * uns_path; it is not repointed at the asset's bridge node. `node_id` scopes
 * DOCUMENTS, `equipment_entity_id` names the MACHINE. Repointing would push
 * this notebook's chunks into the asset chat's retrieval scope and collide on
 * the natural key.
 */
export type OpenNotebookResult =
  | { ok: true; created: boolean; notebook: EquipmentNotebook }
  | { ok: false; error: "asset_not_found" | "asset_not_equipment" | "asset_not_verified" };

export async function createAndBindNotebookTx(
  tenantId: string,
  assetRef: string,
  opts: { selectedVia: AssetSelectionMethod; createdBy?: string | null; displayName?: string | null },
): Promise<OpenNotebookResult> {
  return withTenantContext(tenantId, async (c) => {
    const asset = await c.query(
      `SELECT coalesce(entity_id, id::text) AS bind_key,
              name, entity_type, approval_state, uns_path::text AS uns_path
         FROM kg_entities
        WHERE tenant_id = $1::uuid AND (id::text = $2 OR entity_id = $2)
        LIMIT 1`,
      [tenantId, assetRef],
    );
    const a = asset.rows[0];
    if (!a) return { ok: false as const, error: "asset_not_found" as const };
    if (!MACHINE_ENTITY_TYPES.has(String(a.entity_type))) {
      return { ok: false as const, error: "asset_not_equipment" as const };
    }
    if (a.approval_state !== "verified" || !a.uns_path) {
      return { ok: false as const, error: "asset_not_verified" as const };
    }

    // Already bound? Return it. This is the common path once the sticker has
    // been scanned even once, so it comes before any write.
    const existing = await c.query(
      `SELECT ${NOTEBOOK_COLS_BARE}
         FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND equipment_entity_id = $2
        LIMIT 1`,
      [tenantId, String(a.bind_key)],
    );
    if (existing.rows[0]) {
      return { ok: true as const, created: false, notebook: rowToNotebook(existing.rows[0]) };
    }

    const name = (opts.displayName ?? String(a.name ?? "").trim() ?? "").trim() || "Equipment notebook";

    // The backing node competes for the kg_entities natural key
    // (tenant_id, entity_type, name) with the ASSET'S OWN identity node, which
    // is also entity_type='equipment' and carries the same human name — see
    // lib/knowledge-graph/asset-bridge.ts. Before assets had identity nodes the
    // name was always free; now a first, uncontended tap collided and this
    // block's blanket 23505 handler reported it as NOTEBOOK_RACE, so the
    // technician got "Another request just opened this notebook. Try again."
    // forever — retrying cannot help, the name is still taken.
    //
    // So the backing node gets its own savepoint-fenced fallback, and only the
    // equipment_notebooks insert below still means a genuine double-tap. The
    // fallback name is internal: node_id scopes DOCUMENTS, while the notebook's
    // display_name (unchanged) is what a technician actually reads.
    const node = await insertWithUniqueFallback<{ id: string }>(
      c,
      `INSERT INTO kg_entities (entity_type, name, uns_path, tenant_id, approval_state)
       VALUES ('equipment', $1, NULL, $2::uuid, 'verified')
       RETURNING id::text AS id`,
      [name, tenantId],
      [`${name} · notebook ${String(a.bind_key).slice(0, 8)}`, tenantId],
    );

    try {
      const created = await c.query(
        `INSERT INTO equipment_notebooks
           (tenant_id, display_name, node_id, created_by,
            equipment_entity_id, asset_selected_via, asset_confirmed_by, asset_confirmed_at)
         VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, NULL, NULL)
         RETURNING ${NOTEBOOK_COLS_BARE}`,
        [tenantId, name, String(node.rows[0].id), opts.createdBy ?? null, String(a.bind_key), opts.selectedVia],
      );
      return { ok: true as const, created: true, notebook: rowToNotebook(created.rows[0]) };
    } catch (err) {
      // 23505 = unique_violation. Two taps raced; the loser rolls back entirely.
      // Re-reading here would be inside an aborted transaction, so the caller
      // re-issues the request and takes the already-bound path above.
      if ((err as { code?: string }).code === "23505") {
        throw Object.assign(new Error("notebook_race"), { code: "NOTEBOOK_RACE" });
      }
      throw err;
    }
  });
}

export async function bindNotebookAsset(
  tenantId: string,
  notebookId: string,
  assetRef: string,
  opts: { selectedVia: AssetSelectionMethod; confirmedBy?: string | null },
): Promise<BindAssetResult> {
  return withTenantContext(tenantId, async (c) => {
    const asset = await c.query(
      // BIND KEY, not entity_id. A bridged row (the CV-101 seed) carries
      // entity_id = the cmms UUID as text; a node created through the namespace
      // API carries entity_id NULL and is identified by its own PK. Storing
      // `entity_id` blindly wrote the JavaScript string "null" into the column
      // for the second case — a value that looks bound and resolves to nothing.
      `SELECT coalesce(entity_id, id::text) AS bind_key,
              entity_type, approval_state, uns_path::text AS uns_path
         FROM kg_entities
        WHERE tenant_id = $1::uuid
          AND (id::text = $2 OR entity_id = $2)
        LIMIT 1`,
      [tenantId, assetRef],
    );
    const row = asset.rows[0];
    if (!row) return { ok: false as const, error: "asset_not_found" as const };
    if (!MACHINE_ENTITY_TYPES.has(String(row.entity_type))) {
      return { ok: false as const, error: "asset_not_equipment" as const };
    }
    if (row.approval_state !== "verified" || !row.uns_path) {
      return { ok: false as const, error: "asset_not_verified" as const };
    }

    // One notebook per asset (081's partial-unique index). Checked here so the
    // caller gets the existing id rather than a bare constraint violation.
    const taken = await c.query(
      `SELECT id::text AS id FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND equipment_entity_id = $2 AND id <> $3::uuid
        LIMIT 1`,
      [tenantId, row.bind_key, notebookId],
    );
    if (taken.rows[0]) {
      return {
        ok: false as const,
        error: "asset_already_bound" as const,
        boundNotebookId: String(taken.rows[0].id),
      };
    }

    // Confirmation is server-derived. A caller may say HOW the asset was
    // selected; it may never assert that a human confirmed it.
    const confirmedBy = opts.selectedVia === "qr" || opts.selectedVia === "nfc" ? null : opts.confirmedBy ?? null;

    const updated = await c.query(
      `UPDATE equipment_notebooks
          SET equipment_entity_id = $3,
              asset_selected_via  = $4,
              asset_confirmed_by  = $5,
              asset_confirmed_at  = CASE WHEN $5::text IS NULL THEN NULL ELSE now() END,
              updated_at = now()
        WHERE tenant_id = $1::uuid AND id = $2::uuid
        RETURNING ${NOTEBOOK_COLS_BARE}`,
      [tenantId, notebookId, row.bind_key, opts.selectedVia, confirmedBy],
    );
    if (!updated.rows[0]) return { ok: false as const, error: "notebook_not_found" as const };
    return { ok: true as const, notebook: rowToNotebook(updated.rows[0]) };
  });
}

/** Clear the binding. All four columns move together — a half-cleared binding
 *  would leave a confirmation timestamp attached to no asset. */
export async function unbindNotebookAsset(
  tenantId: string,
  notebookId: string,
): Promise<{ ok: boolean }> {
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `UPDATE equipment_notebooks
          SET equipment_entity_id = NULL,
              asset_selected_via  = NULL,
              asset_confirmed_by  = NULL,
              asset_confirmed_at  = NULL,
              updated_at = now()
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, notebookId],
    );
    return { ok: (res.rowCount ?? 0) > 0 };
  });
}

export async function attachSource(
  tenantId: string,
  notebookId: string,
  docId: string,
  opts: {
    matchState?: MatchState;
    sourceRole?: string | null;
    addedBy?: string | null;
    /** Canonical workspace file this doc was DERIVED from (084) — e.g. the
     *  nameplate photograph behind the materialized nameplate text. */
    originFileId?: string | null;
    /** Audit metadata (085) — e.g. { confirm_client_key } from the confirm
     *  route's idempotency contract. Set-if-provided in the upsert. */
    matchEvidence?: unknown;
    /** Keep is idempotent by origin, even when concurrent readings differ. */
    reuseVisibleOrigin?: boolean;
    /** Replace an origin only while this exact technician review remains current. */
    reviewedPhoto?: { observationId: string; threadId: string };
    candidatePhoto?: { observationId: string; threadId: string };
  } = {},
): Promise<{ ok: boolean; error?: string; docId?: string; alreadyAttached?: boolean }> {
  // hub_uploads: raw pool + explicit tenant predicate (TEXT column vs UUID session).
  const doc = await pool.query(
    `SELECT id FROM hub_uploads WHERE tenant_id = $1 AND id = $2::uuid LIMIT 1`,
    [tenantId, docId],
  );
  if (doc.rows.length === 0) return { ok: false, error: "doc_not_found" };

  return withTenantContext(tenantId, async (c) => {
    const nb = await c.query(
      `SELECT id FROM equipment_notebooks WHERE tenant_id = $1::uuid AND id = $2::uuid${opts.originFileId ? " FOR UPDATE" : ""}`,
      [tenantId, notebookId],
    );
    if (nb.rows.length === 0) return { ok: false, error: "notebook_not_found" };
    // All origin attachments use this parent lock, including nameplates. The
    // Keep check and insert share one transaction, so two Keep requests cannot
    // create separate visible readings and then supersede each other.
    if (opts.reuseVisibleOrigin && opts.originFileId) {
      const existing = await c.query(
        `SELECT doc_id::text AS doc_id FROM equipment_notebook_sources
          WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
            AND origin_file_id = $3::uuid AND superseded_at IS NULL
          ORDER BY created_at DESC, doc_id DESC LIMIT 1`,
        [tenantId, notebookId, opts.originFileId],
      );
      if (existing.rows.length) return { ok: true, docId: String(existing.rows[0].doc_id), alreadyAttached: true };
    }
    const photoReading = opts.reviewedPhoto ?? opts.candidatePhoto;
    if (photoReading) {
      if (!opts.originFileId || !opts.addedBy || (opts.reviewedPhoto && opts.reuseVisibleOrigin))
        return { ok: false, error: "photo_review_conflict" };
      // Lock the observation through publication. A subsequent correction must
      // wait, and a correction already committed makes this attachment stale.
      const current = await c.query(
        `SELECT o.observation_id FROM observation o
          WHERE o.observation_id = $1::uuid AND o.tenant_id = $2
            AND (($7::boolean AND o.extractor = 'technician' AND o.review_state = 'corrected'
              AND o.metadata->>'field' = 'photo_reading')
              OR (NOT $7::boolean AND o.extractor = 'inspection_vision' AND o.review_state = 'unreviewed'))
            AND o.evidence_state NOT IN ('REJECTED', 'SUPERSEDED') AND o.superseded_by IS NULL
            AND o.metadata->>'publication_superseded_by' IS NULL
            -- A new model reading cannot publish over a committed review whose
            -- materialization is still pending, even in a different conversation.
            AND ($7::boolean OR NOT EXISTS (
              SELECT 1 FROM observation r
                JOIN visual_session rs ON rs.session_id=r.session_id AND rs.tenant_id=$2
                JOIN evidence_item re ON re.evidence_id=r.evidence_id AND re.tenant_id=$2
               WHERE r.tenant_id=$2 AND rs.metadata->>'notebook_id'=$4
                 AND re.capture_meta->>'file_id'=$6 AND r.extractor='technician'
                 AND r.review_state='corrected' AND r.metadata->>'field'='photo_reading'
                 AND r.metadata->>'publication_superseded_by' IS NULL
                 AND r.superseded_by IS NULL AND r.evidence_state NOT IN ('REJECTED','SUPERSEDED')))
            AND EXISTS (SELECT 1 FROM visual_session vs WHERE vs.session_id = o.session_id
              AND vs.tenant_id = $2 AND vs.created_by = $3
              AND vs.metadata->>'notebook_id' = $4 AND vs.metadata->>'thread_id' = $5)
            AND EXISTS (SELECT 1 FROM evidence_item e WHERE e.evidence_id = o.evidence_id
              AND e.tenant_id = $2 AND e.capture_meta->>'file_id' = $6)
            AND EXISTS (SELECT 1 FROM workspace_file_links l WHERE l.tenant_id = $2::uuid
              AND l.file_id = $6::uuid AND l.target_id = $4::uuid
              AND l.target_type = 'equipment_notebook' AND l.role = 'photo')
          FOR UPDATE OF o`,
        [photoReading.observationId, tenantId, opts.addedBy, notebookId, photoReading.threadId, opts.originFileId, !!opts.reviewedPhoto],
      );
      if (!current.rows.length) return { ok: false, error: "photo_review_conflict" };
    }
    await upsertNotebookSourceTx(c, {
      tenantId,
      notebookId,
      docId,
      matchState: opts.matchState ?? "user_confirmed",
      sourceRole: opts.sourceRole ?? null,
      addedBy: opts.addedBy ?? null,
      originFileId: opts.originFileId ?? null,
      matchEvidence: opts.matchEvidence,
    });
    if ((opts.reuseVisibleOrigin || opts.reviewedPhoto) && opts.originFileId) {
      await c.query(`UPDATE equipment_notebook_sources SET superseded_at = NULL
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
      [tenantId, notebookId, docId]);
    }
    if (opts.reviewedPhoto) {
      await c.query(`UPDATE equipment_notebook_sources SET superseded_at = now()
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND origin_file_id = $3::uuid
          AND doc_id <> $4::uuid AND superseded_at IS NULL`, [tenantId, notebookId, opts.originFileId, docId]);
    }
    return opts.reuseVisibleOrigin || opts.reviewedPhoto ? { ok: true, docId, alreadyAttached: false } : { ok: true };
  });
}

/**
 * Resolve ONE source for the viewer, INCLUDING superseded rows (085): a
 * historical citation whose derived doc was superseded must still open, and
 * must still reach its canonical origin photograph. Returns null only when the
 * doc was never a source of this notebook.
 */
export async function getSourceResolution(
  tenantId: string,
  notebookId: string,
  docId: string,
): Promise<{
  docId: string;
  filename: string | null;
  fileId: string | null;
  originFileId: string | null;
  superseded: boolean;
} | null> {
  const memb = await withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `SELECT doc_id::text AS doc_id, origin_file_id::text AS origin_file_id,
              superseded_at
         FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
      [tenantId, notebookId, docId],
    );
    return res.rows[0] as Record<string, unknown> | undefined;
  });
  if (!memb) return null;
  const doc = await pool.query(
    `SELECT u.filename, d.id::text AS file_id
       FROM hub_uploads u
       LEFT JOIN namespace_direct_uploads d ON d.upload_id = u.id
      WHERE u.tenant_id = $1 AND u.id = $2::uuid`,
    [tenantId, docId],
  );
  return {
    docId,
    filename: doc.rows[0] ? ((doc.rows[0].filename as string) ?? null) : null,
    fileId: doc.rows[0] ? ((doc.rows[0].file_id as string) ?? null) : null,
    originFileId: (memb.origin_file_id as string) ?? null,
    superseded: memb.superseded_at != null,
  };
}

/**
 * Record the technician's confirmation on the materialized nameplate doc's own
 * chunks (#3437 nameplate lane). `verified = true` is the retrieval-approval
 * gate under MIRA_ENFORCE_APPROVED_RETRIEVAL; for THIS doc it is an honest
 * record of a human decision — the technician reviewed the extracted identity
 * in the confirm form and pressed confirm. Scope is strictly (tenant, doc):
 * crawled manuals, PDFs, and OCR photos keep their unverified state and the
 * general gate stays intact. Returns the number of chunks marked.
 */
export async function markNameplateDocVerified(
  tenantId: string,
  docId: string,
): Promise<number> {
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `UPDATE knowledge_entries
          SET verified = true
        WHERE tenant_id = $1 AND doc_id = $2::uuid AND verified = false`,
      [tenantId, docId],
    );
    return res.rowCount ?? 0;
  });
}

/**
 * Canonical-evidence supersede (085 / Commodity PRD Phase 2, Invariants 1+4).
 * A new derived reading of the SAME origin photo replaces older readings:
 * every other photo-derived row in this notebook with the same origin_file_id
 * is marked superseded (hidden from lists/scope, retained for citation origin
 * resolution + audit — never deleted). Returns the superseded doc ids.
 */
export async function supersedePriorOriginSources(
  tenantId: string,
  notebookId: string,
  originFileId: string,
  keepDocId: string,
): Promise<string[]> {
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `UPDATE equipment_notebook_sources
          SET superseded_at = now()
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND origin_file_id = $3::uuid
          AND doc_id <> $4::uuid
          AND superseded_at IS NULL
        RETURNING doc_id::text AS doc_id`,
      [tenantId, notebookId, originFileId, keepDocId],
    );
    return res.rows.map((r: Record<string, unknown>) => String(r.doc_id));
  });
}

/**
 * The currently-visible photo-derived source for an origin photo, if any —
 * the logical-evidence identity anchor the confirm route keys idempotency on.
 * match_evidence rides along so the route can compare the stored
 * confirm_client_key without a second query.
 */
export async function findVisibleOriginSource(
  tenantId: string,
  notebookId: string,
  originFileId: string,
): Promise<{ docId: string; matchEvidence: unknown } | null> {
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `SELECT doc_id::text AS doc_id, match_evidence
         FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND origin_file_id = $3::uuid
          AND superseded_at IS NULL
        ORDER BY created_at DESC, doc_id DESC
        LIMIT 1`,
      [tenantId, notebookId, originFileId],
    );
    if (res.rows.length === 0) return null;
    return {
      docId: String(res.rows[0].doc_id),
      matchEvidence: res.rows[0].match_evidence ?? null,
    };
  });
}

/**
 * Canonical-origin map for a set of cited docs (Invariant 3: citation ->
 * original is server-resolvable). Deliberately INCLUDES superseded rows: a
 * historical citation keeps resolving its photograph after the visible row
 * moved to a newer derived doc.
 */
export async function originFileIdsByDoc(
  tenantId: string,
  notebookId: string,
  docIds: string[],
): Promise<Map<string, string>> {
  if (docIds.length === 0) return new Map();
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `SELECT doc_id::text AS doc_id, origin_file_id::text AS origin_file_id
         FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND doc_id = ANY($3::uuid[])
          AND origin_file_id IS NOT NULL`,
      [tenantId, notebookId, docIds],
    );
    return new Map(
      res.rows.map((r: Record<string, unknown>) => [String(r.doc_id), String(r.origin_file_id)]),
    );
  });
}

/**
 * Patch persisted evidence citations with the canonical origin at read time
 * (pure; unit-tested). Pre-085 turns carry no originFileId in their JSONB —
 * the origin map (which includes superseded rows) supplies it. An origin
 * already present is never overwritten.
 */
export function enrichCitationsWithOrigin(
  evidence: unknown[],
  originByDoc: Map<string, string>,
): unknown[] {
  return evidence.map((e) => {
    if (typeof e !== "object" || e === null) return e;
    const c = e as Record<string, unknown>;
    if (typeof c.docId !== "string" || !c.docId) return e;
    if (typeof c.originFileId === "string" && c.originFileId) return e;
    const origin = originByDoc.get(c.docId);
    return origin ? { ...c, originFileId: origin } : e;
  });
}

/**
 * Source-membership upsert on an existing tenant-scoped client — the seam that
 * lets workspace-files.ts write the file link AND the source row in ONE
 * transaction. Callers own notebook/doc validation; this only writes.
 */
export async function upsertNotebookSourceTx(
  c: PoolClient,
  opts: {
    tenantId: string;
    notebookId: string;
    docId: string;
    matchState: MatchState;
    sourceRole?: string | null;
    addedBy?: string | null;
    matchEvidence?: unknown;
    /** 084: the canonical file this doc derives from. Set-if-provided,
     *  never cleared by a later upsert that omits it. */
    originFileId?: string | null;
  },
): Promise<void> {
  const evidence =
    opts.matchEvidence === undefined || opts.matchEvidence === null
      ? null
      : JSON.stringify(opts.matchEvidence);
  // Conflict transitions never DOWNGRADE trust (a candidate re-suggestion must
  // not demote a user-confirmed row) and enabled_by_default is recomputed from
  // the RESULTING state in the same statement — the candidate->user_confirmed
  // upsert used to leave enabled_by_default=false behind, silently keeping a
  // confirmed source out of chat (Codex P1, 2026-08-16). An explicit re-attach
  // by a USER over a rejected row un-rejects it (the re-attach IS the user
  // decision) — but an incoming 'candidate' is a SYSTEM re-suggestion, never a
  // user decision: it must not resurrect a human-rejected row, and it must not
  // flip enabled_by_default on a row a human already ruled on (re-enabling a
  // source the user explicitly disabled would be the system overriding the
  // human — the same trust inversion as client-minted "verified").
  await c.query(
    `INSERT INTO equipment_notebook_sources
       (notebook_id, doc_id, tenant_id, enabled_by_default, match_state,
        source_role, added_by, match_evidence, origin_file_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb, $9::uuid)
     ON CONFLICT (notebook_id, doc_id)
     DO UPDATE SET
       match_state = CASE
         WHEN equipment_notebook_sources.match_state = 'verified' THEN 'verified'
         WHEN EXCLUDED.match_state = 'verified' THEN 'verified'
         WHEN equipment_notebook_sources.match_state IN ('user_confirmed', 'rejected')
              AND EXCLUDED.match_state = 'candidate'
           THEN equipment_notebook_sources.match_state
         ELSE EXCLUDED.match_state
       END,
       enabled_by_default = CASE
         -- P2 scope contract: a replay at the SAME trust level is not a new
         -- decision — an idempotent re-confirm (retry semantics on the
         -- nameplate confirm route) must never re-enable a source the user
         -- explicitly excluded from chat.
         WHEN equipment_notebook_sources.match_state = EXCLUDED.match_state
           THEN equipment_notebook_sources.enabled_by_default
         WHEN EXCLUDED.match_state = 'verified' THEN true
         WHEN equipment_notebook_sources.match_state IN ('verified', 'user_confirmed', 'rejected')
              AND EXCLUDED.match_state = 'candidate'
           THEN equipment_notebook_sources.enabled_by_default
         ELSE EXCLUDED.match_state IN ('user_confirmed', 'verified')
       END,
       source_role    = EXCLUDED.source_role,
       -- A system 'candidate' re-suggestion never replaces the evidence of a
       -- row that is already trusted or human-ruled: the same rule as the trust
       -- columns above. Without it a stale background search that re-finds a
       -- shared manual would overwrite a newer verified source's provenance
       -- (and its autoAcquisitionKey, which migration 101 needs) — Codex #4118 r4 F5.
       match_evidence = CASE
         WHEN equipment_notebook_sources.match_state IN ('verified', 'user_confirmed', 'rejected')
              AND EXCLUDED.match_state = 'candidate'
           THEN equipment_notebook_sources.match_evidence
         ELSE COALESCE(EXCLUDED.match_evidence, equipment_notebook_sources.match_evidence)
       END,
       -- Set-if-provided, never cleared: an upsert without an origin keeps the
       -- one already recorded.
       origin_file_id = COALESCE(EXCLUDED.origin_file_id,
                                 equipment_notebook_sources.origin_file_id)`,
    [
      opts.notebookId,
      opts.docId,
      opts.tenantId,
      // PRD §7.1: only user_confirmed/verified sources are enabled by default.
      opts.matchState === "user_confirmed" || opts.matchState === "verified",
      opts.matchState,
      opts.sourceRole ?? null,
      opts.addedBy ?? null,
      evidence,
      opts.originFileId ?? null,
    ],
  );
}

export async function setSourceState(
  tenantId: string,
  notebookId: string,
  docId: string,
  patch: { enabledByDefault?: boolean; matchState?: MatchState; matchEvidence?: unknown },
): Promise<boolean> {
  return withTenantContext(tenantId, async (c) => {
    const sets: string[] = [];
    const vals: unknown[] = [tenantId, notebookId, docId];
    if (patch.enabledByDefault !== undefined) {
      sets.push(`enabled_by_default = $${vals.length + 1}`);
      vals.push(patch.enabledByDefault);
    }
    if (patch.matchState !== undefined) {
      sets.push(`match_state = $${vals.length + 1}`);
      vals.push(patch.matchState);
    }
    if (patch.matchEvidence !== undefined) {
      sets.push(`match_evidence = $${vals.length + 1}::jsonb`);
      vals.push(patch.matchEvidence === null ? null : JSON.stringify(patch.matchEvidence));
    }
    if (sets.length === 0) return false;
    const res = await c.query(
      `UPDATE equipment_notebook_sources SET ${sets.join(", ")}
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
      vals,
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export async function detachSource(
  tenantId: string,
  notebookId: string,
  docId: string,
): Promise<boolean> {
  return withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `DELETE FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
      [tenantId, notebookId, docId],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export type DeleteNotebookResult = {
  deleted: boolean;
  /** Rows removed per dependent table -- surfaced so the caller can log/assert
   *  that dependants were actually cleaned rather than silently orphaned. */
  sources: number;
  turns: number;
  fileLinks: number;
};

/**
 * Permanently delete a notebook and every notebook-scoped dependent row.
 *
 * NONE of the dependent tables declare a foreign key to equipment_notebooks
 * (073 keys `equipment_notebook_sources` / `equipment_notebook_turns` by
 * notebook_id with no FK; 075 `workspace_file_links` is polymorphic on
 * `target_type`/`target_id`, which cannot carry one). So there is no ON DELETE
 * CASCADE to rely on -- deleting only the parent row would leave orphans that
 * still match `notebook_id`/`target_id` and would be silently re-adopted by a
 * future notebook issued the same UUID. Every dependant is therefore removed
 * explicitly, in dependency order, inside ONE transaction.
 *
 * The exceptions are tables added later WITH an ON DELETE CASCADE foreign key
 * to equipment_notebooks, which the parent DELETE below removes in the same
 * statement: `asset_fix_records` (096) and the CMMS outbox
 * `notebook_domain_events` (112), whose `notebook_event_deliveries` cascade
 * off the event (111). A queued delivery therefore never outlives its
 * notebook, and a deleted repair is never exported to the CMMS.
 *
 * What is deliberately NOT deleted:
 *   - the uploaded documents themselves (`namespace_direct_uploads` /
 *     `hub_uploads` / `knowledge_entries`). One file may be linked to many
 *     targets (075 "one file, many links"), so a notebook owns its LINKS, never
 *     the bytes. `workspace_file_links.file_id` is ON DELETE RESTRICT, which
 *     encodes exactly that.
 *   - the wrapped `kg_entities` node (`node_id`). The knowledge graph outlives
 *     the notebook that surfaced it, and kg rows are approval-governed
 *     (ADR-0017) -- deleting one here would be an unreviewed graph mutation.
 *
 * withTenantContext supplies BEGIN/COMMIT + ROLLBACK-on-throw and
 * `SET LOCAL ROLE factorylm_app`, so tenant isolation is enforced twice: by the
 * explicit `tenant_id` predicate on every statement AND by RLS. A notebook
 * belonging to another tenant is invisible, so this returns deleted:false
 * rather than removing anything.
 */
export async function deleteNotebook(
  tenantId: string,
  notebookId: string,
): Promise<DeleteNotebookResult> {
  return withTenantContext(tenantId, async (c) => {
    // Parent first as an existence + ownership probe. FOR UPDATE serializes
    // against a concurrent delete of the same row, so exactly one caller sees
    // deleted:true and the other gets a clean 404 instead of a partial pass.
    const owned = await c.query(
      `SELECT id FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND id = $2::uuid
        FOR UPDATE`,
      [tenantId, notebookId],
    );
    if (owned.rows.length === 0) {
      return { deleted: false, sources: 0, turns: 0, fileLinks: 0 };
    }

    const links = await c.query(
      `DELETE FROM workspace_file_links
        WHERE tenant_id = $1::uuid
          AND target_type = 'equipment_notebook'
          AND target_id = $2::uuid`,
      [tenantId, notebookId],
    );
    const turns = await c.query(
      `DELETE FROM equipment_notebook_turns
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid`,
      [tenantId, notebookId],
    );
    const sources = await c.query(
      `DELETE FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid`,
      [tenantId, notebookId],
    );
    const parent = await c.query(
      `DELETE FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, notebookId],
    );

    return {
      deleted: (parent.rowCount ?? 0) > 0,
      sources: sources.rowCount ?? 0,
      turns: turns.rowCount ?? 0,
      fileLinks: links.rowCount ?? 0,
    };
  });
}

export async function listSources(
  tenantId: string,
  notebookId: string,
): Promise<NotebookSource[]> {
  const memb = await withTenantContext(tenantId, async (c) => {
    const res = await c.query(
      `SELECT doc_id::text AS doc_id, enabled_by_default, match_state, source_role,
              match_evidence, origin_file_id::text AS origin_file_id
         FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND superseded_at IS NULL
        ORDER BY created_at`,
      [tenantId, notebookId],
    );
    return res.rows as Record<string, unknown>[];
  });
  if (memb.length === 0) return [];
  const ids = memb.map((m) => String(m.doc_id));
  // Doc metadata: hub_uploads on the raw pool (no RLS there); parked-file id for
  // the viewer comes from namespace_direct_uploads keyed by upload_id.
  const docs = await pool.query(
    `SELECT u.id::text AS id, u.filename, u.status, u.kb_chunk_count,
            d.id::text AS file_id
       FROM hub_uploads u
       LEFT JOIN namespace_direct_uploads d ON d.upload_id = u.id
      WHERE u.tenant_id = $1 AND u.id = ANY($2::uuid[])`,
    [tenantId, ids],
  );
  const byId = new Map<string, Record<string, unknown>>(
    docs.rows.map((r: Record<string, unknown>) => [String(r.id), r]),
  );

  // Materialized-chunk facts for the readiness contract. Counted per doc:
  //   n         -> citable chunks (what makes a doc askable)
  //   emb       -> chunks carrying a vector (enhancement progress ONLY)
  //   anchored  -> chunks with a real page locator (citations must resolve)
  // Raw pool, explicitly tenant-scoped. These are the caller's OWN uploads
  // (doc ids came from hub_uploads for this tenant), so this is a pure-tenant
  // read, NOT the hybrid OEM-corpus case in
  // .claude/rules/knowledge-entries-tenant-scoping.md — no `is_private = false`
  // arm, which would count another corpus into this tenant's readiness.
  const counts = await pool.query(
    `SELECT doc_id::text AS doc_id,
            count(*)::int                                   AS n,
            count(embedding)::int                           AS emb,
            count(*) FILTER (WHERE source_page IS NOT NULL)::int AS anchored,
            count(DISTINCT source_page) FILTER (WHERE metadata->>'text_repair' = 'unmapped_glyph')::int AS unreadable_pages,
            CASE WHEN count(*) FILTER (WHERE metadata->>'extraction_version' IS NULL) > 0 THEN NULL
                 ELSE min((metadata->>'extraction_version')::int) END::int AS extraction_version
       FROM knowledge_entries
      WHERE tenant_id = $1::uuid AND doc_id = ANY($2::uuid[])
      GROUP BY doc_id`,
    [tenantId, ids],
  );
  //   unreadable_pages -> pages the ingest flagged `unmapped_glyph` (a number
  //   whose glyph the PDF cannot map — garage pilot L2). Shown beside readiness,
  //   never folded into it: the document is still askable.
  //   extraction_version -> the stamp the chunks carry (garage pilot PR-6): NULL
  //   when ANY chunk is unstamped (a pre-PR-1 flat row still present — the
  //   state a reprocess read-back exists to catch), else the lowest stamp. Not
  //   a bare min(): min() skips NULLs and would report 2 for a half-reprocessed
  //   document.
  const chunksById = new Map<string, { n: number; emb: number; anchored: number; unreadable: number; version: number | null }>(
    counts.rows.map((r: Record<string, unknown>) => [
      String(r.doc_id),
      {
        n: Number(r.n),
        emb: Number(r.emb),
        anchored: Number(r.anchored),
        unreadable: Number(r.unreadable_pages ?? 0),
        version: r.extraction_version == null ? null : Number(r.extraction_version),
      },
    ]),
  );

  return memb.map((m) => {
    const d = byId.get(String(m.doc_id));
    const c = chunksById.get(String(m.doc_id)) ?? { n: 0, emb: 0, anchored: 0, unreadable: 0, version: null };
    const status = d ? ((d.status as string) ?? null) : null;
    const readiness = deriveReadiness({
      // An upload row exists at all => the bytes were durably accepted.
      bytesDurable: Boolean(d),
      parseFailed: status === "failed" && c.n === 0,
      // Zero chunks after the parser finished = no text layer (a scan).
      // While status is still 'queued'/'parsing' this stays false so the doc
      // reports "preparing text", not a premature OCR verdict.
      noExtractableText: status === "parsed" && c.n === 0,
      chunkCount: c.n,
      hasPageAnchors: c.anchored > 0,
      scopeValidated: true, // membership was proven by the query above
      originalResolvable: Boolean(d?.file_id),
      embeddedChunkCount: c.emb,
      // Embeds are fire-and-forget after the write (garage pilot M8): a document
      // whose chunks are not all embedded yet is `enhancing` — askable, still
      // indexing. With the kill switch off nothing will ever embed, so say
      // basic rather than "indexing" forever.
      enhancementDisabled: !embedOnWriteEnabled(),
    });
    const matchState = m.match_state as MatchState;
    const enabledByDefault = Boolean(m.enabled_by_default);
    // #5456: manual-completeness (chapter_start / unmapped_glyphs) is judged
    // once at acquisition time and persisted on `match_evidence.completeness`
    // (see capabilities/manual-acquisition.ts) — not recomputed here.
    // Missing/null means no judgement was ever recorded (treated as complete).
    const evidence = (m.match_evidence ?? null) as { completeness?: { complete?: boolean } } | null;
    const searchability = deriveSearchable({
      matchState,
      enabledByDefault,
      canChat: readiness.canChat,
      completenessComplete: evidence?.completeness?.complete,
    });
    return {
      docId: String(m.doc_id),
      filename: d ? ((d.filename as string) ?? null) : null,
      status,
      enabledByDefault,
      matchState,
      sourceRole: (m.source_role as string) ?? null,
      pages: null,
      fileId: d ? ((d.file_id as string) ?? null) : null,
      originFileId: (m.origin_file_id as string) ?? null,
      matchEvidence: m.match_evidence ?? null,
      readiness,
      searchable: searchability.searchable,
      searchableLabel: searchability.searchableLabel,
      searchableWarning: searchability.searchableWarning,
      searchableFix: searchability.searchableFix,
      unreadablePages: c.unreadable,
      extractionVersion: c.version,
    };
  });
}

/** Chat-boundary validation (PRD §12): every requested doc must belong to this
 *  tenant AND this notebook AND not be rejected. Returns the validated allowed
 *  set or an error — retrieval never sees an unvalidated id. */
export async function validateChatSources(
  tenantId: string,
  notebookId: string,
  requestedDocIds: string[],
): Promise<
  | { ok: true; docIds: string[]; nodeId: string; remapped?: Record<string, string> }
  | { ok: false; error: string }
> {
  if (!Array.isArray(requestedDocIds) || requestedDocIds.length === 0) {
    return { ok: false, error: "no_sources_selected" };
  }
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!requestedDocIds.every((d) => uuidRe.test(d))) {
    return { ok: false, error: "invalid_source_id" };
  }
  return withTenantContext(tenantId, async (c) => {
    const nb = await c.query(
      `SELECT node_id::text AS node_id FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, notebookId],
    );
    if (nb.rows.length === 0) return { ok: false as const, error: "notebook_not_found" };
    // Chat grounding requires POSITIVE trust, not merely "not rejected": a
    // candidate (system-suggested, never human-confirmed) source must not be
    // citable, and a source the user disabled must not ride along (Codex P1,
    // 2026-08-16).
    const res = await c.query(
      `SELECT doc_id::text AS doc_id
         FROM equipment_notebook_sources
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND doc_id = ANY($3::uuid[])
          AND match_state IN ('user_confirmed', 'verified')
          AND enabled_by_default = true
          AND superseded_at IS NULL`,
      [tenantId, notebookId, requestedDocIds],
    );
    const valid = new Set(res.rows.map((r: Record<string, unknown>) => String(r.doc_id)));
    const nodeId = String(nb.rows[0].node_id);
    const stale = requestedDocIds.filter((d) => !valid.has(d));
    if (stale.length === 0) {
      return { ok: true as const, docIds: requestedDocIds, nodeId };
    }
    // #3442: a nameplate re-confirm supersedes the derived doc while an open
    // client still holds the OLD doc id in its chat scope. The technician's
    // intent ("use my nameplate") is unambiguous, so a requested id that is a
    // PROVEN superseded member of this notebook maps to the visible successor
    // for the same origin photo. The successor must clear the exact
    // positive-trust bar a directly-requested member does — this is a rename,
    // never a widening. Anything else stale stays a hard refusal.
    const remapRes = await c.query(
      `SELECT DISTINCT ON (old.doc_id)
              old.doc_id::text AS old_doc_id,
              cur.doc_id::text AS new_doc_id
         FROM equipment_notebook_sources old
         JOIN equipment_notebook_sources cur
           ON cur.tenant_id = old.tenant_id
          AND cur.notebook_id = old.notebook_id
          AND cur.origin_file_id = old.origin_file_id
        WHERE old.tenant_id = $1::uuid AND old.notebook_id = $2::uuid
          AND old.doc_id = ANY($3::uuid[])
          AND old.superseded_at IS NOT NULL
          AND old.origin_file_id IS NOT NULL
          AND cur.superseded_at IS NULL
          AND cur.match_state IN ('user_confirmed', 'verified')
          AND cur.enabled_by_default = true
        ORDER BY old.doc_id, cur.created_at DESC, cur.doc_id DESC`,
      [tenantId, notebookId, stale],
    );
    const remapped = new Map<string, string>(
      remapRes.rows.map((r: Record<string, unknown>) => [String(r.old_doc_id), String(r.new_doc_id)]),
    );
    if (stale.some((d) => !remapped.has(d))) {
      return { ok: false as const, error: "source_not_in_notebook" };
    }
    const docIds = [...new Set(requestedDocIds.map((d) => (valid.has(d) ? d : remapped.get(d) as string)))];
    return { ok: true as const, docIds, nodeId, remapped: Object.fromEntries(remapped) };
  });
}

/** Thrown by recordTurn when the notebook does not exist for this tenant —
 *  the INSERT is atomic with ownership, so a foreign id lands zero rows. */
export class NotebookNotFoundError extends Error {
  constructor(notebookId: string) {
    super(`notebook_not_found: ${notebookId}`);
    this.name = "NotebookNotFoundError";
  }
}

export type StoredNotebookTurn = {
  id: string;
  question: string;
  answerStatus: "answered" | "insufficient_evidence" | "error";
  answerText: string | null;
  enabledSourceDocIds: string[];
  evidence: unknown[];
  model: string | null;
  basis: string | null;
};

export type NotebookTurnRequestClaim =
  | { status: "claimed"; claimToken: string; preserveFailedTurn?: boolean; acceptedContext?: AcceptedTurnContext | null }
  | { status: "in_progress" }
  | { status: "mismatch" }
  | { status: "replay"; turn: StoredNotebookTurn };

function storedNotebookTurn(row: Record<string, unknown>): StoredNotebookTurn {
  return {
    id: String(row.id),
    question: String(row.question),
    answerStatus: String(row.answer_status) as StoredNotebookTurn["answerStatus"],
    answerText: row.answer_text == null ? null : String(row.answer_text),
    enabledSourceDocIds: Array.isArray(row.enabled_source_doc_ids)
      ? row.enabled_source_doc_ids.map(String)
      : [],
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    model: row.model == null ? null : String(row.model),
    basis: row.basis == null ? null : String(row.basis),
  };
}

/**
 * Atomically own one client-minted notebook request before retrieval or
 * inference. The pending row is hidden from history until recordTurn completes
 * it. A duplicate sees either `in_progress` or the exact terminal row to
 * replay; it never runs a second provider/judge pass.
 *
 * A ten-minute abandoned lease is recoverable. Normal provider timeouts finish
 * well inside that bound, so a live first request cannot be stolen; a crashed
 * worker cannot strand the key forever.
 */
export async function claimNotebookTurnRequest(
  tenantId: string,
  notebookId: string,
  request: {
    ownerUserId: string;
    clientRequestId: string;
    question: string;
    threadId?: string | null;
    requestPayload?: unknown;
  },
): Promise<NotebookTurnRequestClaim> {
  const owner = request.ownerUserId.trim();
  if (!owner) throw new Error("claimNotebookTurnRequest requires ownerUserId (server-derived)");
  const payload = JSON.stringify(request.requestPayload ?? null);
  const envelope = JSON.stringify(wrapTurnRequest(request.requestPayload ?? null));
  const originalPayload = requestPayloadSql("t.client_request_payload");
  return withTenantContext(tenantId, async (c) => {
    // A completed error row is reclaimed for a same-ID retry EXCEPT a terminal safety stop,
    // a recorded provider failure (#4846), and, #6169 R2 F1, a reply rejected for output
    // hygiene: that row IS the answer, and its saved 70E warning replays instead of a second
    // provider call that could answer differently. A new request id always gets a fresh turn.
    // Serialize claim decisions for this exact owner/request. The prior row
    // is locked before takeover so a later refusal can restore an existing
    // failed exchange instead of deleting its photo and original attribution.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify([tenantId, notebookId, owner, request.clientRequestId]),
    ]);
    const previous = await c.query(
      `SELECT client_request_state, answer_status FROM equipment_notebook_turns
        WHERE tenant_id=$1::uuid AND notebook_id=$2::uuid AND owner_user_id=$3
          AND client_request_id=$4::uuid FOR UPDATE`,
      [tenantId, notebookId, owner, request.clientRequestId],
    );
    const preserveFailedTurn = previous.rows[0]?.client_request_state === "pending"
      || (previous.rows[0]?.client_request_state === "complete" && previous.rows[0]?.answer_status === "error");
    const res = await c.query(
      `WITH candidate AS (
         SELECT gen_random_uuid() AS token
       ), owned_notebook AS (
         SELECT id, tenant_id
           FROM equipment_notebooks
          WHERE id = $1::uuid AND tenant_id = $2::uuid
       ), claimed AS (
         INSERT INTO equipment_notebook_turns AS t
           (notebook_id, tenant_id, question, answer_status, answer_text,
            enabled_source_doc_ids, evidence, model, owner_user_id, thread_id,
            client_request_id, client_request_state, client_request_started_at,
            client_request_claim_token, client_request_payload)
         SELECT nb.id, nb.tenant_id, $5, 'error', NULL,
                '[]'::jsonb, '[]'::jsonb, NULL, $3, $6,
                $4::uuid, 'pending', now(), candidate.token, $8::jsonb
           FROM owned_notebook nb CROSS JOIN candidate
         ON CONFLICT (tenant_id, notebook_id, owner_user_id, client_request_id)
           WHERE client_request_id IS NOT NULL
         DO UPDATE SET
           client_request_state = CASE WHEN
             t.question = $5
             AND ${originalPayload} = $7::jsonb
             AND (
               (t.client_request_state = 'pending'
                 AND t.client_request_started_at < now() - interval '10 minutes')
               OR
               (t.client_request_state = 'complete'
                 AND t.answer_status = 'error'
                 AND coalesce(t.answer_text, '') = ''
                 AND NOT EXISTS (
                   SELECT 1 FROM jsonb_array_elements(COALESCE(t.evidence, '[]'::jsonb)) e
                    WHERE e->>'kind' IN ('safety_stop', 'provider_failure', 'output_hygiene_failure')
                 ))
             ) THEN 'pending' ELSE t.client_request_state END,
           client_request_started_at = CASE WHEN
             t.question = $5
             AND ${originalPayload} = $7::jsonb
             AND (
               (t.client_request_state = 'pending'
                 AND t.client_request_started_at < now() - interval '10 minutes')
               OR
               (t.client_request_state = 'complete'
                 AND t.answer_status = 'error'
                 AND coalesce(t.answer_text, '') = ''
                 AND NOT EXISTS (
                   SELECT 1 FROM jsonb_array_elements(COALESCE(t.evidence, '[]'::jsonb)) e
                    WHERE e->>'kind' IN ('safety_stop', 'provider_failure', 'output_hygiene_failure')
                 ))
             ) THEN now() ELSE t.client_request_started_at END,
           client_request_claim_token = CASE WHEN
             t.question = $5
             AND ${originalPayload} = $7::jsonb
             AND (
               (t.client_request_state = 'pending'
                 AND t.client_request_started_at < now() - interval '10 minutes')
               OR
               (t.client_request_state = 'complete'
                 AND t.answer_status = 'error'
                 AND coalesce(t.answer_text, '') = ''
                 AND NOT EXISTS (
                   SELECT 1 FROM jsonb_array_elements(COALESCE(t.evidence, '[]'::jsonb)) e
                    WHERE e->>'kind' IN ('safety_stop', 'provider_failure', 'output_hygiene_failure')
                 ))
             ) THEN (SELECT token FROM candidate) ELSE t.client_request_claim_token END
         RETURNING t.client_request_claim_token::text AS claim_token,
                   t.client_request_state, t.client_request_payload,
                   t.id::text, t.question, t.answer_status, t.answer_text,
                   t.enabled_source_doc_ids, t.evidence, t.model, t.basis
       )
       SELECT CASE
                WHEN claimed.question <> $5
                  OR claimed.client_request_payload IS NULL
                  OR ${requestPayloadSql("claimed.client_request_payload")} <> $7::jsonb
                  THEN 'mismatch'
                WHEN claimed.claim_token = candidate.token::text THEN 'claimed'
                WHEN claimed.client_request_state = 'complete' THEN 'replay'
                ELSE 'in_progress'
              END AS claim_status,
              claimed.claim_token, claimed.id, claimed.question,
              claimed.answer_status, claimed.answer_text,
              claimed.enabled_source_doc_ids, claimed.evidence,
              claimed.model, claimed.basis, claimed.client_request_payload
         FROM claimed CROSS JOIN candidate`,
      [
        notebookId,
        tenantId,
        owner,
        request.clientRequestId,
        request.question,
        storedThreadId(request.threadId),
        payload,
        envelope,
      ],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotebookNotFoundError(notebookId);
    const status = String(row.claim_status);
    if (status === "replay") return { status, turn: storedNotebookTurn(row) };
    if (status === "claimed") return { status, claimToken: String(row.claim_token), acceptedContext: turnRequestEnvelope(row.client_request_payload).acceptedContext, ...(preserveFailedTurn ? { preserveFailedTurn: true } : {}) };
    if (status === "in_progress" || status === "mismatch") return { status };
    throw new Error(`unexpected notebook request claim status: ${status}`);
  });
}

/** Freeze server-derived retry context once, fenced by the execution lease.
 * Existing JSON storage only: no schema change or second request store. */
export async function acceptNotebookTurnContext(
  tenantId: string, notebookId: string, ownerUserId: string, requestId: string,
  claimToken: string, context: AcceptedTurnContext,
): Promise<boolean> {
  if (!acceptedTurnContext(context)) throw new Error("invalid accepted turn context");
  return withTenantContext(tenantId, async c => {
    const result = await c.query(
      `UPDATE equipment_notebook_turns SET client_request_payload = jsonb_set(client_request_payload, '{acceptedContext}', $6::jsonb)
       WHERE tenant_id=$1::uuid AND notebook_id=$2::uuid AND owner_user_id=$3 AND client_request_id=$4::uuid
         AND client_request_claim_token=$5::uuid AND client_request_state='pending'
         AND NOT (client_request_payload ? 'message') AND client_request_payload->>'format'='notebook-turn/v1'
         AND client_request_payload->'acceptedContext'='null'::jsonb`,
      [tenantId, notebookId, ownerUserId, requestId, claimToken, JSON.stringify(context)],
    );
    return result.rowCount === 1;
  });
}

/** Attribution belongs to the active attempt; an expired attempt cannot
 * rewrite a later attempt or the historical evidence of a refused retry. */
export async function stampClaimedTurnComponent(
  tenantId: string, notebookId: string, ownerUserId: string, requestId: string,
  claimToken: string, componentId: string, revision: number,
): Promise<boolean> {
  return withTenantContext(tenantId, async c => {
    const result = await c.query(
      `UPDATE equipment_notebook_turns SET component_id=$6::uuid, component_revision=$7
       WHERE tenant_id=$1::uuid AND notebook_id=$2::uuid AND owner_user_id=$3 AND client_request_id=$4::uuid
         AND client_request_claim_token=$5::uuid AND client_request_state='pending'`,
      [tenantId, notebookId, ownerUserId, requestId, claimToken, componentId, revision],
    );
    return result.rowCount === 1;
  });
}

/** Release a pending claim when the route returns a non-turn HTTP refusal. */
export async function abandonNotebookTurnRequest(
  tenantId: string,
  notebookId: string,
  ownerUserId: string,
  clientRequestId: string | null,
  claimToken: string | null,
  preserveFailedTurn = false,
): Promise<void> {
  if (!clientRequestId || !claimToken) return;
  await withTenantContext(tenantId, async (c) => {
    await c.query(
      `${preserveFailedTurn ? "UPDATE equipment_notebook_turns SET client_request_state = 'complete'" : "DELETE FROM equipment_notebook_turns"}
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
          AND owner_user_id = $3 AND client_request_id = $4::uuid
          AND client_request_state = 'pending'
          AND client_request_claim_token = $5::uuid`,
      [tenantId, notebookId, ownerUserId, clientRequestId, claimToken],
    );
  });
}

export async function recordTurn(
  tenantId: string,
  notebookId: string,
  turn: {
    question: string;
    answerStatus: "answered" | "insufficient_evidence" | "error";
    answerText: string | null;
    enabledSourceDocIds: string[];
    evidence: unknown[];
    model: string | null;
    /** 086: the technician who asked. The ROUTE derives this from the
     *  authenticated session (ctx.userId) — never from the request body.
     *  Required so no code path can persist an ownerless turn by omission;
     *  ownerless rows exist only as pre-086 legacy history. */
    ownerUserId: string;
    /** Client-minted UUID. Retries reuse it so one logical send writes one row. */
    clientRequestId?: string | null;
    /** Server-side execution lease returned by claimNotebookTurnRequest. */
    claimToken?: string | null;
    /** 087 / THRD-0: conversation identity inside this notebook/project.
     *  Omitted/null/legacy preserves the pre-thread default conversation. */
    threadId?: string | null;
    /** 081 snapshot: which asset this specific answer was about. Point-in-time
     *  and never backfilled — rewriting it when a notebook is rebound would
     *  destroy the only record of what an answer was actually grounded on. */
    equipmentEntityId?: string | null;
    assetUnsPath?: string | null;
    /** 084 (#3387): the evidence-ladder basis of the SERVED answer — exactly
     *  what the `evidence` SSE frame streamed. Null = no basis claim
     *  (refusals, safety stops, errors). Never inferred client-side. */
    basis?: string | null;
  },
): Promise<string | null> {
  const owner = (turn.ownerUserId ?? "").trim();
  if (!owner) throw new Error("recordTurn requires ownerUserId (server-derived)");
  return withTenantContext(tenantId, async (c) => {
    // Atomic with tenant ownership: the row set is SELECTed from the notebook
    // itself, scoped to (id, tenant_id). A notebook id that is not this
    // tenant's yields zero rows — nothing is written, and we fail closed —
    // instead of a turn carrying the caller's tenant_id landing in a foreign
    // notebook (the hole the zero-source safety-stop path used to have).
    const res = await c.query(
      `WITH owned_notebook AS (
         SELECT id, tenant_id
           FROM equipment_notebooks
          WHERE id = $1::uuid AND tenant_id = $2::uuid
       ), completed_claim AS (
       UPDATE equipment_notebook_turns t
          SET question = $3,
              answer_status = $4,
              answer_text = $5,
              enabled_source_doc_ids = $6::jsonb,
              evidence = $7::jsonb,
              model = $8,
              equipment_entity_id = $9,
              asset_uns_path = $10,
              basis = $11,
              thread_id = $13,
              client_request_state = 'complete',
              client_request_started_at = NULL,
              client_request_claim_token = NULL
         FROM owned_notebook nb
        WHERE $15::uuid IS NOT NULL
          AND t.notebook_id = nb.id
          AND t.tenant_id = nb.tenant_id
          AND t.owner_user_id = $12
          AND t.client_request_id = $14::uuid
          AND t.client_request_state = 'pending'
          AND t.client_request_claim_token = $15::uuid
       RETURNING t.id
       ), inserted AS (
       INSERT INTO equipment_notebook_turns
         (notebook_id, tenant_id, question, answer_status, answer_text,
          enabled_source_doc_ids, evidence, model,
          equipment_entity_id, asset_uns_path, basis, owner_user_id, thread_id,
          client_request_id, client_request_state, client_request_started_at,
          client_request_claim_token)
       SELECT nb.id, nb.tenant_id, $3, $4, $5, $6::jsonb, $7::jsonb, $8,
              $9, $10, $11, $12, $13, $14::uuid, 'complete', NULL, NULL
         FROM owned_notebook nb
        WHERE $15::uuid IS NULL
       ON CONFLICT (tenant_id, notebook_id, owner_user_id, client_request_id)
         WHERE client_request_id IS NOT NULL
       DO NOTHING
       RETURNING id
       )
       SELECT id FROM completed_claim
       UNION ALL
       SELECT id FROM inserted
       UNION ALL
       SELECT t.id
         FROM equipment_notebook_turns t
         JOIN owned_notebook nb
           ON nb.id = t.notebook_id AND nb.tenant_id = t.tenant_id
         WHERE $14::uuid IS NOT NULL
           AND t.owner_user_id = $12
           AND t.client_request_id = $14::uuid
           AND t.client_request_state = 'complete'
           AND $15::uuid IS NULL
        LIMIT 1`,
      [
        notebookId,
        tenantId,
        turn.question,
        turn.answerStatus,
        turn.answerText,
        JSON.stringify(turn.enabledSourceDocIds),
        JSON.stringify(turn.evidence),
        turn.model,
        turn.equipmentEntityId ?? null,
        turn.assetUnsPath ?? null,
        turn.basis ?? null,
        owner,
        storedThreadId(turn.threadId),
        turn.clientRequestId ?? null,
        turn.claimToken ?? null,
      ],
    );
    if (!res.rowCount) throw new NotebookNotFoundError(notebookId);
    // Turn Flight Recorder (design §2): `mira.turn.row_id` / `persistence.turn_row_id`
    // correlate a span/packet to this row. The INSERT/UPDATE already RETURNS id
    // (see the CTE above) — this was previously discarded (Promise<void>).
    return (res.rows[0]?.id as string | undefined) ?? null;
  });
}

/**
 * What asset is this notebook's turn about?
 *
 * Three outcomes, and the middle one is why this exists as its own function:
 *
 *   unbound      — no asset was ever bound. Today's behaviour, unchanged.
 *   resolved     — the binding still resolves to a verified equipment node.
 *   unresolvable — a binding EXISTS but no longer resolves: the asset was
 *                  deleted, un-verified, or re-seeded under a new key.
 *
 * `unresolvable` must fail closed. The tempting alternative — fall back to
 * "unbound" and answer anyway — is precisely the downgrade
 * .claude/rules/direct-connection-uns-certified.md forbids: the notebook would
 * keep displaying the last stored asset name while answering about nothing in
 * particular. A stale identity that still looks confident is worse than a
 * refusal.
 */
export type ResolvedAsset =
  | { state: "unbound" }
  | {
      state: "resolved";
      entityId: string;
      name: string;
      unsPath: string;
      selectedVia: AssetSelectionMethod | null;
      confirmedAt: string | null;
      /** The registered machine's own maker and model (asset register), when it
       *  has them. Null for a machine made in the namespace, which has none.
       *  Read for the wrong-manual check only — see notebook-manual-identity.ts. */
      manufacturer?: string | null;
      model?: string | null;
      /** The register's full designation (manufacturer_part_number), when it holds one. */
      catalogNumber?: string | null;
    }
  | { state: "unresolvable"; entityId: string };

export async function resolveBoundAsset(
  tenantId: string,
  notebookId: string,
): Promise<ResolvedAsset> {
  return withTenantContext(tenantId, async (c) => {
    const nb = await c.query(
      `SELECT equipment_entity_id, asset_selected_via, asset_confirmed_at
         FROM equipment_notebooks
        WHERE tenant_id = $1::uuid AND id = $2::uuid
        LIMIT 1`,
      [tenantId, notebookId],
    );
    const row = nb.rows[0];
    if (!row?.equipment_entity_id) return { state: "unbound" as const };

    // Same predicate as bindNotebookAsset — an asset that could not be bound
    // today must not keep working because it was bound yesterday.
    const asset = await c.query(
      // Either key: a bridged row resolves by entity_id, a namespace-created
      // node by its own PK. Matching only entity_id made every UI-created
      // machine unresolvable the moment it was bound.
      `SELECT coalesce(entity_id, id::text) AS bind_key, name, uns_path::text AS uns_path
         FROM kg_entities
        WHERE tenant_id = $1::uuid
          AND entity_type = ANY($3::text[])
          AND (entity_id = $2 OR id::text = $2)
          AND approval_state = 'verified'
          AND uns_path IS NOT NULL
        LIMIT 1`,
      [tenantId, String(row.equipment_entity_id), [...MACHINE_ENTITY_TYPES]],
    );
    const a = asset.rows[0];
    if (!a) return { state: "unresolvable" as const, entityId: String(row.equipment_entity_id) };

    // A machine made in Assets carries its maker and model on its register row
    // (cmms_equipment.id is the bridged entity's key; tenant_id there is TEXT).
    // Best-effort inside a savepoint: a failed read leaves the binding resolved
    // with no maker/model, which scopes nothing — exactly today's behaviour.
    let registered: { manufacturer?: unknown; model_number?: unknown; manufacturer_part_number?: unknown } | undefined;
    try {
      await c.query("SAVEPOINT bound_machine_identity");
      const reg = await c.query(
        `SELECT manufacturer, model_number, manufacturer_part_number
           FROM cmms_equipment
          WHERE tenant_id = $1::text AND id::text = $2
          LIMIT 1`,
        [tenantId, String(a.bind_key)],
      );
      registered = reg.rows[0];
      await c.query("RELEASE SAVEPOINT bound_machine_identity");
    } catch (err) {
      console.warn(
        "[equipment-notebooks] bound machine maker/model read failed (wrong-manual check runs without it):",
        err instanceof Error ? err.message : err,
      );
      await c.query("ROLLBACK TO SAVEPOINT bound_machine_identity").catch(() => undefined);
    }
    const registeredText = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

    return {
      state: "resolved" as const,
      entityId: String(a.bind_key),
      name: String(a.name ?? ""),
      unsPath: String(a.uns_path),
      selectedVia: (row.asset_selected_via as AssetSelectionMethod) ?? null,
      confirmedAt: row.asset_confirmed_at ? String(row.asset_confirmed_at) : null,
      manufacturer: registeredText(registered?.manufacturer),
      model: registeredText(registered?.model_number),
      catalogNumber: registeredText(registered?.manufacturer_part_number),
    };
  });
}

export async function listTurns(
  tenantId: string,
  notebookId: string,
  limit = 50,
  /** 086: WHO is reading. History is the viewer's own turns plus ownerless
   *  legacy rows; another technician's owned turns are never returned. With
   *  no viewer only legacy rows are returned (fail closed), so a caller that
   *  forgets the session cannot leak a private conversation. */
  opts: { viewerUserId?: string | null; threadId?: string | null;
    /** Report recall only: match the turn's existing equipment snapshot AND
     * the current confirmed notebook binding atomically. Undefined keeps the
     * ordinary history read unchanged; null recalls only unbound reports. */
    expectedEquipmentEntityId?: string | null;
    /** Retry proposal reads stop before the immutable original request, before LIMIT. */
    beforeRequestId?: string;
    /** Exact terminal recovery only: owner + conversation required, one row. */
    requestId?: string;
    signal?: AbortSignal;
  } = {},
): Promise<
  {
    id: string;
    threadId: string;
    /** Machine recorded for this turn (081), independent of optional telemetry. */
    equipmentEntityId: string | null;
    question: string;
    answerStatus: string;
    answerText: string | null;
    evidence: unknown[];
    basis: string | null;
    createdAt: string;
    /** 086: hub_users.id of the asking technician; null = legacy shared row. */
    ownerUserId: string | null;
    /** 086: true for a pre-ownership row every tenant user can read. */
    sharedLegacy: boolean;
    /** #4639: the id the asking client minted for this request; null for a
     *  row sent without one. A client matches its own unsaved live turn to
     *  the persisted row by this id — question text cannot tell two clients
     *  asking the same thing apart. */
    clientRequestId: string | null;
  }[]
> {
  const viewer = (opts.viewerUserId ?? "").trim() || null;
  if (opts.requestId && (!viewer || opts.threadId === undefined)) return [];
  const threadId = opts.threadId === undefined ? undefined : storedThreadId(opts.threadId);
  const turns = await withTenantContext(tenantId, async (c) => {
    if (opts.requestId) await c.query("SET LOCAL statement_timeout = '1500ms'");
    // Take the MOST RECENT `limit` turns (inner DESC), then present them
    // chronologically (outer ASC). A plain `ORDER BY created_at ASC LIMIT n`
    // returns the OLDEST n — so past n turns the recent conversation vanishes
    // from the notebook on reload. Recent-window + chronological display fixes
    // that while keeping the render order the UI expects.
    // Report recall never treats ownerless legacy rows as this technician's
    // disclosures. Filter before LIMIT so they cannot crowd out owned reports.
    const reportRecall = opts.expectedEquipmentEntityId !== undefined;
    const ownerPredicate = reportRecall || opts.requestId
      ? (viewer ? `owner_user_id = $4` : "FALSE")
      : (viewer ? `(owner_user_id = $4 OR owner_user_id IS NULL)` : `owner_user_id IS NULL`);
    const values: unknown[] = [tenantId, notebookId, opts.requestId ? 1 : limit];
    if (viewer) values.push(viewer);
    const threadPredicate = opts.threadId === undefined
      ? ""
      : threadId === null
        ? " AND thread_id IS NULL"
        : ` AND thread_id = $${values.push(threadId)}`;
    const equipmentParam = opts.expectedEquipmentEntityId === undefined ? null : values.push(opts.expectedEquipmentEntityId);
    const equipmentPredicate = equipmentParam === null ? "" : `
      AND equipment_entity_id IS NOT DISTINCT FROM $${equipmentParam}::text
      AND EXISTS (SELECT 1 FROM equipment_notebooks n
        WHERE n.id = $2::uuid AND n.tenant_id = $1::uuid
          AND n.equipment_entity_id IS NOT DISTINCT FROM $${equipmentParam}::text
          AND (n.equipment_entity_id IS NULL OR n.asset_confirmed_at IS NOT NULL))`;
    const beforeParam = opts.beforeRequestId ? values.push(opts.beforeRequestId) : null;
    const beforePredicate = beforeParam === null ? "" : viewer ? `
      AND created_at < (SELECT cutoff.created_at FROM equipment_notebook_turns cutoff
        WHERE cutoff.tenant_id=$1::uuid AND cutoff.notebook_id=$2::uuid
          AND cutoff.owner_user_id=$4 AND cutoff.client_request_id=$${beforeParam}::uuid
          AND cutoff.thread_id IS NOT DISTINCT FROM equipment_notebook_turns.thread_id)` : " AND FALSE";
    const requestPredicate = opts.requestId ? ` AND client_request_id = $${values.push(opts.requestId)}::uuid` : "";
    const res = await c.query(
      `SELECT id, thread_id, question, answer_status, answer_text, evidence, basis, created_at, owner_user_id, client_request_id, equipment_entity_id
         FROM (
           SELECT id::text AS id, thread_id, question, answer_status, answer_text, evidence, basis, created_at, owner_user_id,
                  client_request_id::text AS client_request_id, equipment_entity_id
            FROM equipment_notebook_turns
            WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid
              AND client_request_state = 'complete'
              AND ${ownerPredicate}
              ${threadPredicate}
              ${equipmentPredicate}
              ${beforePredicate}
              ${requestPredicate}
            ORDER BY created_at DESC
            LIMIT $3
         ) recent
        ORDER BY created_at ASC`,
      values,
    );
    return res.rows.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      threadId: publicThreadId(r.thread_id),
      equipmentEntityId: r.equipment_entity_id == null ? null : String(r.equipment_entity_id),
      question: String(r.question),
      answerStatus: String(r.answer_status),
      answerText: (r.answer_text as string) ?? null,
      evidence: Array.isArray(r.evidence) ? (r.evidence as unknown[]) : [],
      basis: (r.basis as string) ?? null,
      createdAt: String(r.created_at),
      ownerUserId: r.owner_user_id == null ? null : String(r.owner_user_id),
      sharedLegacy: r.owner_user_id == null,
      clientRequestId: r.client_request_id == null ? null : String(r.client_request_id),
    }));
  }, { readOnly: true, signal: opts.signal });

  // Invariant 3 (085): persisted citations resolve their canonical origin
  // server-side at read time — pre-085 turns carry no originFileId in their
  // JSONB, and the origin map includes superseded rows so historical
  // citations keep opening the photograph after a re-confirm.
  const citedDocIds = [
    ...new Set(
      turns.flatMap((t) =>
        t.evidence
          .map((e) =>
            typeof e === "object" && e !== null && typeof (e as { docId?: unknown }).docId === "string"
              ? String((e as { docId: string }).docId)
              : "",
          )
          .filter(Boolean),
      ),
    ),
  ];
  if (citedDocIds.length === 0) return turns;
  try {
    const originByDoc = await originFileIdsByDoc(tenantId, notebookId, citedDocIds);
    if (originByDoc.size === 0) return turns;
    return turns.map((t) => ({ ...t, evidence: enrichCitationsWithOrigin(t.evidence, originByDoc) }));
  } catch {
    // Origin enrichment is an affordance, not the conversation — never let it
    // take down history reads.
    return turns;
  }
}

type NotebookThreadSummary = {
  id: string;
  notebookId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  sharedLegacy: boolean;
};

async function readNotebookThreads(
  c: PoolClient,
  tenantId: string,
  notebookIds: string[],
  limit: number,
  viewerUserId?: string | null,
): Promise<Map<string, NotebookThreadSummary[]>> {
  const byNotebook = new Map<string, NotebookThreadSummary[]>();
  if (notebookIds.length === 0) return byNotebook;
  const viewer = viewerUserId?.trim() || null;
  const ownerPredicate = viewer ? "(owner_user_id = $4 OR owner_user_id IS NULL)" : "owner_user_id IS NULL";
  const values: unknown[] = [tenantId, notebookIds, limit];
  if (viewer) values.push(viewer);
  const res = await c.query(
    `SELECT requested.notebook_id, thread.*
       FROM unnest($2::text[]) AS requested(notebook_id)
       CROSS JOIN LATERAL (
         SELECT thread_id,
                min(created_at) AS created_at,
                max(created_at) AS updated_at,
                count(*)::int AS turn_count,
                (array_agg(question ORDER BY created_at ASC, id ASC))[1] AS first_question,
                bool_or(owner_user_id IS NULL) AS shared_legacy
           FROM equipment_notebook_turns
          WHERE tenant_id = $1::uuid AND notebook_id = requested.notebook_id::uuid
            AND client_request_state = 'complete'
            AND ${ownerPredicate}
          GROUP BY thread_id
          ORDER BY updated_at DESC, thread_id ASC NULLS LAST
          LIMIT $3
       ) thread
      ORDER BY requested.notebook_id, thread.updated_at DESC, thread.thread_id ASC NULLS LAST`,
    values,
  );
  for (const row of res.rows) {
    const notebookId = String(row.notebook_id);
    const summary = {
      id: publicThreadId(row.thread_id),
      notebookId,
      title: threadTitleFromQuestion(String(row.first_question ?? "")),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      turnCount: Number(row.turn_count ?? 0),
      sharedLegacy: Boolean(row.shared_legacy),
    };
    const previous = byNotebook.get(notebookId);
    if (previous) previous.push(summary);
    else byNotebook.set(notebookId, [summary]);
  }
  return byNotebook;
}

export async function listThreads(
  tenantId: string,
  notebookId: string,
  limit = 50,
  opts: { viewerUserId?: string | null } = {},
): Promise<NotebookThreadSummary[]> {
  return withTenantContext(tenantId, async (c) => {
    const byNotebook = await readNotebookThreads(c, tenantId, [notebookId], limit, opts.viewerUserId);
    return byNotebook.get(notebookId) ?? [];
  });
}
