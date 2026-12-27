import { NextRequest, NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { requireCapability } from "@/lib/capabilities";
import { withTenantContext } from "@/lib/tenant-context";
import { CLOSING_STATUSES, validateWOCompletion } from "@/lib/wo-completion-validation";
import { normalizeWorkOrderStatus } from "@/capabilities/work-order-status";

export const dynamic = "force-dynamic";

const PRIORITY_VALUES = new Set(["low", "medium", "high", "critical"]);

export function rowToWO(r: Record<string, unknown>) {
  const source = String(r.source ?? "");
  const isAutoPM = source === "auto_pm";

  const suggested: string[] = Array.isArray(r.suggested_actions)
    ? (r.suggested_actions as string[])
    : [];
  const safety: string[] = Array.isArray(r.safety_warnings)
    ? (r.safety_warnings as string[])
    : [];

  const desc = String(r.description ?? "");
  const citationMatch = desc.match(/Manual reference: (.+)/);
  const sourceCitation = citationMatch ? citationMatch[1].trim() : null;

  const partsMatch = desc.match(/Parts needed:\n((?:  •[^\n]+\n?)+)/);
  const partsNeeded = partsMatch
    ? partsMatch[1].split("\n").map(l => l.replace(/^\s*•\s*/, "").trim()).filter(Boolean)
    : [];

  const toolsMatch = desc.match(/Tools needed:\n((?:  •[^\n]+\n?)+)/);
  const toolsNeeded = toolsMatch
    ? toolsMatch[1].split("\n").map(l => l.replace(/^\s*•\s*/, "").trim()).filter(Boolean)
    : [];

  const safetyMatch = desc.match(/Safety warnings:\n((?:  •[^\n]+\n?)+)/);
  const safetyReqs = safetyMatch
    ? safetyMatch[1].split("\n").map(l => l.replace(/^\s*•\s*/, "").trim()).filter(Boolean)
    : safety;

  const stepsMatch = desc.match(/Suggested actions:\n((?:  \d+\.[^\n]+\n?)+)/);
  const steps = stepsMatch
    ? stepsMatch[1].split("\n").map(l => l.replace(/^\s*\d+\.\s*/, "").trim()).filter(Boolean)
    : suggested;

  const createdAt = r.created_at ? new Date(String(r.created_at)) : new Date();
  const due = r.updated_at
    ? new Date(String(r.updated_at)).toISOString().slice(0, 10)
    : createdAt.toISOString().slice(0, 10);

  return {
    id: String(r.id),
    work_order_number: String(r.work_order_number ?? ""),
    title: String(r.title ?? "Work Order"),
    description: desc,
    asset: [r.manufacturer, r.model_number].filter(Boolean).join(" ") || "Unknown Asset",
    manufacturer: r.manufacturer ?? null,
    model_number: r.model_number ?? null,
    equipment_id: r.equipment_id ? String(r.equipment_id) : null,
    status: String(r.status ?? "open"),
    priority: String(r.priority ?? "medium"),
    source,
    source_label: isAutoPM ? "Auto-PM" : source === "telegram_text" ? "Telegram" : source,
    is_auto_pm: isAutoPM,
    created_by_agent: r.created_by_agent ? String(r.created_by_agent) : null,
    suggested_actions: steps,
    safety_warnings: safetyReqs,
    parts_needed: partsNeeded,
    tools_needed: toolsNeeded,
    source_citation: sourceCitation,
    due,
    created_at: createdAt.toISOString(),
    tenant_id: r.tenant_id ? String(r.tenant_id) : null,
    atlas_id: r.atlas_id ? String(r.atlas_id) : null,
    cmms_synced_at: r.cmms_synced_at ? new Date(String(r.cmms_synced_at)).toISOString() : null,
    // Closure fields — PATCH persists + RETURNs these, so GET must surface them too,
    // otherwise a completed work order reads back with no resolution / close time (#2375).
    resolution: r.resolution != null ? String(r.resolution) : null,
    fault_description: r.fault_description != null ? String(r.fault_description) : null,
    closed_at: r.closed_at ? new Date(String(r.closed_at)).toISOString() : null,
  };
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }

  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;

  const { id } = await params;

  try {
    const row = await withTenantContext(ctx.tenantId, (c) =>
      c.query(
        `SELECT
          id, work_order_number, source, created_by_agent,
          manufacturer, model_number, equipment_id,
          title, description,
          suggested_actions, safety_warnings,
          status, priority, route_taken,
          resolution, fault_description, closed_at,
          tenant_id, created_at, updated_at,
          atlas_id, cmms_synced_at
        FROM work_orders
        WHERE id = $1 AND tenant_id = $2
        LIMIT 1`,
        [id, ctx.tenantId],
      ).then((r) => r.rows[0] ?? null),
    );

    if (!row) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json({ work_order: rowToWO(row) });
  } catch (err) {
    console.error("[api/work-orders/[id] GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }

  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;
  const denied = requireCapability(ctx, "work_orders.update");
  if (denied) return denied;

  const { id } = await params;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { status: rawStatus, title, fault_description, resolution, priority } = body as {
    status?: unknown;
    title?: string;
    fault_description?: string;
    resolution?: string;
    priority?: unknown;
  };

  // #4731: resolve the status before any query — a value outside the enum is a
  // 400 naming the allowed values, never a cast error reported as a 500.
  let status: string | undefined;
  if (rawStatus !== undefined) {
    const resolved = normalizeWorkOrderStatus(rawStatus);
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error, allowed: resolved.allowed }, { status: 400 });
    }
    status = resolved.status;
  }

  if (priority !== undefined && (typeof priority !== "string" || !PRIORITY_VALUES.has(priority))) {
    return NextResponse.json(
      { error: "Invalid priority", allowed: [...PRIORITY_VALUES] },
      { status: 400 },
    );
  }

  // When closing, validate required fields against current + incoming values.
  if (status && CLOSING_STATUSES.has(status)) {
    const current = await withTenantContext(ctx.tenantId, (c) =>
      c
        .query<{ title: string; description: string | null; fault_description: string | null; resolution: string | null }>(
          `SELECT title, description, fault_description, resolution
           FROM work_orders WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
          [id, ctx.tenantId],
        )
        .then((r) => r.rows[0] ?? null),
    );

    if (!current) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const { valid, missing_fields } = validateWOCompletion({
      title: title ?? current.title,
      description: current.description,
      fault_description: fault_description ?? current.fault_description,
      resolution: resolution ?? current.resolution,
    });

    if (!valid) {
      return NextResponse.json(
        { error: "Cannot close work order — missing required fields", missing_fields },
        { status: 400 },
      );
    }
  }

  // Build the SET clause dynamically.
  const setParts: string[] = ["updated_at = NOW()"];
  const values: unknown[] = [id, ctx.tenantId];

  function param(v: unknown) {
    values.push(v);
    return `$${values.length}`;
  }

  if (status !== undefined) {
    // Cast to text so needs_completion (may not be in enum yet) still works.
    setParts.push(`status = ${param(status)}::text::workorderstatus`);
    if (CLOSING_STATUSES.has(status)) {
      setParts.push("closed_at = NOW()");
    }
  }
  if (title !== undefined) setParts.push(`title = ${param(title)}`);
  if (fault_description !== undefined) setParts.push(`fault_description = ${param(fault_description)}`);
  if (resolution !== undefined) setParts.push(`resolution = ${param(resolution)}`);
  if (priority !== undefined) setParts.push(`priority = ${param(priority)}::prioritylevel`);

  try {
    const updated = await withTenantContext(ctx.tenantId, (c) =>
      c
        .query(
          `UPDATE work_orders
           SET ${setParts.join(", ")}
           WHERE id = $1 AND tenant_id = $2
           RETURNING id, work_order_number, status, resolution, fault_description, closed_at, updated_at`,
          values,
        )
        .then((r) => r.rows[0] ?? null),
    );

    if (!updated) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json({ work_order: updated });
  } catch (err) {
    console.error("[api/work-orders/[id] PATCH]", err);
    return NextResponse.json({ error: "Update failed" }, { status: 500 });
  }
}
