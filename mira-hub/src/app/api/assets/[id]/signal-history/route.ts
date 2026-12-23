import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import { isUndefinedRelationOrColumn } from "@/lib/machine-memory";
import { resolveAssetUnsPath } from "@/lib/asset-uns-path";
import { formatTagValue } from "@/lib/gs10-display";
import {
  clampWindowMinutes,
  normalizeSignalEventRow,
  type NormalizedSignalEvent,
  type RawSignalEventRow,
} from "@/lib/signal-freshness";

export const dynamic = "force-dynamic";

/**
 * GET /api/assets/[id]/signal-history
 *
 * Recent numeric tag history for the asset's UNS subtree — feeds the Machine
 * Memory card's per-tag sparklines. Read-only, default last 5 minutes
 * (opt-in `?window_minutes=N`, clamped 1..1440), downsampled to ≤ MAX_POINTS
 * per tag, values scaled to engineering units (gs10-display).
 * Opt-in `?include_booleans=1` additionally returns normalized `boolean_events`
 * alongside `series` without changing the default response shape.
 * Time axis is ingested_at (server receipt) — the client event_timestamp
 * freezes under Ignition report-by-exception (see #2429 / the historian fix).
 */
const WINDOW_MINUTES = 5;
const MAX_POINTS = 60;
const MAX_ROWS = 3000;

function parseOptInBool(raw: string | null): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true";
}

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
  const includeBooleans = parseOptInBool(url.searchParams.get("include_booleans"));
  const windowMinutes = clampWindowMinutes(
    url.searchParams.get("window_minutes"),
    WINDOW_MINUTES,
  );
  const now = new Date();

  try {
    const result = await withTenantContext(ctx.tenantId, async (c) => {
      // Same kg_entities asset→uns_path bridge as the machine-memory route.
      const unsPath = await resolveAssetUnsPath(c, ctx.tenantId, id);

      if (!unsPath) {
        return includeBooleans
          ? { uns_path: null, series: {}, boolean_events: [] as NormalizedSignalEvent[] }
          : { uns_path: null, series: {} };
      }

      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = await c
          .query(
            `SELECT tag_path,
                    extract(epoch FROM ingested_at) AS t,
                    value::float8 AS v
               FROM tag_events
              WHERE tenant_id = $1::uuid
                AND uns_path IS NOT NULL
                AND uns_path <@ $2::ltree
                AND value_type IN ('int', 'float')
                AND value IS NOT NULL
                AND ingested_at > NOW() - interval '${windowMinutes} minutes'
              ORDER BY tag_path, ingested_at ASC
              LIMIT ${MAX_ROWS}`,
            [ctx.tenantId, unsPath],
          )
          .then((r) => r.rows);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        console.error("[api/signal-history] tag_events unavailable (033 not applied?)", err);
        return includeBooleans
          ? { uns_path: unsPath, series: {}, boolean_events: [] as NormalizedSignalEvent[] }
          : { uns_path: unsPath, series: {} };
      }

      // Group per tag, scale to engineering units, downsample to MAX_POINTS.
      const byTag = new Map<string, Array<{ t: number; v: number }>>();
      for (const row of rows) {
        const tag = String(row.tag_path);
        const v = Number(row.v);
        if (!Number.isFinite(v)) continue;
        const scaled = formatTagValue(tag, v).numeric;
        if (scaled === null) continue;
        let arr = byTag.get(tag);
        if (!arr) {
          arr = [];
          byTag.set(tag, arr);
        }
        arr.push({ t: Number(row.t), v: scaled });
      }
      const series: Record<string, Array<{ t: number; v: number }>> = {};
      for (const [tag, points] of byTag) {
        if (points.length <= MAX_POINTS) {
          series[tag] = points;
          continue;
        }
        const step = points.length / MAX_POINTS;
        const sampled: Array<{ t: number; v: number }> = [];
        for (let i = 0; i < MAX_POINTS; i++) {
          sampled.push(points[Math.floor(i * step)]);
        }
        sampled[sampled.length - 1] = points[points.length - 1]; // keep the freshest point
        series[tag] = sampled;
      }

      if (!includeBooleans) {
        return { uns_path: unsPath, series };
      }

      let boolRows: Array<Record<string, unknown>> = [];
      try {
        boolRows = await c
          .query(
            `SELECT event_id,
                    tag_path,
                    uns_path::text AS uns_path,
                    value,
                    value_type,
                    quality,
                    source_system,
                    simulated,
                    event_timestamp,
                    ingested_at,
                    metadata
               FROM tag_events
              WHERE tenant_id = $1::uuid
                AND uns_path IS NOT NULL
                AND uns_path <@ $2::ltree
                AND value_type = 'bool'
                AND value IS NOT NULL
                AND ingested_at > NOW() - interval '${windowMinutes} minutes'
              ORDER BY ingested_at ASC
              LIMIT ${MAX_ROWS}`,
            [ctx.tenantId, unsPath],
          )
          .then((r) => r.rows);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        boolRows = [];
      }

      const booleanEvents = boolRows.map((row) =>
        normalizeSignalEventRow(row as unknown as RawSignalEventRow, { now }),
      );

      return { uns_path: unsPath, series, boolean_events: booleanEvents };
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error("[api/assets/[id]/signal-history GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}
