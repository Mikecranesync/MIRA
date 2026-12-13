/**
 * Fix records — "plant memory" (a technician records what fixed a machine;
 * the next technician on the same machine sees it as a grounding source).
 *
 * Schema: db/migrations/095_asset_fix_records.sql. Read that file's header
 * before changing this module — it explains why the table is append-only
 * (no UPDATE grant) and why a recorded fix is evidence, never auto-promoted
 * KG doctrine (materialized-evidence rule 9).
 *
 * Pool discipline: asset_fix_records is UUID-family RLS, same posture as
 * equipment_notebooks (.claude/rules/mira-hub-migrations.md §1) — every read
 * and write here runs inside withTenantContext.
 */

import { createHash } from "node:crypto";
import { withTenantContext } from "@/lib/tenant-context";
import { enqueueFixRecordedEvent, type EnqueueResult } from "@/capabilities/cmms-dispatch";
import type { FixCitedPage, FixDraftCorrection, FixEvidence, FixVerificationStatus } from "./fix-records/evidence";

export type { FixCitedPage, FixDraftCorrection, FixEvidence, FixVerificationStatus } from "./fix-records/evidence";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYMPTOM_MAX = 500;
const FIX_MAX = 2000;
const FAULT_CODE_MAX = 64;
const VERIFICATION_NOTE_MAX = 1000;
const MAX_CITED_PAGES = 12;
const MAX_PHOTO_IDS = 8;
const MAX_CORRECTIONS = 10;

export type FixRecord = {
  id: string;
  notebookId: string;
  equipmentEntityId: string | null;
  symptom: string;
  faultCode: string | null;
  fix: string;
  recordedBy: string | null;
  createdAt: string;
  evidence?: FixEvidence;
  verificationStatus?: FixVerificationStatus;
  verificationNote?: string | null;
  draftCorrections?: FixDraftCorrection[];
  supersedesId?: string | null;
};

export type ValidatedFixInput = {
  symptom: string;
  fix: string;
  faultCode: string | null;
  /** The answer turn the fix is recorded against. Required on turn-linked saves
   *  (Codex #4058 post-cap F1); nullable ONLY when `recordMode === "direct_passdown"`
   *  so shift passdown still saves deterministically during an AI outage. */
  sourceTurnId: string | null;
  /** Stable per-fix id from the client, REQUIRED: a retry with the same id
   *  returns the record already stored instead of a duplicate (migration 097),
   *  and an unkeyed save would have no way to be deduplicated. */
  clientRequestId: string;
  recordMode?: "direct_passdown";
  /** Optional server-enforced machine binding precondition captured when a
   *  passdown draft opened (B13 F3): `null` asserts unbound, a string asserts
   *  that exact confirmed equipment_entity_id, `undefined` preserves legacy
   *  callers that do not send a binding precondition. */
  expectedAssetEntityId?: string | null;
  evidence?: FixEvidence;
  verificationStatus?: FixVerificationStatus;
  verificationNote?: string | null;
  draftCorrections?: FixDraftCorrection[];
  supersedesId?: string | null;
};

export type ValidateFixInputResult =
  | { ok: true; value: ValidatedFixInput }
  | { ok: false; error: string };

/**
 * Validate a POST body for recording a fix. Trims strings, enforces the same
 * length limits as the DB CHECK constraints (095), and requires a non-empty
 * symptom and fix. `sourceTurnId` is required and must be a UUID.
 */
export function validateFixInput(body: unknown): ValidateFixInputResult {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "invalid_body" };
  }
  const b = body as Record<string, unknown>;

  if (typeof b.symptom !== "string") {
    return { ok: false, error: "symptom_required" };
  }
  const symptom = b.symptom.trim();
  if (!symptom) return { ok: false, error: "symptom_required" };
  if (symptom.length > SYMPTOM_MAX) return { ok: false, error: "symptom_too_long" };

  if (typeof b.fix !== "string") {
    return { ok: false, error: "fix_required" };
  }
  const fix = b.fix.trim();
  if (!fix) return { ok: false, error: "fix_required" };
  if (fix.length > FIX_MAX) return { ok: false, error: "fix_too_long" };

  let faultCode: string | null = null;
  if (b.faultCode !== undefined && b.faultCode !== null) {
    if (typeof b.faultCode !== "string") return { ok: false, error: "invalid_fault_code" };
    const trimmed = b.faultCode.trim();
    if (trimmed) {
      if (trimmed.length > FAULT_CODE_MAX) return { ok: false, error: "fault_code_too_long" };
      faultCode = trimmed;
    }
  }

  // Required (Codex #4057 post-hardening F3): the fix table is append-only,
  // so a save that cannot be deduplicated on retry is refused.
  if (b.clientRequestId === undefined || b.clientRequestId === null) {
    return { ok: false, error: "client_request_id_required" };
  }
  if (typeof b.clientRequestId !== "string" || !UUID_RE.test(b.clientRequestId)) {
    return { ok: false, error: "invalid_client_request_id" };
  }
  const clientRequestId = b.clientRequestId.toLowerCase();

  const directPassdown = b.recordMode === "direct_passdown";
  if (b.recordMode !== undefined && b.recordMode !== "direct_passdown") {
    return { ok: false, error: "invalid_record_mode" };
  }

  let sourceTurnId: string | null = null;
  if (b.sourceTurnId === undefined || b.sourceTurnId === null) {
    if (!directPassdown) return { ok: false, error: "source_turn_id_required" };
  } else {
    if (typeof b.sourceTurnId !== "string" || !UUID_RE.test(b.sourceTurnId)) {
      return { ok: false, error: "invalid_source_turn_id" };
    }
    sourceTurnId = b.sourceTurnId.toLowerCase();
  }

  let verificationStatus: FixVerificationStatus | undefined;
  if (b.verificationStatus !== undefined && b.verificationStatus !== null) {
    if (
      b.verificationStatus !== "unverified" &&
      b.verificationStatus !== "pending_verification" &&
      b.verificationStatus !== "verified"
    ) {
      return { ok: false, error: "invalid_verification_status" };
    }
    verificationStatus = b.verificationStatus;
  }

  let verificationNote: string | null | undefined;
  if (b.verificationNote !== undefined) {
    if (b.verificationNote === null) {
      verificationNote = null;
    } else if (typeof b.verificationNote !== "string") {
      return { ok: false, error: "invalid_verification_note" };
    } else {
      const trimmed = b.verificationNote.trim();
      if (trimmed.length > VERIFICATION_NOTE_MAX) return { ok: false, error: "verification_note_too_long" };
      verificationNote = trimmed || null;
    }
  }

  let evidence: FixEvidence | undefined;
  if (b.evidence !== undefined && b.evidence !== null) {
    if (typeof b.evidence !== "object" || Array.isArray(b.evidence)) {
      return { ok: false, error: "invalid_evidence" };
    }
    const ev = b.evidence as Record<string, unknown>;
    const citedPages: FixCitedPage[] = [];
    if (ev.citedPages !== undefined) {
      if (!Array.isArray(ev.citedPages) || ev.citedPages.length > MAX_CITED_PAGES) {
        return { ok: false, error: "invalid_cited_pages" };
      }
      for (const raw of ev.citedPages) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return { ok: false, error: "invalid_cited_pages" };
        }
        const item = raw as Record<string, unknown>;
        const fileId = typeof item.fileId === "string" ? item.fileId.trim() : "";
        const page = typeof item.page === "number" && Number.isInteger(item.page) && item.page >= 1 ? item.page : 0;
        if (!fileId || fileId.length > 128 || page < 1) {
          return { ok: false, error: "invalid_cited_pages" };
        }
        citedPages.push({
          fileId,
          page,
          docId: typeof item.docId === "string" && item.docId.trim() ? item.docId.trim().slice(0, 128) : null,
          filename: typeof item.filename === "string" && item.filename.trim() ? item.filename.trim().slice(0, 240) : null,
          printedLabel:
            typeof item.printedLabel === "string" && item.printedLabel.trim()
              ? item.printedLabel.trim().slice(0, 64)
              : null,
          openedAt: typeof item.openedAt === "string" && item.openedAt.trim() ? item.openedAt.trim().slice(0, 64) : null,
          provenance: "page_opened",
        });
      }
    }
    const photoFileIds: string[] = [];
    if (ev.photoFileIds !== undefined) {
      if (!Array.isArray(ev.photoFileIds) || ev.photoFileIds.length > MAX_PHOTO_IDS) {
        return { ok: false, error: "invalid_photo_file_ids" };
      }
      for (const pid of ev.photoFileIds) {
        if (typeof pid !== "string" || !pid.trim() || pid.trim().length > 128) {
          return { ok: false, error: "invalid_photo_file_ids" };
        }
        photoFileIds.push(pid.trim());
      }
    }
    evidence = { citedPages, photoFileIds };
  }

  let draftCorrections: FixDraftCorrection[] | undefined;
  if (b.draftCorrections !== undefined && b.draftCorrections !== null) {
    if (!Array.isArray(b.draftCorrections) || b.draftCorrections.length > MAX_CORRECTIONS) {
      return { ok: false, error: "invalid_draft_corrections" };
    }
    draftCorrections = [];
    for (const raw of b.draftCorrections) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, error: "invalid_draft_corrections" };
      }
      const item = raw as Record<string, unknown>;
      const field = typeof item.field === "string" ? item.field.trim() : "";
      const draftValue = typeof item.draftValue === "string" ? item.draftValue.slice(0, 2000) : "";
      const approvedValue = typeof item.approvedValue === "string" ? item.approvedValue.slice(0, 2000) : "";
      if (!field || field.length > 64) return { ok: false, error: "invalid_draft_corrections" };
      draftCorrections.push({ field, draftValue, approvedValue });
    }
  }

  let supersedesId: string | null | undefined;
  if (b.supersedesId !== undefined) {
    if (b.supersedesId === null) {
      supersedesId = null;
    } else if (typeof b.supersedesId !== "string" || !UUID_RE.test(b.supersedesId)) {
      return { ok: false, error: "invalid_supersedes_id" };
    } else {
      supersedesId = b.supersedesId.toLowerCase();
    }
  }

  let expectedAssetEntityId: string | null | undefined;
  if (b.expectedAssetEntityId !== undefined) {
    if (b.expectedAssetEntityId === null) {
      expectedAssetEntityId = null;
    } else if (typeof b.expectedAssetEntityId !== "string") {
      return { ok: false, error: "invalid_expected_asset_entity_id" };
    } else {
      const trimmed = b.expectedAssetEntityId.trim();
      if (!trimmed || trimmed.length > 128) {
        return { ok: false, error: "invalid_expected_asset_entity_id" };
      }
      expectedAssetEntityId = trimmed;
    }
  }

  const value: ValidatedFixInput = {
    symptom,
    fix,
    faultCode,
    sourceTurnId,
    clientRequestId,
    ...(directPassdown ? { recordMode: "direct_passdown" as const } : {}),
    ...(expectedAssetEntityId !== undefined ? { expectedAssetEntityId } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(verificationStatus !== undefined ? { verificationStatus } : {}),
    ...(verificationNote !== undefined ? { verificationNote } : {}),
    ...(draftCorrections !== undefined ? { draftCorrections } : {}),
    ...(supersedesId !== undefined ? { supersedesId } : {}),
  };
  return { ok: true, value };
}

/**
 * node-postgres returns timestamptz as a JS Date; String(Date) is not ISO-8601
 * (#4060). Serialize every timestamp the record exposes as ISO-8601. A value
 * that does not parse is passed through unchanged rather than throwing.
 */
export function toIsoTimestamp(value: unknown): string {
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

export function mapRow(r: Record<string, unknown>): FixRecord {
  const base: FixRecord = {
    id: String(r.id),
    notebookId: String(r.notebook_id),
    equipmentEntityId: (r.equipment_entity_id as string) ?? null,
    symptom: String(r.symptom),
    faultCode: (r.fault_code as string) ?? null,
    fix: String(r.fix),
    recordedBy: (r.recorded_by as string) ?? null,
    createdAt: toIsoTimestamp(r.created_at),
  };
  const ev = r.evidence_json;
  if (ev && typeof ev === "object" && !Array.isArray(ev)) {
    const obj = ev as Record<string, unknown>;
    const citedPages = Array.isArray(obj.citedPages) ? (obj.citedPages as FixCitedPage[]) : [];
    const photoFileIds = Array.isArray(obj.photoFileIds) ? (obj.photoFileIds as string[]) : [];
    if (citedPages.length > 0 || photoFileIds.length > 0) {
      base.evidence = { citedPages, photoFileIds };
    }
  }
  if (
    r.verification_status === "unverified" ||
    r.verification_status === "pending_verification" ||
    r.verification_status === "verified"
  ) {
    base.verificationStatus = r.verification_status;
  }
  if (typeof r.verification_note === "string" && r.verification_note.trim()) {
    base.verificationNote = r.verification_note;
  }
  if (Array.isArray(r.draft_corrections) && r.draft_corrections.length > 0) {
    base.draftCorrections = r.draft_corrections as FixDraftCorrection[];
  }
  if (typeof r.supersedes_id === "string" && r.supersedes_id) {
    base.supersedesId = r.supersedes_id;
  }
  return base;
}

export type InsertFixResult =
  /** `event` is the domain event enqueued in the SAME transaction (#5020):
   *  its delivery is `queued` only when the tenant's CMMS connection policy
   *  opted in; otherwise the record is `saved` and nothing leaves the Hub. */
  | { status: "created"; fix: FixRecord; event: EnqueueResult }
  | { status: "existing"; fix: FixRecord }
  | { status: "request_id_conflict" }
  | { status: "binding_changed" }
  | { status: "source_turn_not_found" }
  | { status: "answer_machine_mismatch" };

/** What a keyed save was: the validated content and the machine it was filed
 *  against. A retry replays only an identical fingerprint (migration 098). */
export function requestFingerprint(input: ValidatedFixInput, equipmentEntityId: string | null): string {
  const hasPassdownExtras =
    input.recordMode !== undefined ||
    input.evidence !== undefined ||
    input.verificationStatus !== undefined ||
    input.verificationNote !== undefined ||
    input.draftCorrections !== undefined ||
    input.supersedesId !== undefined;
  const parts: unknown[] = [input.symptom, input.faultCode, input.fix, input.sourceTurnId, equipmentEntityId];
  if (hasPassdownExtras) {
    parts.push(
      input.recordMode ?? null,
      input.evidence ?? null,
      input.verificationStatus ?? "unverified",
      input.verificationNote ?? null,
      input.draftCorrections ?? [],
      input.supersedesId ?? null,
    );
  }
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex");
}

const RETURN_COLS = `id::text AS id, notebook_id::text AS notebook_id, equipment_entity_id,
                 symptom, fault_code, fix, recorded_by, created_at,
                 evidence_json, verification_status, verification_note, draft_corrections, supersedes_id::text AS supersedes_id`;
// The list JOINs equipment_notebooks, which also has `id` and
// `equipment_entity_id` — every column is qualified to the fix row.
const LIST_COLS = `f.id::text AS id, f.notebook_id::text AS notebook_id, f.equipment_entity_id,
                 f.symptom, f.fault_code, f.fix, f.recorded_by, f.created_at,
                 f.evidence_json, f.verification_status, f.verification_note, f.draft_corrections, f.supersedes_id::text AS supersedes_id`;

/** True for a string the route can safely hand to a `::uuid` cast. */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Insert a technician-confirmed fix record — atomically against the notebook's
 * CURRENT binding (Codex #4057 post-split F1). One statement reads the
 * notebook row `FOR SHARE` and inserts only if it is still bound to the
 * machine the route checked (`expectedEntityId`) and, when bound, still
 * confirmed. A concurrent re-bind either waits for this insert or wins first,
 * in which case nothing is inserted (`binding_changed`) — a 201 can never
 * point at a machine the notebook no longer lists.
 *
 * With a `clientRequestId`, a retry returns the stored record (`existing`)
 * instead of a second, un-deletable row (F2, migration 097).
 *
 * The answer turn is checked in the same transaction (Codex #4058 post-cap
 * F1): it must belong to this notebook, and the machine it was served for —
 * `equipment_notebook_turns.equipment_entity_id`, a snapshot 081 never
 * rewrites on rebind — must be the machine this fix is filed under. An old
 * answer about machine A can therefore never be recorded as a fix for B after
 * the notebook is rebound, whatever the client believes the answer concerned.
 */
export async function insertFixRecord(
  tenantId: string,
  notebookId: string,
  expectedEntityId: string | null,
  input: ValidatedFixInput,
  recordedBy: string | null,
): Promise<InsertFixResult> {
  const fingerprint = requestFingerprint(input, expectedEntityId);
  return withTenantContext(tenantId, async (c) => {
    if (input.sourceTurnId !== null) {
      const turn = await c.query(
        `SELECT equipment_entity_id FROM equipment_notebook_turns
          WHERE id = $1::uuid AND tenant_id = $2::uuid AND notebook_id = $3::uuid`,
        [input.sourceTurnId, tenantId, notebookId],
      );
      if (turn.rows.length === 0) return { status: "source_turn_not_found" };
      const servedFor = ((turn.rows[0] as Record<string, unknown>).equipment_entity_id as string | null) ?? null;
      if (servedFor !== expectedEntityId) return { status: "answer_machine_mismatch" };
    }
    const res = await c.query(
      `INSERT INTO asset_fix_records
         (tenant_id, notebook_id, equipment_entity_id, symptom, fault_code, fix,
          recorded_by, source_turn_id, client_request_id, request_fingerprint,
          evidence_json, verification_status, verification_note, draft_corrections, supersedes_id)
       SELECT $1::uuid, n.id, n.equipment_entity_id, $4, $5, $6, $7, $8::uuid, $9::uuid, $10,
              $11::jsonb, $12, $13, $14::jsonb, $15::uuid
         FROM equipment_notebooks n
        WHERE n.id = $2::uuid
          AND n.tenant_id = $1::uuid
          AND n.equipment_entity_id IS NOT DISTINCT FROM $3
          AND (n.equipment_entity_id IS NULL OR n.asset_confirmed_at IS NOT NULL)
          FOR SHARE
       ON CONFLICT (tenant_id, notebook_id, client_request_id)
          WHERE client_request_id IS NOT NULL DO NOTHING
       RETURNING ${RETURN_COLS}`,
      [
        tenantId,
        notebookId,
        expectedEntityId,
        input.symptom,
        input.faultCode,
        input.fix,
        recordedBy,
        input.sourceTurnId,
        input.clientRequestId,
        fingerprint,
        JSON.stringify(input.evidence ?? {}),
        input.verificationStatus ?? "unverified",
        input.verificationNote ?? null,
        JSON.stringify(input.draftCorrections ?? []),
        input.supersedesId ?? null,
      ],
    );
    if (res.rows.length > 0) {
      const fix = mapRow(res.rows[0] as Record<string, unknown>);
      // #5020 slice B: the accepted record and its domain event commit together
      // (same withTenantContext transaction, same client). If the event cannot
      // be written the fix is not written either — never a saved fix whose
      // event silently vanished, never an event for a fix that rolled back.
      const event = await enqueueFixRecordedEvent(c, {
        tenantId,
        notebookId,
        fixRecordId: fix.id,
        sourceTurnId: input.sourceTurnId,
        equipmentEntityId: fix.equipmentEntityId,
        symptom: fix.symptom,
        faultCode: fix.faultCode,
        fix: fix.fix,
        recordedBy,
        occurredAt: fix.createdAt,
      });
      return { status: "created", fix, event };
    }
    const prior = await c.query(
      `SELECT ${RETURN_COLS}, request_fingerprint FROM asset_fix_records
        WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND client_request_id = $3::uuid`,
      [tenantId, notebookId, input.clientRequestId],
    );
    if (prior.rows.length > 0) {
      const row = prior.rows[0] as Record<string, unknown>;
      // Replay only the SAME save; a reused id with different content or a
      // different machine is a conflict, never someone else's success (F2).
      return row.request_fingerprint === fingerprint
        ? { status: "existing", fix: mapRow(row) }
        : { status: "request_id_conflict" };
    }
    return { status: "binding_changed" };
  });
}

/**
 * Newest-first fix records for a notebook, scoped to the machine the notebook
 * is bound to NOW. A notebook can be unbound and rebound (equipment-notebooks
 * `bindNotebookAsset`); a fix recorded against machine A must never be listed
 * as a fix for machine B. Records made while unbound (null) are only listed
 * while the notebook is still unbound — `IS NOT DISTINCT FROM` makes null
 * match null and nothing else.
 *
 * Chat grounding and the past-fixes card ship separately (branch
 * feat/plant-memory-chat-card), together with their UI rendering.
 */
export const FIX_PAGE_DEFAULT = 10;
export const FIX_PAGE_MAX = 50;

/**
 * One page, newest first, ordered by (created_at, id) so the order is total and
 * stable. The machine scope is read from the notebook's CURRENT binding in the
 * SAME query — a re-bind between the route's check and this read can never
 * return the previous machine's repairs, and an unconfirmed selection returns
 * nothing (Codex #4057 post-hardening F1). `before` is the id of the last record of the previous page; the next
 * page starts strictly after it (Codex #4057 post-split F3). A `before` id that
 * is not a record of this notebook yields an empty page, never another
 * notebook's rows. `nextCursor` is set only when another page exists.
 */
export async function listFixRecords(
  tenantId: string,
  notebookId: string,
  opts: { limit?: number; before?: string | null; scope?: "notebook" | "asset" } = {},
): Promise<{ fixes: FixRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? FIX_PAGE_DEFAULT), 1), FIX_PAGE_MAX);
  const before = opts.before ?? null;
  const scope = opts.scope === "asset" ? "asset" : "notebook";
  return withTenantContext(tenantId, async (c) => {
    const res =
      scope === "asset"
        ? await c.query(
            `SELECT ${LIST_COLS}
               FROM equipment_notebooks n
               JOIN asset_fix_records f ON f.tenant_id = n.tenant_id
              WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid
                AND (n.equipment_entity_id IS NULL OR n.asset_confirmed_at IS NOT NULL)
                AND (
                  (n.equipment_entity_id IS NOT NULL AND f.equipment_entity_id = n.equipment_entity_id)
                  OR (n.equipment_entity_id IS NULL AND f.notebook_id = n.id AND f.equipment_entity_id IS NULL)
                )
                AND ($4::uuid IS NULL OR (f.created_at, f.id) < (
                      SELECT p.created_at, p.id FROM asset_fix_records p
                       WHERE p.id = $4::uuid AND p.tenant_id = $1::uuid
                         AND (
                           (n.equipment_entity_id IS NOT NULL AND p.equipment_entity_id = n.equipment_entity_id)
                           OR (n.equipment_entity_id IS NULL AND p.notebook_id = n.id)
                         )))
              ORDER BY f.created_at DESC, f.id DESC
              LIMIT $3`,
            [tenantId, notebookId, limit + 1, before],
          )
        : await c.query(
            `SELECT ${LIST_COLS}
               FROM asset_fix_records f
               JOIN equipment_notebooks n ON n.id = f.notebook_id AND n.tenant_id = f.tenant_id
              WHERE f.tenant_id = $1::uuid AND f.notebook_id = $2::uuid
                AND f.equipment_entity_id IS NOT DISTINCT FROM n.equipment_entity_id
                AND (n.equipment_entity_id IS NULL OR n.asset_confirmed_at IS NOT NULL)
                AND ($4::uuid IS NULL OR (f.created_at, f.id) < (
                      SELECT p.created_at, p.id FROM asset_fix_records p
                       WHERE p.id = $4::uuid AND p.tenant_id = $1::uuid AND p.notebook_id = $2::uuid))
              ORDER BY f.created_at DESC, f.id DESC
              LIMIT $3`,
            [tenantId, notebookId, limit + 1, before],
          );
    const rows = (res.rows as Record<string, unknown>[]).map(mapRow);
    const page = rows.slice(0, limit);
    return { fixes: page, nextCursor: rows.length > limit ? page[page.length - 1]!.id : null };
  });
}
