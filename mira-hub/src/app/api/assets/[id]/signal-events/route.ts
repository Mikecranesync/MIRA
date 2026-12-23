import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import { isUndefinedRelationOrColumn } from "@/lib/machine-memory";
import { resolveAssetUnsPath } from "@/lib/asset-uns-path";
import {
  clampWindowMinutes,
  DEFAULT_MAX_AGE_SECONDS,
  evaluateFreshness,
  extractSignalTransitions,
  normalizeSignalEventRow,
  toIsoString,
  type FreshnessStatus,
  type RawSignalEventRow,
} from "@/lib/signal-freshness";

export const dynamic = "force-dynamic";

/**
 * GET /api/assets/[id]/signal-events?window_minutes=15&include_booleans=1
 *
 * Canonical boolean + numeric/string/enum signal event timeline and state
 * transitions for an asset's UNS subtree, with read-time freshness evaluation
 * (#3161 parity), blind-spot `poll_interval_ms` metadata, `source_system`, and
 * `simulated` provenance.
 */
const DEFAULT_WINDOW_MINUTES = 15;
const MAX_ROWS = 3000;

function parseIncludeBooleans(raw: string | null): boolean {
  if (raw === null || raw === "") return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "false");
}

function positiveNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function propsRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export interface TagFreshnessSummary {
  tag_path: string;
  freshness_status: FreshnessStatus;
  quality: string;
  last_seen_at: string | null;
  max_age_seconds: number;
  poll_interval_ms: number | null;
  source_system: string;
  simulated: boolean;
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
  const windowMinutes = clampWindowMinutes(
    url.searchParams.get("window_minutes"),
    DEFAULT_WINDOW_MINUTES,
  );
  const includeBooleans = parseIncludeBooleans(
    url.searchParams.get("include_booleans"),
  );
  const now = new Date();

  try {
    const result = await withTenantContext(ctx.tenantId, async (c) => {
      const unsPath = await resolveAssetUnsPath(c, ctx.tenantId, id);
      if (!unsPath) {
        return {
          asset_id: id,
          uns_path: null,
          window_minutes: windowMinutes,
          include_booleans: includeBooleans,
          events: [],
          transitions: [],
          tag_freshness: {} as Record<string, TagFreshnessSummary>,
        };
      }

      const valueTypeFilter = includeBooleans
        ? "AND value_type IN ('bool', 'int', 'float', 'string', 'enum')"
        : "AND value_type IN ('int', 'float', 'string', 'enum')";

      let eventRows: Array<Record<string, unknown>> = [];
      try {
        eventRows = await c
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
                ${valueTypeFilter}
                AND value IS NOT NULL
                AND ingested_at > NOW() - interval '${windowMinutes} minutes'
              ORDER BY ingested_at ASC
              LIMIT ${MAX_ROWS}`,
            [ctx.tenantId, unsPath],
          )
          .then((r) => r.rows);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        console.error(
          "[api/signal-events] tag_events unavailable (033 not applied?)",
          err,
        );
        eventRows = [];
      }

      let cacheRows: Array<Record<string, unknown>> = [];
      try {
        cacheRows = await c
          .query(
            `SELECT plc_tag,
                    latest_quality,
                    last_seen_at,
                    simulated,
                    source_system,
                    expected_freshness_seconds,
                    properties
               FROM live_signal_cache
              WHERE tenant_id = $1::uuid
                AND uns_path IS NOT NULL
                AND uns_path <@ $2::ltree
              ORDER BY plc_tag`,
            [ctx.tenantId, unsPath],
          )
          .then((r) => r.rows);
      } catch (err) {
        if (!isUndefinedRelationOrColumn(err)) throw err;
        console.error(
          "[api/signal-events] live_signal_cache unavailable (020/036 not applied?)",
          err,
        );
        cacheRows = [];
      }

      const tagFreshness: Record<string, TagFreshnessSummary> = {};
      for (const row of cacheRows) {
        const tag = String(row.plc_tag);
        const props = propsRecord(row.properties);
        const maxAgeSeconds =
          positiveNum(row.expected_freshness_seconds) ?? DEFAULT_MAX_AGE_SECONDS;
        const quality =
          typeof row.latest_quality === "string" && row.latest_quality.trim() !== ""
            ? row.latest_quality.trim().toLowerCase()
            : "good";
        const simulated = Boolean(row.simulated);
        const lastSeenIso = toIsoString(row.last_seen_at as Date | string | number | null);
        const freshnessStatus = evaluateFreshness({
          quality,
          lastSeenAt: lastSeenIso,
          simulated,
          now,
          maxAgeSeconds,
        });
        tagFreshness[tag] = {
          tag_path: tag,
          freshness_status: freshnessStatus,
          quality,
          last_seen_at: lastSeenIso,
          max_age_seconds: maxAgeSeconds,
          poll_interval_ms: positiveNum(
            props.poll_interval_ms ?? props.pollIntervalMs,
          ),
          source_system:
            typeof row.source_system === "string" && row.source_system.trim() !== ""
              ? row.source_system.trim()
              : "unknown",
          simulated,
        };
      }

      const events = eventRows.map((raw) => {
        const tag = String(raw.tag_path);
        const cached = tagFreshness[tag];
        const normalized = normalizeSignalEventRow(
          {
            ...(raw as unknown as RawSignalEventRow),
            poll_interval_ms:
              (raw as Record<string, unknown>).poll_interval_ms as
                | number
                | string
                | null
                | undefined ?? cached?.poll_interval_ms,
            expected_freshness_seconds: cached?.max_age_seconds,
          },
          { now, maxAgeSeconds: cached?.max_age_seconds ?? DEFAULT_MAX_AGE_SECONDS },
        );
        return normalized;
      });

      // Backfill tag_freshness for any tags present in tag_events but absent
      // from live_signal_cache (using their newest event in the window).
      for (const ev of events) {
        if (!tagFreshness[ev.tag_path]) {
          tagFreshness[ev.tag_path] = {
            tag_path: ev.tag_path,
            freshness_status: ev.freshness_status,
            quality: ev.quality,
            last_seen_at: ev.ingested_at,
            max_age_seconds: DEFAULT_MAX_AGE_SECONDS,
            poll_interval_ms: ev.poll_interval_ms,
            source_system: ev.source_system,
            simulated: ev.simulated,
          };
        } else if (
          tagFreshness[ev.tag_path].poll_interval_ms === null &&
          ev.poll_interval_ms !== null
        ) {
          tagFreshness[ev.tag_path].poll_interval_ms = ev.poll_interval_ms;
        }
      }

      const transitions = extractSignalTransitions(events);

      return {
        asset_id: id,
        uns_path: unsPath,
        window_minutes: windowMinutes,
        include_booleans: includeBooleans,
        events,
        transitions,
        tag_freshness: tagFreshness,
      };
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error("[api/assets/[id]/signal-events GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}
