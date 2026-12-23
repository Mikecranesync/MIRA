import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import { isUndefinedRelationOrColumn } from "@/lib/machine-memory";
import {
  buildMissingFootageShotList,
  isAllowedMediaShotType,
  isAllowedMediaSourceType,
  isValidSha256,
  redactClipTranscript,
  resolveApprovedClip,
  type MediaAssetRecord,
  type MediaChapterRecord,
  type MediaClipBundle,
} from "@/lib/media-clips/service";

export const dynamic = "force-dynamic";

interface RawChapterInput {
  component_id?: unknown;
  model_revision?: unknown;
  procedure_template_id?: unknown;
  step_number?: unknown;
  shot_type?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  caption_text?: unknown;
  landmark_note?: unknown;
}

function parseStepNumber(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

function normalizeIso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function mapAssetRow(row: Record<string, unknown>): MediaAssetRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    asset_id: String(row.asset_id),
    source_type: row.source_type as MediaAssetRecord["source_type"],
    title: String(row.title),
    storage_key: String(row.storage_key),
    sha256: String(row.sha256),
    duration_ms: Number(row.duration_ms),
    version: Number(row.version),
    status: row.status as MediaAssetRecord["status"],
    supersedes_id: row.supersedes_id ? String(row.supersedes_id) : null,
    redaction_verified: Boolean(row.redaction_verified),
    rights_release_ref: row.rights_release_ref ? String(row.rights_release_ref) : null,
    approved_by: row.approved_by ? String(row.approved_by) : null,
    approved_at: normalizeIso(row.approved_at),
    expires_at: normalizeIso(row.expires_at),
    created_by: row.created_by ? String(row.created_by) : null,
    created_at: normalizeIso(row.created_at) ?? new Date().toISOString(),
  };
}

function mapChapterRow(row: Record<string, unknown>): MediaChapterRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    media_asset_id: String(row.media_asset_id),
    component_id: String(row.component_id),
    model_revision: row.model_revision ? String(row.model_revision) : null,
    procedure_template_id: row.procedure_template_id
      ? String(row.procedure_template_id)
      : null,
    step_number: row.step_number !== null && row.step_number !== undefined
      ? Number(row.step_number)
      : null,
    shot_type: row.shot_type as MediaChapterRecord["shot_type"],
    start_ms: Number(row.start_ms),
    end_ms: Number(row.end_ms),
    caption_text: row.caption_text ? String(row.caption_text) : "",
    landmark_note: row.landmark_note ? String(row.landmark_note) : null,
    created_at: normalizeIso(row.created_at) ?? new Date().toISOString(),
  };
}

/**
 * GET /api/assets/[id]/clips
 *
 * Resolves approved clips for an asset (and optional `component_id`,
 * `model_revision`, `procedure_template_id`, `step_number`). When `component_id`
 * is provided and no approved clip matches, returns `found: false` plus the
 * deterministic 3-shot missing-footage capture list.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOrDemo(req);
  if (ctx instanceof NextResponse) return ctx;

  const { id } = await params;
  const url = new URL(req.url);
  const componentId = url.searchParams.get("component_id")?.trim() || null;
  const modelRevision = url.searchParams.get("model_revision")?.trim() || null;
  const procedureTemplateId =
    url.searchParams.get("procedure_template_id")?.trim() || null;
  const stepNumber = parseStepNumber(url.searchParams.get("step_number"));
  const now = new Date();

  try {
    const result = await withTenantContext(ctx.tenantId, async (c) => {
      let assetRows: Array<Record<string, unknown>> = [];
      try {
        assetRows = await c
          .query(
            `SELECT id, tenant_id, asset_id, source_type, title, storage_key,
                    sha256, duration_ms, version, status, supersedes_id,
                    redaction_verified, rights_release_ref, approved_by,
                    approved_at, expires_at, created_by, created_at
               FROM media_assets
              WHERE tenant_id = $1::uuid
                AND asset_id = $2
                AND status = 'approved'
              ORDER BY version DESC, approved_at DESC NULLS LAST`,
            [ctx.tenantId, id],
          )
          .then((r) => r.rows);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        console.error(
          "[api/assets/[id]/clips] media_assets unavailable (126 not applied?)",
          err,
        );
        if (componentId) {
          return {
            asset_id: id,
            component_id: componentId,
            found: false,
            clip: null,
            missing_footage_shot_list: buildMissingFootageShotList({
              assetId: id,
              componentId,
              modelRevision,
              procedureTemplateId,
              stepNumber,
            }),
          };
        }
        return { asset_id: id, clips: [] as MediaClipBundle[] };
      }

      const assets = assetRows.map(mapAssetRow);
      let chaptersByAsset = new Map<string, MediaChapterRecord[]>();

      if (assets.length > 0) {
        const assetIds = assets.map((a) => a.id);
        const chapterRows = await c
          .query(
            `SELECT id, tenant_id, media_asset_id, component_id, model_revision,
                    procedure_template_id, step_number, shot_type, start_ms,
                    end_ms, caption_text, landmark_note, created_at
               FROM media_chapters
              WHERE tenant_id = $1::uuid
                AND media_asset_id = ANY($2::uuid[])
              ORDER BY start_ms ASC`,
            [ctx.tenantId, assetIds],
          )
          .then((r) => r.rows);

        chaptersByAsset = new Map<string, MediaChapterRecord[]>();
        for (const row of chapterRows) {
          const ch = mapChapterRow(row);
          const list = chaptersByAsset.get(ch.media_asset_id) ?? [];
          list.push(ch);
          chaptersByAsset.set(ch.media_asset_id, list);
        }
      }

      const bundles: MediaClipBundle[] = assets.map((asset) => ({
        asset,
        chapters: chaptersByAsset.get(asset.id) ?? [],
      }));

      if (componentId) {
        const resolved = resolveApprovedClip(bundles, {
          tenantId: ctx.tenantId,
          assetId: id,
          componentId,
          modelRevision,
          procedureTemplateId,
          stepNumber,
          now,
        });
        return {
          asset_id: id,
          component_id: componentId,
          ...resolved,
        };
      }

      const nowMs = now.getTime();
      const activeBundles = bundles.filter(({ asset }) => {
        if (asset.status !== "approved") return false;
        if (!isAllowedMediaSourceType(asset.source_type)) return false;
        if (!asset.redaction_verified || !asset.rights_release_ref || !asset.approved_by) {
          return false;
        }
        if (asset.expires_at && Date.parse(asset.expires_at) <= nowMs) {
          return false;
        }
        return true;
      });

      return { asset_id: id, clips: activeBundles };
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error("[api/assets/[id]/clips GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}

/**
 * POST /api/assets/[id]/clips
 *
 * Register a new draft walkaround / PM upload. Strictly created with
 * `status = 'draft'` and `redaction_verified = false`; human review and
 * approval happen via POST /api/media/[id]/approve.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOrDemo(req);
  if (ctx instanceof NextResponse) return ctx;

  const { id } = await params;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Request body must be an object" }, { status: 400 });
  }

  if (body.status !== undefined && body.status !== "draft") {
    return NextResponse.json(
      { error: "Uploads are strictly registered with status 'draft'; use /api/media/[id]/approve for approval" },
      { status: 400 },
    );
  }

  const errors: string[] = [];
  if (!isAllowedMediaSourceType(body.source_type)) {
    errors.push(
      "source_type must be one of recorded_walkthrough, licensed_oem_video, annotated_manual, cad_schematic",
    );
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) errors.push("title is required");

  const storageKey =
    typeof body.storage_key === "string" ? body.storage_key.trim() : "";
  if (!storageKey) errors.push("storage_key is required");

  const sha256 = typeof body.sha256 === "string" ? body.sha256.trim().toLowerCase() : "";
  if (!isValidSha256(sha256)) {
    errors.push("sha256 must be a 64-character hex digest");
  }

  const durationMs =
    typeof body.duration_ms === "number" && Number.isInteger(body.duration_ms)
      ? body.duration_ms
      : Number.NaN;
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    errors.push("duration_ms must be a positive integer");
  }

  const rawChapters = body.chapters === undefined ? [] : body.chapters;
  if (!Array.isArray(rawChapters)) {
    errors.push("chapters must be an array");
  }

  const parsedChapters: Array<{
    component_id: string;
    model_revision: string | null;
    procedure_template_id: string | null;
    step_number: number | null;
    shot_type: MediaChapterRecord["shot_type"];
    start_ms: number;
    end_ms: number;
    caption_text: string;
    landmark_note: string | null;
  }> = [];

  if (Array.isArray(rawChapters)) {
    for (let i = 0; i < rawChapters.length; i++) {
      const ch = rawChapters[i] as RawChapterInput;
      if (!ch || typeof ch !== "object") {
        errors.push(`chapters[${i}] must be an object`);
        continue;
      }
      const compId =
        typeof ch.component_id === "string" ? ch.component_id.trim() : "";
      if (!compId) errors.push(`chapters[${i}].component_id is required`);
      if (!isAllowedMediaShotType(ch.shot_type)) {
        errors.push(`chapters[${i}].shot_type is invalid`);
      }
      const startMs =
        typeof ch.start_ms === "number" && Number.isInteger(ch.start_ms)
          ? ch.start_ms
          : Number.NaN;
      const endMs =
        typeof ch.end_ms === "number" && Number.isInteger(ch.end_ms)
          ? ch.end_ms
          : Number.NaN;
      if (!Number.isInteger(startMs) || startMs < 0) {
        errors.push(`chapters[${i}].start_ms must be an integer >= 0`);
      }
      if (!Number.isInteger(endMs) || endMs <= startMs) {
        errors.push(`chapters[${i}].end_ms must be an integer > start_ms`);
      }
      const stepNum =
        ch.step_number === null || ch.step_number === undefined
          ? null
          : typeof ch.step_number === "number" &&
              Number.isInteger(ch.step_number) &&
              ch.step_number >= 1
            ? ch.step_number
            : Number.NaN;
      if (stepNum !== null && !Number.isInteger(stepNum)) {
        errors.push(`chapters[${i}].step_number must be an integer >= 1`);
      }

      if (errors.length === 0 && isAllowedMediaShotType(ch.shot_type)) {
        parsedChapters.push({
          component_id: compId,
          model_revision:
            typeof ch.model_revision === "string" && ch.model_revision.trim() !== ""
              ? ch.model_revision.trim()
              : null,
          procedure_template_id:
            typeof ch.procedure_template_id === "string" &&
            ch.procedure_template_id.trim() !== ""
              ? ch.procedure_template_id.trim()
              : null,
          step_number: stepNum,
          shot_type: ch.shot_type,
          start_ms: startMs,
          end_ms: endMs,
          caption_text:
            typeof ch.caption_text === "string"
              ? redactClipTranscript(ch.caption_text)
              : "",
          landmark_note:
            typeof ch.landmark_note === "string" && ch.landmark_note.trim() !== ""
              ? redactClipTranscript(ch.landmark_note.trim())
              : null,
        });
      }
    }
  }

  if (errors.length > 0) {
    return NextResponse.json(
      { error: "Validation failed", details: errors },
      { status: 400 },
    );
  }

  const createdBy = ctx.email || ctx.userId;

  try {
    const created = await withTenantContext(ctx.tenantId, async (c) => {
      const assetInsert = await c.query(
        `INSERT INTO media_assets
           (tenant_id, asset_id, source_type, title, storage_key, sha256,
            duration_ms, version, status, redaction_verified, created_by)
         VALUES
           ($1::uuid, $2, $3, $4, $5, $6, $7, 1, 'draft', FALSE, $8)
         RETURNING id, tenant_id, asset_id, source_type, title, storage_key,
                   sha256, duration_ms, version, status, supersedes_id,
                   redaction_verified, rights_release_ref, approved_by,
                   approved_at, expires_at, created_by, created_at`,
        [
          ctx.tenantId,
          id,
          body.source_type,
          redactClipTranscript(title),
          storageKey,
          sha256,
          durationMs,
          createdBy,
        ],
      );

      const mediaAsset = mapAssetRow(assetInsert.rows[0]);
      const insertedChapters: MediaChapterRecord[] = [];

      for (const ch of parsedChapters) {
        const chRes = await c.query(
          `INSERT INTO media_chapters
             (tenant_id, media_asset_id, component_id, model_revision,
              procedure_template_id, step_number, shot_type, start_ms,
              end_ms, caption_text, landmark_note)
           VALUES
             ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING id, tenant_id, media_asset_id, component_id, model_revision,
                     procedure_template_id, step_number, shot_type, start_ms,
                     end_ms, caption_text, landmark_note, created_at`,
          [
            ctx.tenantId,
            mediaAsset.id,
            ch.component_id,
            ch.model_revision,
            ch.procedure_template_id,
            ch.step_number,
            ch.shot_type,
            ch.start_ms,
            ch.end_ms,
            ch.caption_text,
            ch.landmark_note,
          ],
        );
        insertedChapters.push(mapChapterRow(chRes.rows[0]));
      }

      return { media_asset: mediaAsset, chapters: insertedChapters };
    });

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("[api/assets/[id]/clips POST]", err);
    return NextResponse.json({ error: "Failed to register draft clip" }, { status: 500 });
  }
}
