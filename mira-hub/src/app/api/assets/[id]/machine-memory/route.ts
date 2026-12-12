import { NextResponse } from "next/server";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";
import { buildMachineMemoryResponse } from "@/lib/machine-memory-response";
import { resolveAssetUnsPath } from "@/lib/asset-uns-path";
import { classifyTagFreshness } from "@/lib/command-center-freshness";
import { formatTagValue } from "@/lib/gs10-display";
import { fetchLiveSignals, type LiveSignalRow, type MachineMemoryClient } from "@/lib/machine-memory";

export const dynamic = "force-dynamic";

// CV-101's approved GS10 tag pair. Frequency and commanded speed have
// different meanings and must never substitute for measured shaft RPM.
const TORQUE_TAG = "[default]MIRA_IOCheck/VFD/vfd_torque";
const SPEED_TAG = "[default]MIRA_IOCheck/VFD/vfd_motor_rpm";
const TREND_FRESHNESS_SECONDS = 5;

function trendReading(row: LiveSignalRow | undefined, now: number) {
  if (row?.latest_quality !== "good" || row.simulated !== false || !row.last_seen_at) return null;
  const at = new Date(row.last_seen_at).getTime();
  if (at > now || now - at > TREND_FRESHNESS_SECONDS * 1000 || classifyTagFreshness(row, now) !== "live") {
    return null;
  }
  const value = formatTagValue(row.plc_tag, row.last_value_numeric).numeric;
  return value === null ? null : { at, value };
}

async function readTrendSample(client: MachineMemoryClient, tenantId: string, id: string) {
  const unsPath = await resolveAssetUnsPath(client, tenantId, id);
  if (!unsPath) return null;
  const tags = await fetchLiveSignals(client, tenantId, unsPath, [TORQUE_TAG, SPEED_TAG]);
  const now = Date.now();
  const torque = trendReading(tags.find((tag) => tag.plc_tag === TORQUE_TAG), now);
  const speed = trendReading(tags.find((tag) => tag.plc_tag === SPEED_TAG), now);
  if (!torque || !speed) return null;
  // The GS10 reports reverse RPM as a signed 16-bit register carried in a PLC WORD.
  const rpm = speed.value >= 0x8000 && speed.value <= 0xffff ? speed.value - 0x10000 : speed.value;
  return {
    at: new Date(Math.min(torque.at, speed.at)).toISOString(),
    torquePct: torque.value,
    speedRpm: rpm,
  };
}

/**
 * GET /api/assets/[id]/machine-memory
 *
 * The minimal Hub surface for persisted machine memory (docs/discovery/
 * 2026-07-03-machine-memory-buildout.md D7): the latest machine run, the
 * latest state window, and the latest diffs/anomalies (with next-check +
 * evidence pointers) for one asset. Read-only.
 *
 * Empty state is first-class — most assets have no machine_run/window/diff
 * rows yet, and that is not an error.
 *
 * The response assembly lives in `@/lib/machine-memory-response`
 * (buildMachineMemoryResponse), shared with the SSE push route
 * (`./stream/route.ts`) so both surfaces return the byte-identical shape.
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

  try {
    if (new URL(req.url).searchParams.get("view") === "live-trend") {
      const sample = await withTenantContext(ctx.tenantId, (c) => readTrendSample(c, ctx.tenantId, id));
      return NextResponse.json({ sample }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const result = await withTenantContext(ctx.tenantId, (c) =>
      buildMachineMemoryResponse(c, ctx.tenantId, id),
    );
    return NextResponse.json(result);
  } catch (err) {
    console.error("[api/assets/[id]/machine-memory GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}
