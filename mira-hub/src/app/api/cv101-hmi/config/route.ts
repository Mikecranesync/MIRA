/**
 * CRA-298 (R2-F6): Runtime server-controlled feature flag, tenant allowlist, and
 * DB-fresh clearance role endpoint for CV-101 Stage 1 HMI Replay.
 *
 * Off by default (`CV101_HMI_ENABLED` unset / not `"1"` / `"true"` -> 404 with
 * `Cache-Control: no-store`). Toggling `CV101_HMI_ENABLED` in the runtime environment
 * activates or kills the feature without rebuilding the Hub Docker image.
 *
 * Read-only, zero DB writes, zero LLM calls, authenticated via `sessionOr401`.
 */
import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import {
  isCv101HmiEnabled,
  parseAllowedReplayTenants,
  resolveClearanceRole,
} from "@/capabilities/cv101-hmi";

export const dynamic = "force-dynamic";

export async function GET() {
  const ctx = await sessionOr401({ requireCurrentUser: true });
  if (ctx instanceof NextResponse) return ctx;

  const headers = { "Cache-Control": "no-store" };
  if (!isCv101HmiEnabled(undefined, process.env.CV101_HMI_ENABLED)) {
    return NextResponse.json(
      { enabled: false, error: "cv101_hmi_disabled" },
      { status: 404, headers },
    );
  }

  const allowedTenants = parseAllowedReplayTenants(process.env.CV101_HMI_ALLOWED_TENANTS);
  const tenantAuthorized =
    allowedTenants.length === 0 || allowedTenants.includes(ctx.tenantId);

  return NextResponse.json(
    {
      enabled: true,
      tenantId: ctx.tenantId,
      tenantAuthorized,
      clearanceRole: resolveClearanceRole(ctx.role),
    },
    { status: 200, headers },
  );
}
