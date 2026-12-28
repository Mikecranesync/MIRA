import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockSessionOr401 = vi.fn();

vi.mock("@/lib/session", () => ({
  sessionOr401: (...args: unknown[]) => mockSessionOr401(...args),
}));

import { GET, POST } from "@/app/api/cv101-hmi/holds/route";
import {
  CV101_CANONICAL_ASSET_ID,
  CV200_NORTHWIND_ASSET_ID,
  resetServerHoldsForTests,
} from "@/capabilities/cv101-hmi";

const TENANT_A = "11111111-2222-3333-4444-555555555555";
const TENANT_B = "22222222-3333-4444-5555-666666666666";

function makeGetRequest(params: Record<string, string>): NextRequest {
  const qs = new URLSearchParams(params).toString();
  return new NextRequest(`http://localhost/api/cv101-hmi/holds?${qs}`, {
    method: "GET",
  });
}

function makePostRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/cv101-hmi/holds", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET/POST /api/cv101-hmi/holds — server-authoritative hold & clearance enforcement (CRA-298 R3-F1/F2/F4)", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    resetServerHoldsForTests();
    process.env.CV101_HMI_ENABLED = "1";
    delete process.env.CV101_HMI_ALLOWED_TENANTS;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    resetServerHoldsForTests();
  });

  it("fails closed with 401 unauthenticated, 404 when disabled, 403 on unauthorized tenant or CV-200", async () => {
    mockSessionOr401.mockResolvedValueOnce(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const unauth = await GET(
      makeGetRequest({ assetId: CV101_CANONICAL_ASSET_ID, jobId: "notebook:nb-1" }),
    );
    expect(unauth.status).toBe(401);

    mockSessionOr401.mockResolvedValue({
      userId: "u-tech",
      tenantId: TENANT_A,
      email: "tech@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "technician",
    });

    process.env.CV101_HMI_ENABLED = "0";
    const disabled = await GET(
      makeGetRequest({ assetId: CV101_CANONICAL_ASSET_ID, jobId: "notebook:nb-1" }),
    );
    expect(disabled.status).toBe(404);
    expect(disabled.headers.get("cache-control")).toBe("no-store");

    process.env.CV101_HMI_ENABLED = "1";
    process.env.CV101_HMI_ALLOWED_TENANTS = TENANT_B;
    const wrongTenant = await POST(
      makePostRequest({
        action: "raise",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-1",
        holdKind: "emergency",
      }),
    );
    expect(wrongTenant.status).toBe(403);
    expect(await wrongTenant.json()).toMatchObject({ ok: false, error: "tenant_not_authorized" });

    delete process.env.CV101_HMI_ALLOWED_TENANTS;
    const cv200 = await POST(
      makePostRequest({
        action: "raise",
        assetId: CV200_NORTHWIND_ASSET_ID,
        jobId: "notebook:nb-cv200",
        holdKind: "emergency",
      }),
    );
    expect(cv200.status).toBe(403);
    expect(await cv200.json()).toMatchObject({ ok: false, error: "cross_asset_cv200_rejected" });
  });

  it("R3-F1: denies technician and mid-session revoked supervisor clearance, allows currently authorized supervisor", async () => {
    // 1. Technician raises emergency hold.
    mockSessionOr401.mockResolvedValue({
      userId: "u-tech",
      tenantId: TENANT_A,
      email: "tech@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "technician",
    });
    const raisedRes = await POST(
      makePostRequest({
        action: "raise",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f1",
        holdKind: "emergency",
        incidentId: "inc-f1-initial",
      }),
    );
    expect(raisedRes.status).toBe(200);
    const raisedBody = await raisedRes.json();
    expect(raisedBody.ok).toBe(true);
    expect(raisedBody.hold).toMatchObject({
      holdKind: "emergency",
      incidentId: "inc-f1-initial",
      version: 1,
      authority: "server",
      tenantId: TENANT_A,
    });

    // Technician cannot clear emergency (even supplying spoofed role field in JSON body).
    const techClearRes = await POST(
      makePostRequest({
        action: "clear",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f1",
        role: "safety_owner",
        expectedIncidentId: "inc-f1-initial",
        expectedVersion: 1,
      }),
    );
    expect(techClearRes.status).toBe(403);
    expect(await techClearRes.json()).toMatchObject({
      ok: false,
      error: "unauthorized_clearance",
      clearanceRole: "technician",
    });

    // 2. Previously privileged supervisor has role revoked in DB while panel is open -> DENIED (403).
    mockSessionOr401.mockResolvedValue({
      userId: "u-revoked-sup",
      tenantId: TENANT_A,
      email: "former-sup@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "technician", // revoked from "supervisor"
    });
    const revokedClearRes = await POST(
      makePostRequest({
        action: "clear",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f1",
        expectedIncidentId: "inc-f1-initial",
        expectedVersion: 1,
      }),
    );
    expect(revokedClearRes.status).toBe(403);
    const revokedBody = await revokedClearRes.json();
    expect(revokedBody.ok).toBe(false);
    expect(revokedBody.error).toBe("unauthorized_clearance");
    expect(revokedBody.hold.holdKind).toBe("emergency");

    // 3. Currently authorized supervisor clears the hold via authenticated path -> 200 authority="server".
    mockSessionOr401.mockResolvedValue({
      userId: "u-active-sup",
      tenantId: TENANT_A,
      email: "sup@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "supervisor",
    });
    const supClearRes = await POST(
      makePostRequest({
        action: "clear",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f1",
        expectedIncidentId: "inc-f1-initial",
        expectedVersion: 1,
      }),
    );
    expect(supClearRes.status).toBe(200);
    const clearedBody = await supClearRes.json();
    expect(clearedBody).toMatchObject({
      ok: true,
      clearanceRole: "supervisor",
      hold: {
        holdKind: "none",
        clearedIncidentId: "inc-f1-initial",
        clearedByRole: "supervisor",
        clearedByUserId: "u-active-sup",
        version: 2,
        authority: "server",
      },
    });
  });

  it("R3-F4: rejects stale clearance with 409 conflict when a newer emergency incident arrives and isolates tenants", async () => {
    mockSessionOr401.mockResolvedValue({
      userId: "u-owner",
      tenantId: TENANT_A,
      email: "owner@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "owner",
    });

    const inc1Res = await POST(
      makePostRequest({
        action: "raise",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f4",
        holdKind: "emergency",
        incidentId: "inc-1",
      }),
    );
    const inc1 = (await inc1Res.json()).hold;
    expect(inc1).toMatchObject({ incidentId: "inc-1", version: 1 });

    // Second emergency reported before supervisor completes clearance of Incident 1.
    const inc2Res = await POST(
      makePostRequest({
        action: "raise",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f4",
        holdKind: "emergency",
        incidentId: "inc-2",
      }),
    );
    const inc2 = (await inc2Res.json()).hold;
    expect(inc2).toMatchObject({ incidentId: "inc-2", version: 2 });

    // Supervisor submitting stale confirmation for Incident 1 / version 1 -> 409 Conflict with Incident 2 returned.
    const staleClear = await POST(
      makePostRequest({
        action: "clear",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f4",
        expectedIncidentId: "inc-1",
        expectedVersion: 1,
      }),
    );
    expect(staleClear.status).toBe(409);
    expect(await staleClear.json()).toMatchObject({
      ok: false,
      error: "version_conflict",
      hold: { holdKind: "emergency", incidentId: "inc-2", version: 2 },
    });

    // Different tenant cannot see or clear Tenant A's emergency hold.
    mockSessionOr401.mockResolvedValueOnce({
      userId: "u-owner-b",
      tenantId: TENANT_B,
      email: "owner-b@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "owner",
    });
    const tenantBGet = await GET(
      makeGetRequest({ assetId: CV101_CANONICAL_ASSET_ID, jobId: "notebook:nb-f4" }),
    );
    expect(tenantBGet.status).toBe(200);
    expect((await tenantBGet.json()).hold).toBeNull();

    // Fresh confirmation targeting exact Incident 2 / version 2 succeeds.
    const freshClear = await POST(
      makePostRequest({
        action: "clear",
        assetId: CV101_CANONICAL_ASSET_ID,
        jobId: "notebook:nb-f4",
        expectedIncidentId: "inc-2",
        expectedVersion: 2,
      }),
    );
    expect(freshClear.status).toBe(200);
    expect(await freshClear.json()).toMatchObject({
      ok: true,
      hold: {
        holdKind: "none",
        clearedIncidentId: "inc-2",
        version: 3,
        authority: "server",
      },
    });
  });
});
