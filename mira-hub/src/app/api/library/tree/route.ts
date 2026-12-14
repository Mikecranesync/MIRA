import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import pool from "@/lib/db";
import { buildRevokedOemFilter, loadRevokedOemSources } from "@/capabilities/revoked-oem-sources";

export const dynamic = "force-dynamic";

/**
 * GET /api/library/tree
 *
 * Returns the KB library tree grouped by manufacturer → model → source.
 * Reads `knowledge_entries` (the real 74K-row vector store, not the
 * empty kb_chunks stub).
 *
 * Tenant scoping — the hybrid-corpus law
 * (.claude/rules/knowledge-entries-tenant-scoping.md): `knowledge_entries`
 * mixes the shared OEM corpus (`is_private = false`, system tenant) with each
 * tenant's private uploads (`is_private = true`). The read filter is
 * `(is_private = false OR tenant_id = $caller)` on the RAW owner pool —
 * `withTenantContext`'s RLS policy is pure `tenant_id = app.tenant_id`, which
 * hides every OEM row (the #1761 bug this route shipped with: a customer's
 * library showed only their own uploads, never the 83K-row OEM corpus).
 *
 * Response shape:
 *   {
 *     totalChunks: 74714,
 *     totalManufacturers: 12,
 *     manufacturers: [
 *       {
 *         name: "Allen-Bradley",
 *         chunkCount: 32584,
 *         modelCount: 47,
 *         models: [
 *           {
 *             name: "PowerFlex 525",
 *             chunkCount: 1842,
 *             documentCount: 3,
 *             sources: [
 *               { url: "https://…", title: "User Manual v3", chunkCount: 624, sourceType: "manual" },
 *               …
 *             ],
 *           },
 *           …
 *         ],
 *       },
 *       …
 *     ],
 *   }
 *
 * Library page Phase 4 — UNS+KG unification spec.
 */

type SourceRow = {
  manufacturer: string | null;
  model_number: string | null;
  source_url: string | null;
  source_type: string | null;
  title: string | null;
  chunk_count: string;
};

export async function GET() {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;

  try {
    const data = await (async () => {
      const revoked = await loadRevokedOemSources(pool);
      const revokedFilter = buildRevokedOemFilter(revoked, "ke", 2);
      const queryParams = [ctx.tenantId, ...revokedFilter.params];
      // Pull every (manufacturer, model, source_url, title) bucket once
      // and shape it client-side. With ~74K rows and roughly hundreds of
      // distinct sources, this is well under 1 round-trip's worth of
      // payload — and it lets the tree render without N+1 follow-ups.
      const { rows: sources } = await pool.query(
        `SELECT
            COALESCE(NULLIF(TRIM(ke.manufacturer), ''), '__unknown__') AS manufacturer,
            COALESCE(NULLIF(TRIM(ke.model_number), ''), '__unknown__') AS model_number,
            ke.source_url,
            ke.source_type,
            ke.metadata->>'title' AS title,
            COUNT(*)::text AS chunk_count
          FROM knowledge_entries ke
          WHERE (ke.is_private = false OR ke.tenant_id = $1)
            AND ${revokedFilter.clause}
          GROUP BY ke.manufacturer, ke.model_number, ke.source_url, ke.source_type, ke.metadata->>'title'
          ORDER BY chunk_count DESC NULLS LAST`,
        queryParams,
      );
      const { rows: totals } = await pool.query(
        `SELECT COUNT(*)::text AS total_chunks FROM knowledge_entries ke
          WHERE (ke.is_private = false OR ke.tenant_id = $1)
            AND ${revokedFilter.clause}`,
        queryParams,
      );
      return { sources: sources as SourceRow[], totalChunks: Number(totals[0]?.total_chunks ?? 0) };
    })();

    // Shape: manufacturer → model → source
    const mfrMap = new Map<
      string,
      Map<
        string,
        Array<{
          source_url: string | null;
          source_type: string | null;
          title: string | null;
          chunk_count: number;
        }>
      >
    >();

    for (const row of data.sources) {
      const mfr = (row.manufacturer === "__unknown__" ? "Unknown manufacturer" : row.manufacturer)!;
      const model = (row.model_number === "__unknown__" ? "Unspecified model" : row.model_number)!;
      const count = Number(row.chunk_count);

      if (!mfrMap.has(mfr)) mfrMap.set(mfr, new Map());
      const modelMap = mfrMap.get(mfr)!;
      if (!modelMap.has(model)) modelMap.set(model, []);
      modelMap.get(model)!.push({
        source_url: row.source_url,
        source_type: row.source_type,
        title: row.title,
        chunk_count: count,
      });
    }

    const manufacturers = Array.from(mfrMap.entries())
      .map(([name, modelMap]) => {
        const models = Array.from(modelMap.entries())
          .map(([modelName, sources]) => {
            const chunkCount = sources.reduce((s, x) => s + x.chunk_count, 0);
            return {
              name: modelName,
              chunkCount,
              documentCount: sources.length,
              sources: sources
                .map((s) => ({
                  url: s.source_url,
                  title: s.title ?? deriveTitleFromUrl(s.source_url),
                  chunkCount: s.chunk_count,
                  sourceType: s.source_type ?? "unknown",
                }))
                .sort((a, b) => b.chunkCount - a.chunkCount),
            };
          })
          .sort((a, b) => b.chunkCount - a.chunkCount);

        const chunkCount = models.reduce((s, m) => s + m.chunkCount, 0);
        return { name, chunkCount, modelCount: models.length, models };
      })
      .sort((a, b) => b.chunkCount - a.chunkCount);

    return NextResponse.json({
      totalChunks: data.totalChunks,
      totalManufacturers: manufacturers.length,
      manufacturers,
    });
  } catch (err) {
    console.error("[api/library/tree]", err);
    return NextResponse.json({ error: "Tree query failed" }, { status: 500 });
  }
}

function deriveTitleFromUrl(url: string | null): string {
  if (!url) return "Untitled document";
  // Strip query string, take last path segment, strip extension.
  const base = url.split("?")[0].split("#")[0].replace(/\/+$/, "");
  const last = base.split("/").pop() ?? base;
  return decodeURIComponent(last.replace(/\.(pdf|html?|md|txt)$/i, "")) || base;
}
