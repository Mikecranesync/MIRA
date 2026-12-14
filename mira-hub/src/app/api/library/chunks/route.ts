import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import pool from "@/lib/db";
import { buildRevokedOemFilter, loadRevokedOemSources } from "@/capabilities/revoked-oem-sources";

export const dynamic = "force-dynamic";

/**
 * GET /api/library/chunks?document_id=<urlsafe-b64>&limit=N&offset=M
 *
 * Returns chunks for a specific source document, plus the fault codes
 * extracted from those chunks (joined through kg_relationships).
 *
 * Tenant scoping: `knowledge_entries` reads use the hybrid-corpus filter
 * `(is_private = false OR tenant_id = $caller)` on the raw owner pool (see
 * /api/library/tree and .claude/rules/knowledge-entries-tenant-scoping.md) —
 * a shared OEM document is readable by every tenant, a private upload only by
 * its owner. Because the raw pool bypasses RLS, the pure-tenant KG tables in
 * the fault-code join carry an explicit `tenant_id = $caller` predicate.
 *
 * `document_id` is the URL-safe base64 of the source_url (encoded by
 * /api/library/documents). We decode and use it as the WHERE filter.
 *
 * Response shape:
 *   {
 *     document: {
 *       sourceUrl: "https://…",
 *       title: "PowerFlex 525 User Manual",
 *       totalChunks: 624,
 *     },
 *     chunks: [
 *       {
 *         id: "uuid",
 *         preview: "first 200 chars",
 *         page: 142,
 *         section: "Chapter 7 — Faults",
 *         sourceType: "manual",
 *         createdAt: "…",
 *       },
 *       …
 *     ],
 *     faultCodes: [
 *       { code: "F004", uns_path: "enterprise.knowledge_base.allen_bradley.powerflex_525.fault_codes.f004" },
 *       …
 *     ],
 *     pagination: { limit, offset, hasMore: true|false },
 *   }
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export async function GET(req: Request) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;

  const url = new URL(req.url);
  const documentId = url.searchParams.get("document_id");
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, Number(url.searchParams.get("limit") ?? DEFAULT_LIMIT) || DEFAULT_LIMIT),
  );
  const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);

  if (!documentId) {
    return NextResponse.json(
      { error: "document_id query param is required" },
      { status: 400 },
    );
  }

  let sourceUrl: string;
  try {
    sourceUrl = decodeDocumentId(documentId);
  } catch {
    return NextResponse.json({ error: "Invalid document_id" }, { status: 400 });
  }

  try {
    const data = await (async () => {
      const revoked = await loadRevokedOemSources(pool);
      const revokedMetaFilter = buildRevokedOemFilter(revoked, "ke", 3);
      const revokedChunksFilter = buildRevokedOemFilter(revoked, "ke", 5);
      const { rows: meta } = await pool.query(
        `SELECT
            ke.metadata->>'title' AS title,
            COUNT(*)::text        AS total_chunks
          FROM knowledge_entries ke
          WHERE (ke.is_private = false OR ke.tenant_id = $1)
            AND ke.source_url = $2
            AND ${revokedMetaFilter.clause}
          GROUP BY ke.metadata->>'title'
          ORDER BY total_chunks DESC NULLS LAST
          LIMIT 1`,
        [ctx.tenantId, sourceUrl, ...revokedMetaFilter.params],
      );
      const { rows: chunks } = await pool.query(
        `SELECT
            ke.id::text,
            LEFT(ke.content, 220) AS preview,
            ke.source_page,
            ke.metadata->>'section' AS section,
            ke.metadata->>'chunk_index' AS chunk_index,
            ke.source_type,
            ke.data_type,
            ke.equipment_entity_id::text,
            ke.created_at
          FROM knowledge_entries ke
          WHERE (ke.is_private = false OR ke.tenant_id = $1)
            AND ke.source_url = $2
            AND ${revokedChunksFilter.clause}
          ORDER BY ke.source_page NULLS LAST, (ke.metadata->>'chunk_index')::int NULLS LAST
          LIMIT $3 OFFSET $4`,
        [ctx.tenantId, sourceUrl, limit, offset, ...revokedChunksFilter.params],
      );
      // Fault codes attached to ANY chunk from this document, deduped.
      // We join through kg_relationships.source_chunk_id (every fault
      // edge cites the chunk that justified it — spec §3.2).
      // kg_relationships / kg_entities are pure-tenant tables: explicit
      // tenant predicates because the raw pool does not apply their RLS.
      const { rows: faults } = await pool.query(
        `SELECT DISTINCT
            fc.id::text AS id,
            fc.name     AS name,
            fc.properties->>'code' AS code,
            fc.uns_path::text AS uns_path
          FROM kg_relationships r
          JOIN kg_entities      fc ON fc.id = r.target_entity
          JOIN knowledge_entries ke ON ke.id = r.source_chunk_id
          WHERE r.tenant_id = $1
            AND fc.tenant_id = $1
            AND r.relation_type = 'has_fault'
            AND (ke.is_private = false OR ke.tenant_id = $1)
            AND ke.source_url = $2
            AND ${revokedMetaFilter.clause}
          ORDER BY code NULLS LAST, name`,
        [ctx.tenantId, sourceUrl, ...revokedMetaFilter.params],
      );
      return { meta, chunks, faults };
    })();

    const totalChunks = Number(data.meta[0]?.total_chunks ?? 0);
    const chunks = data.chunks.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      preview: String(r.preview ?? ""),
      page: r.source_page == null ? null : Number(r.source_page),
      chunkIndex: r.chunk_index == null ? null : Number(r.chunk_index),
      section: (r.section as string | null) ?? null,
      sourceType: (r.source_type as string | null) ?? null,
      docType: (r.data_type as string | null) ?? null,
      equipmentEntityId: (r.equipment_entity_id as string | null) ?? null,
      createdAt: r.created_at,
    }));

    let faultCodes: Array<{ id: string; code: string; name: string; uns_path: string }> = [];
    try {
      faultCodes = data.faults.map((f: Record<string, unknown>) => ({
        id: String(f.id),
        code: String(f.code ?? ""),
        name: String(f.name ?? ""),
        uns_path: String(f.uns_path ?? ""),
      }));
    } catch {
      // KG tables may not exist on a fresh deploy before migrations 006/007.
      faultCodes = [];
    }

    return NextResponse.json({
      document: {
        sourceUrl,
        title: (data.meta[0]?.title as string | null) ?? deriveTitleFromUrl(sourceUrl),
        totalChunks,
      },
      chunks,
      faultCodes,
      pagination: {
        limit,
        offset,
        hasMore: offset + chunks.length < totalChunks,
      },
    });
  } catch (err) {
    console.error("[api/library/chunks]", err);
    return NextResponse.json({ error: "Chunk query failed" }, { status: 500 });
  }
}

function decodeDocumentId(id: string): string {
  const b64 = id.replace(/-/g, "+").replace(/_/g, "/");
  // Pad to a multiple of 4 chars.
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf-8");
}

function deriveTitleFromUrl(url: string): string {
  const base = url.split("?")[0].split("#")[0].replace(/\/+$/, "");
  const last = base.split("/").pop() ?? base;
  return decodeURIComponent(last.replace(/\.(pdf|html?|md|txt)$/i, "")) || base;
}
