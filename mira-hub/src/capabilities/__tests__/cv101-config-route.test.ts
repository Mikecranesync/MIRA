import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const mockSessionOr401 = vi.fn();

vi.mock("@/lib/session", () => ({
  sessionOr401: () => mockSessionOr401(),
}));

import { GET } from "@/app/api/cv101-hmi/config/route";

describe("GET /api/cv101-hmi/config — runtime kill switch & role/tenant boundary (CRA-298 R2-F6)", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    delete process.env.CV101_HMI_ENABLED;
    delete process.env.CV101_HMI_ALLOWED_TENANTS;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("fails closed with 401 when unauthenticated", async () => {
    mockSessionOr401.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns 404 cv101_hmi_disabled with Cache-Control: no-store by default (default-OFF)", async () => {
    mockSessionOr401.mockResolvedValue({
      userId: "u1",
      tenantId: "t1",
      email: "tech@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "technician",
    });
    const res = await GET();
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ enabled: false, error: "cv101_hmi_disabled" });
  });

  it("enables and immediately disables at runtime without rebuilding when CV101_HMI_ENABLED toggles", async () => {
    mockSessionOr401.mockResolvedValue({
      userId: "u-owner",
      tenantId: "11111111-2222-3333-4444-555555555555",
      email: "owner@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "owner",
    });

    process.env.CV101_HMI_ENABLED = "1";
    const resOn = await GET();
    expect(resOn.status).toBe(200);
    expect(resOn.headers.get("cache-control")).toBe("no-store");
    expect(await resOn.json()).toEqual({
      enabled: true,
      tenantId: "11111111-2222-3333-4444-555555555555",
      tenantAuthorized: true,
      clearanceRole: "safety_owner",
    });

    // Immediate runtime kill switch without rebuild: unset/0 -> 404 immediately.
    process.env.CV101_HMI_ENABLED = "0";
    const resOff = await GET();
    expect(resOff.status).toBe(404);
    expect(await resOff.json()).toEqual({ enabled: false, error: "cv101_hmi_disabled" });
  });

  it("enforces server-side CV101_HMI_ALLOWED_TENANTS and maps DB-fresh roles conservatively", async () => {
    process.env.CV101_HMI_ENABLED = "true";
    process.env.CV101_HMI_ALLOWED_TENANTS = "tenant-allowed-1, tenant-allowed-2";

    mockSessionOr401.mockResolvedValue({
      userId: "u-tech",
      tenantId: "tenant-excluded",
      email: "tech@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "technician",
    });
    const resDenied = await GET();
    expect(resDenied.status).toBe(200);
    expect(await resDenied.json()).toMatchObject({
      enabled: true,
      tenantAuthorized: false,
      clearanceRole: "technician",
    });

    mockSessionOr401.mockResolvedValue({
      userId: "u-mgr",
      tenantId: "tenant-allowed-2",
      email: "mgr@example.com",
      status: "approved",
      trialExpiresAt: null,
      role: "manager",
    });
    const resAllowed = await GET();
    expect(resAllowed.status).toBe(200);
    expect(await resAllowed.json()).toMatchObject({
      enabled: true,
      tenantAuthorized: true,
      clearanceRole: "supervisor",
    });
  });
});
