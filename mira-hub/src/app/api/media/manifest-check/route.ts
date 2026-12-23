import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import { isUndefinedRelationOrColumn } from "@/lib/machine-memory";
import {
  checkOfflineManifest,
  type ClientManifestEntry,
  type MediaAssetRecord,
} from "@/lib/media-clips/service";

export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MANIFEST_ENTRIES = 500;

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
 * POST /api/media/manifest-check
 *
 * Offline mobile pack SHA-256 and revision revocation check. Returns per-clip
 * `'valid' | 'revoked' | 'superseded' | 'expired' | 'unknown'` plus
 * `must_delete: boolean` and top-level `must_delete_ids` so cached clips are
 * purged immediately when revoked, superseded, expired, or tampered.
 */
export async function POST(req: Request) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOrDemo(req);
  if (ctx instanceof NextResponse) return ctx;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || !Array.isArray(body.entries)) {
    return NextResponse.json(
      { error: "entries array is required" },
      { status: 400 },
    );
  }

  if (body.entries.length > MAX_MANIFEST_ENTRIES) {
    return NextResponse.json(
      { error: `entries exceeds maximum batch size of ${MAX_MANIFEST_ENTRIES}` },
      { status: 400 },
    );
  }

  const entries: ClientManifestEntry[] = [];
  for (let i = 0; i < body.entries.length; i++) {
    const raw = body.entries[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id.trim()) {
      return NextResponse.json(
        { error: `entries[${i}].id must be a non-empty string` },
        { status: 400 },
      );
    }
    entries.push({
      id: raw.id.trim(),
      sha256: typeof raw.sha256 === "string" ? raw.sha256.trim() : "",
      version:
        typeof raw.version === "number" && Number.isInteger(raw.version)
          ? raw.version
          : undefined,
    });
  }

  const now = new Date();
  const validUuids = Array.from(
    new Set(entries.map((e) => e.id).filter((id) => UUID_RE.test(id))),
  );

  try {
    const catalog = await withTenantContext(ctx.tenantId, async (c) => {
      if (validUuids.length === 0) return [] as MediaAssetRecord[];
      try {
        const res = await c.query(
          `SELECT id, tenant_id, asset_id, source_type, title, storage_key,
                  sha256, duration_ms, version, status, supersedes_id,
                  redaction_verified, rights_release_ref, approved_by,
                  approved_at, expires_at, created_by, created_at
             FROM media_assets
            WHERE tenant_id = $1::uuid
              AND (
                id = ANY($2::uuid[])
                OR (
                  status = 'approved'
                  AND asset_id IN (
                    SELECT asset_id
                      FROM media_assets
                     WHERE tenant_id = $1::uuid
                       AND id = ANY($2::uuid[])
                  )
                )
              )`,
          [ctx.tenantId, validUuids],
        );
        return res.rows.map(mapAssetRow);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        console.error(
          "[api/media/manifest-check] media_assets unavailable (126 not applied?)",
          err,
        );
        return [] as MediaAssetRecord[];
      }
    });

    const results = checkOfflineManifest(catalog, entries, now);
    const mustDeleteIds = results.filter((r) => r.must_delete).map((r) => r.id);

    return NextResponse.json({
      checked_at: now.toISOString(),
      results,
      must_delete_ids: mustDeleteIds,
    });
  } catch (err) {
    console.error("[api/media/manifest-check POST]", err);
    return NextResponse.json({ error: "Manifest check failed" }, { status: 500 });
  }
}
