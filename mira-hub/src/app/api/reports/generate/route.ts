import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { sessionOr401 } from "@/lib/session";
import { requireCapability } from "@/lib/capabilities";
import { planCapabilityOr403 } from "@/capabilities/plan-entitlements";
import { withTenantContext } from "@/lib/tenant-context";
import { canonicalProviders, requestDialectFields } from "@/lib/inference/canonical-cascade";
import { billableTokens, boundInputTokens, reserveOpenAiAttempt } from "@/capabilities/openai-run-budget";

export const dynamic = "force-dynamic";

async function callLLM(prompt: string): Promise<string> {
  // The canonical cascade (OpenAI → Groq → Cerebras → Together), sourced from
  // the ONE canonical definition (@/lib/inference/canonical-cascade) so this
  // route cannot drift from root CLAUDE.md Hard Constraint #2. Gemini was
  // removed 2026-09-08 (#3688) — it is a PRD §4 violation, never reintroduce.
  // The provider's request dialect comes from requestDialectFields (Codex F1
  // on #4349); the loop re-adds gpt-oss reasoning_effort inline.
  for (const p of canonicalProviders()) {
    if (!p.key) continue;
    // Per-run OpenAI spend hard stop (#4355): hold before the fetch; refused at
    // the cap → next provider. Every exit below decides the hold.
    const messages = [{ role: "user", content: prompt }];
    const inputBound = boundInputTokens(messages);
    const gate = reserveOpenAiAttempt(p.name, "report-generate", inputBound, 500, p.model);
    if (!gate.ok) continue;
    const reservation = gate.reservation;
    try {
      const res = await fetch(p.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.key}` },
        body: JSON.stringify({
          model: p.model,
          messages,
          // compat → max_tokens 500 + temperature 0.4; OpenAI gpt-5 →
          // max_completion_tokens 500, no temperature (HTTP 400 otherwise).
          ...requestDialectFields(p, 500, 0.4),
          // gpt-oss spends completion tokens on reasoning; low effort keeps
          // the report inside the 500-token cap.
          ...(p.model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        reservation?.release(); // a rejection ran nothing billable
        continue;
      }
      const data = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: unknown;
      } | null;
      // Served: book billable usage (unknown counts book the bound / cap).
      if (data && typeof data === "object") reservation?.settle(...billableTokens(data.usage, inputBound, 500));
      const text = data?.choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } catch {
      // cascade to next provider
    } finally {
      reservation?.settle(inputBound, 500); // any undecided exit books the worst case (idempotent)
    }
  }
  throw new Error("All LLM providers failed");
}

interface WorkOrderRow {
  id: string;
  work_order_number: string;
  equipment_id: string | null;
  manufacturer: string | null;
  model_number: string | null;
  status: string;
  priority: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  source: string;
  title: string;
  description: string;
  tenant_id: string;
}

async function computeStats(tenantId: string) {
  const wos = await withTenantContext(tenantId, async (client) => {
    const { rows } = await client.query<WorkOrderRow>(
      `SELECT
        id, work_order_number, equipment_id,
        manufacturer, model_number,
        status, priority, created_at, updated_at, closed_at,
        source, title, description, tenant_id
      FROM work_orders
      WHERE tenant_id = $1
      ORDER BY created_at DESC
      LIMIT 500`,
      [tenantId],
    );
    return rows;
  });

  const byStatus = wos.reduce<Record<string, number>>((acc, w) => {
    acc[w.status] = (acc[w.status] ?? 0) + 1;
    return acc;
  }, {});

  // Compute MTTR from real closed_at/created_at timestamps (in hours)
  const completed = wos.filter((w) => w.status === "completed" && w.closed_at);
  let mttr = 0;
  if (completed.length > 0) {
    const durations = completed.map((w) => {
      const created = new Date(w.created_at).getTime();
      const closed = new Date(w.closed_at!).getTime();
      return (closed - created) / (1000 * 60 * 60); // Convert to hours
    });
    mttr = durations.reduce((a, b) => a + b, 0) / durations.length;
  }

  // Count by asset (using manufacturer + model as the asset key)
  const assetFreq: Record<string, { count: number; equipmentId: string | null }> = {};
  for (const w of wos) {
    const assetKey = [w.manufacturer, w.model_number].filter(Boolean).join(" ") || "Unknown";
    if (!assetFreq[assetKey]) {
      assetFreq[assetKey] = { count: 0, equipmentId: w.equipment_id };
    }
    assetFreq[assetKey].count += 1;
  }

  const topAssetEntry = Object.entries(assetFreq).sort((a, b) => b[1].count - a[1].count)[0];
  const topProblemAsset = topAssetEntry ? topAssetEntry[0] : "none";
  const topProblemAssetWOs = topAssetEntry ? topAssetEntry[1].count : 0;

  // Count critical/high priority work orders
  const critical = wos.filter((w) => w.priority === "critical").length;
  const emergency = wos.filter((w) => w.priority === "emergency").length;

  return {
    total: wos.length,
    open: byStatus.open ?? 0,
    inprogress: byStatus.in_progress ?? 0,
    overdue: byStatus.overdue ?? 0,
    completed: byStatus.completed ?? 0,
    scheduled: byStatus.scheduled ?? 0,
    mttrHours: Math.round(mttr * 10) / 10,
    topProblemAsset,
    topProblemAssetWOs,
    criticalWOs: critical,
    emergencyWOs: emergency,
  };
}

export async function POST() {
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;
  const denied = requireCapability(ctx, "reports.generate");
  if (denied) return denied;
  const planDenied = planCapabilityOr403(ctx, "canExportShiftReports");
  if (planDenied) return planDenied;

  const stats = await computeStats(ctx.tenantId);

  let assetCount = 0;
  let criticalAssets = 0;
  if (process.env.NEON_DATABASE_URL) {
    try {
      const { rows } = await pool.query(
        `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE criticality = 'critical') AS crit
         FROM cmms_equipment WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      assetCount = parseInt(rows[0]?.total ?? "0", 10);
      criticalAssets = parseInt(rows[0]?.crit ?? "0", 10);
    } catch {
      // non-fatal — continue with WO stats only
    }
  }

  const prompt = `You are a maintenance intelligence assistant. Write a concise 3-paragraph executive report (under 200 words total) based on these maintenance KPIs. Use plain, professional language. Do not use markdown headers or bullet points — just flowing paragraphs.

CRITICAL INSTRUCTION: Base the report ONLY on the data provided below. Do NOT invent, assume, or reference any asset, work order, or statistic not present in this data. If a field says 'none' or counts are zero, report insufficient activity rather than inventing details.

Work Order Summary:
- Total WOs: ${stats.total} (${stats.open} open, ${stats.inprogress} in progress, ${stats.overdue} overdue, ${stats.completed} completed, ${stats.scheduled} scheduled)
- Critical WOs: ${stats.criticalWOs}, Emergency WOs: ${stats.emergencyWOs}
- Mean Time to Repair (MTTR): ${stats.mttrHours > 0 ? stats.mttrHours + "h" : "no completed work orders"}
- Top problem asset: ${stats.topProblemAsset}${stats.topProblemAssetWOs > 0 ? ` (${stats.topProblemAssetWOs} work orders)` : " (no work orders on record)"}
${assetCount > 0 ? `- Registered assets: ${assetCount} (${criticalAssets} rated critical)` : ""}

Paragraph 1: Overall maintenance health and WO status. Paragraph 2: Key risks or trends (overdue items, critical assets, emergency events). Paragraph 3: One or two recommended actions for the next 7 days.`;

  let narrative: string;
  try {
    narrative = await callLLM(prompt);
  } catch {
    return NextResponse.json({ error: "LLM unavailable — no providers configured or all failed" }, { status: 503 });
  }

  return NextResponse.json({
    narrative,
    stats: { ...stats, assetCount, criticalAssets },
    generatedAt: new Date().toISOString(),
  });
}
