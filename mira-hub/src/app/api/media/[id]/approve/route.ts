import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import {
  approveMediaRevision,
  MediaApprovalError,
  type MediaAssetRecord,
} from "@/lib/media-clips/service";

export const dynamic = "force-dynamic";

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

/**
 * POST /api/media/[id]/approve
 *
 * Human review / redaction / rights-release approval for a draft media clip.
 * Fail-closed: requires `approved_by` (or authenticated reviewer),
 * `rights_release_ref`, strict `redaction_verified === true`, and matching
 * `sha256`. Automatically marks prior approved revision(s) for the same asset
 * as `superseded` in the same tenant-scoped transaction.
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

  const hasExplicitApprovedBy =
    body.approved_by !== undefined || body.approvedBy !== undefined;
  const approvedByRaw = hasExplicitApprovedBy
    ? (body.approved_by ?? body.approvedBy)
    : (ctx.email || ctx.userId);
  const rightsReleaseRefRaw = body.rights_release_ref ?? body.rightsReleaseRef;
  const redactionVerifiedRaw = body.redaction_verified ?? body.redactionVerified;
  const sha256Raw = body.sha256;
  const expiresAtRaw = body.expires_at ?? body.expiresAt;

  try {
    const outcome = await withTenantContext(ctx.tenantId, async (c) => {
      const targetRes = await c.query(
        `SELECT id, tenant_id, asset_id, source_type, title, storage_key,
                sha256, duration_ms, version, status, supersedes_id,
                redaction_verified, rights_release_ref, approved_by,
                approved_at, expires_at, created_by, created_at
           FROM media_assets
          WHERE tenant_id = $1::uuid
            AND id = $2::uuid
          LIMIT 1`,
        [ctx.tenantId, id],
      );

      if (targetRes.rows.length === 0) {
        return { kind: "not_found" as const };
      }

      const draft = mapAssetRow(targetRes.rows[0]);

      const existingRes = await c.query(
        `SELECT id, tenant_id, asset_id, source_type, title, storage_key,
                sha256, duration_ms, version, status, supersedes_id,
                redaction_verified, rights_release_ref, approved_by,
                approved_at, expires_at, created_by, created_at
           FROM media_assets
          WHERE tenant_id = $1::uuid
            AND asset_id = $2
          ORDER BY version ASC`,
        [ctx.tenantId, draft.asset_id],
      );

      const existingRevisions = existingRes.rows.map(mapAssetRow);

      let promotion;
      try {
        promotion = approveMediaRevision(existingRevisions, draft, {
          approvedBy: typeof approvedByRaw === "string" ? approvedByRaw : null,
          rightsReleaseRef:
            typeof rightsReleaseRefRaw === "string" ? rightsReleaseRefRaw : null,
          redactionVerified: redactionVerifiedRaw,
          sha256: typeof sha256Raw === "string" ? sha256Raw : null,
          expiresAt:
            expiresAtRaw === undefined
              ? undefined
              : expiresAtRaw === null
                ? null
                : String(expiresAtRaw),
        });
      } catch (err) {
        if (err instanceof MediaApprovalError) {
          return { kind: "invalid" as const, errors: err.errors };
        }
        throw err;
      }

      const supersededIds = promotion.superseded.map((s) => s.id);
      if (supersededIds.length > 0) {
        await c.query(
          `UPDATE media_assets
              SET status = 'superseded'
            WHERE tenant_id = $1::uuid
              AND id = ANY($2::uuid[])`,
          [ctx.tenantId, supersededIds],
        );
      }

      const updatedRes = await c.query(
        `UPDATE media_assets
            SET status = 'approved',
                version = $3,
                supersedes_id = $4,
                redaction_verified = TRUE,
                rights_release_ref = $5,
                approved_by = $6,
                approved_at = $7::timestamptz,
                expires_at = $8::timestamptz
          WHERE tenant_id = $1::uuid
            AND id = $2::uuid
        RETURNING id, tenant_id, asset_id, source_type, title, storage_key,
                  sha256, duration_ms, version, status, supersedes_id,
                  redaction_verified, rights_release_ref, approved_by,
                  approved_at, expires_at, created_by, created_at`,
        [
          ctx.tenantId,
          promotion.approved.id,
          promotion.approved.version,
          promotion.approved.supersedes_id,
          promotion.approved.rights_release_ref,
          promotion.approved.approved_by,
          promotion.approved.approved_at,
          promotion.approved.expires_at,
        ],
      );

      const approvedRow = updatedRes.rows[0]
        ? mapAssetRow(updatedRes.rows[0])
        : promotion.approved;

      return {
        kind: "ok" as const,
        approved: approvedRow,
        superseded_ids: supersededIds,
      };
    });

    if (outcome.kind === "not_found") {
      return NextResponse.json({ error: "Media clip not found" }, { status: 404 });
    }
    if (outcome.kind === "invalid") {
      return NextResponse.json(
        { error: "Approval validation failed", details: outcome.errors },
        { status: 400 },
      );
    }

    return NextResponse.json({
      approved: outcome.approved,
      superseded_ids: outcome.superseded_ids,
    });
  } catch (err) {
    console.error("[api/media/[id]/approve POST]", err);
    return NextResponse.json({ error: "Approval failed" }, { status: 500 });
  }
}
