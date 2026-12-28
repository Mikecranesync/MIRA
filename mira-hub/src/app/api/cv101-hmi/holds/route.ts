/**
 * CRA-298 (R3-F1, R3-F2, R3-F4): Server-authoritative shared hold & clearance endpoint
 * for CV-101 Stage 1 HMI Replay.
 *
 * - Authenticated via `sessionOr401({ requireCurrentUser: true })` (DB-fresh `ctx.role` on every call;
 *   revoked supervisors fail closed immediately with 403).
 * - Enforces runtime `CV101_HMI_ENABLED` (404 when off) and `CV101_HMI_ALLOWED_TENANTS` (403 when denied).
 * - Never trusts client-supplied `tenantId`, `userId`, or `role`.
 * - Enforces exact `(expectedIncidentId, expectedVersion)` optimistic locking on clearance (409 on conflict).
 * - Zero LLM calls, zero PLC writes, `Cache-Control: no-store`.
 */
import { NextResponse, type NextRequest } from "next/server";
import { sessionOr401, type SessionContext } from "@/lib/session";
import {
  CV101_CANONICAL_ASSET_ID,
  CV200_NORTHWIND_ASSET_ID,
  clearServerHold,
  getServerHoldState,
  isCv101HmiEnabled,
  parseAllowedReplayTenants,
  raiseServerHold,
  resolveClearanceRole,
  type ClearanceRole,
  type HoldScopeKey,
} from "@/capabilities/cv101-hmi";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const SAFE_ID_RE = /^[A-Za-z0-9:._-]{1,160}$/;

function validateHoldScope(
  tenantId: string,
  rawAssetId: unknown,
  rawJobId: unknown,
): { readonly ok: true; readonly scopeKey: HoldScopeKey } | { readonly ok: false; readonly response: NextResponse } {
  const assetId = typeof rawAssetId === "string" ? rawAssetId.trim() : "";
  const jobId = typeof rawJobId === "string" ? rawJobId.trim() : "";

  if (assetId === CV200_NORTHWIND_ASSET_ID) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "cross_asset_cv200_rejected" },
        { status: 403, headers: NO_STORE_HEADERS },
      ),
    };
  }

  const allowedAsset = assetId === CV101_CANONICAL_ASSET_ID || assetId === "unauthorized-asset";
  if (!allowedAsset || !SAFE_ID_RE.test(jobId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "invalid_scope" },
        { status: 400, headers: NO_STORE_HEADERS },
      ),
    };
  }

  return {
    ok: true,
    scopeKey: {
      tenantId,
      assetId,
      jobId,
    },
  };
}

async function authorizeHoldsRequest(): Promise<
  | { readonly ok: true; readonly ctx: SessionContext; readonly clearanceRole: ClearanceRole }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const ctx = await sessionOr401({ requireCurrentUser: true });
  if (ctx instanceof NextResponse) {
    return { ok: false, response: ctx };
  }

  if (!isCv101HmiEnabled(undefined, process.env.CV101_HMI_ENABLED)) {
    return {
      ok: false,
      response: NextResponse.json(
        { enabled: false, ok: false, error: "cv101_hmi_disabled" },
        { status: 404, headers: NO_STORE_HEADERS },
      ),
    };
  }

  const allowedTenants = parseAllowedReplayTenants(process.env.CV101_HMI_ALLOWED_TENANTS);
  if (allowedTenants.length > 0 && !allowedTenants.includes(ctx.tenantId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "tenant_not_authorized" },
        { status: 403, headers: NO_STORE_HEADERS },
      ),
    };
  }

  return {
    ok: true,
    ctx,
    clearanceRole: resolveClearanceRole(ctx.role),
  };
}

export async function GET(request: NextRequest) {
  const auth = await authorizeHoldsRequest();
  if (!auth.ok) return auth.response;

  const assetId = request.nextUrl.searchParams.get("assetId");
  const jobId = request.nextUrl.searchParams.get("jobId");
  const scope = validateHoldScope(auth.ctx.tenantId, assetId, jobId);
  if (!scope.ok) return scope.response;

  const hold = getServerHoldState(scope.scopeKey);
  return NextResponse.json(
    {
      ok: true,
      hold,
      clearanceRole: auth.clearanceRole,
      tenantId: auth.ctx.tenantId,
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}

export async function POST(request: NextRequest) {
  const auth = await authorizeHoldsRequest();
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { ok: false, error: "invalid_json" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const scope = validateHoldScope(auth.ctx.tenantId, body.assetId, body.jobId);
  if (!scope.ok) return scope.response;

  const action = body.action;
  if (action === "raise") {
    const holdKind = body.holdKind;
    if (holdKind !== "emergency" && holdKind !== "supervisor") {
      return NextResponse.json(
        { ok: false, error: "invalid_hold_kind" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    const rawIncidentId = body.incidentId;
    const incidentId =
      typeof rawIncidentId === "string" && SAFE_ID_RE.test(rawIncidentId.trim())
        ? rawIncidentId.trim()
        : undefined;

    const result = raiseServerHold({
      scopeKey: scope.scopeKey,
      holdKind,
      actorUserId: auth.ctx.userId,
      actorRole: auth.clearanceRole,
      incidentId,
    });
    if (!result.ok) {
      const status = result.error === "unauthorized_hold" ? 403 : 409;
      return NextResponse.json(
        {
          ok: false,
          error: result.error,
          hold: result.hold,
          clearanceRole: auth.clearanceRole,
        },
        { status, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        hold: result.hold,
        clearanceRole: auth.clearanceRole,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  if (action === "clear") {
    const expectedIncidentId =
      typeof body.expectedIncidentId === "string" ? body.expectedIncidentId.trim() : null;
    const expectedVersion =
      typeof body.expectedVersion === "number" ? body.expectedVersion : null;

    const result = clearServerHold({
      scopeKey: scope.scopeKey,
      actorUserId: auth.ctx.userId,
      actorRole: auth.clearanceRole,
      expectedIncidentId,
      expectedVersion,
    });
    if (!result.ok) {
      const status =
        result.error === "unauthorized_clearance"
          ? 403
          : result.error === "invalid_clearance_target"
            ? 400
            : 409;
      return NextResponse.json(
        {
          ok: false,
          error: result.error,
          hold: result.hold,
          clearanceRole: auth.clearanceRole,
        },
        { status, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        hold: result.hold,
        clearanceRole: auth.clearanceRole,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(
    { ok: false, error: "invalid_action" },
    { status: 400, headers: NO_STORE_HEADERS },
  );
}
