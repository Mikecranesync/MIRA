import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import { GET } from "./route";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

const session = {
  userId: "user-1",
  tenantId: "tenant-1",
  email: "example@example.test",
  status: "approved",
  trialExpiresAt: null,
};
const query = vi.fn();
const mapping = {
  conceptId: "param:accel_time_1",
  conceptLabel: "Acceleration time 1",
  kind: "parameter",
  docId: "durapulse_gs10",
  manufacturer: "AutomationDirect",
  series: "DURApulse GS10",
  code: "P01.12",
  title: "Acceleration time 1",
  pageRef: "p.4-69",
  pdfSha256: "a".repeat(64),
  provenanceTier: "manual_cited",
  trustTier: "shipped_mira_pack",
};
const alternateMapping = {
  ...mapping,
  docId: "powerflex_525",
  manufacturer: "Allen-Bradley",
  series: "PowerFlex 525",
  code: "P041",
  pageRef: "p.65",
  pdfSha256: "b".repeat(64),
};

function makeRequest(queryString: string): Request {
  return new Request(`https://example.test/api/oem-packs/crosswalk${queryString}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(sessionOr401).mockResolvedValue(session);
  vi.mocked(withTenantContext).mockImplementation(async (_tenant, fn) =>
    fn({ query } as unknown as Parameters<typeof fn>[0]),
  );
  query.mockResolvedValue({ rows: [] });
});

describe("GET OEM crosswalk", () => {
  it("returns 401 before parsing parameters or accessing the catalog", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );

    expect((await GET(makeRequest(""))).status).toBe(401);
    expect(sessionOr401).toHaveBeenCalledWith({ requireCurrentUser: true });
    expect(withTenantContext).not.toHaveBeenCalled();
  });

  it.each(["", "?concept=", "?concept=unsafe+question", "?concept=param:"])(
    "rejects invalid concept (%s) without querying the catalog",
    async (params) => {
      expect((await GET(makeRequest(params))).status).toBe(400);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it("returns cited mappings across vendors under a tenant read-only transaction", async () => {
    query.mockResolvedValue({ rows: [mapping, alternateMapping] });
    const request = makeRequest("?concept=PARAM%3AACCEL_TIME_1");
    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      conceptId: "param:accel_time_1",
      entries: [mapping, alternateMapping],
      catalogAvailable: true,
    });
    expect(withTenantContext).toHaveBeenCalledWith(
      session.tenantId,
      expect.any(Function),
      { readOnly: true, signal: request.signal },
    );
    const [sql, values] = query.mock.calls[0];
    expect(sql).toContain("oem_concept_mappings");
    expect(sql).toContain("btrim(m.page_ref) <> ''");
    expect(sql).toContain('p.pdf_sha256 AS "pdfSha256"');
    expect(sql).toContain("p.pdf_sha256 ~ '^[0-9A-Fa-f]{64}$'");
    expect(sql).toContain("shipped_mira_pack");
    expect(sql).not.toMatch(/\b(body|excerpt)\b/);
    expect(values).toEqual(["param:accel_time_1", null]);
  });

  it("binds the optional series as a case-insensitive exact match", async () => {
    query.mockResolvedValue({ rows: [mapping] });
    await GET(makeRequest("?concept=param%3Aaccel_time_1&target_series=DURApulse+GS10"));

    expect(query.mock.calls[0][0]).toContain("lower(m.series) = lower($2)");
    expect(query.mock.calls[0][1]).toEqual(["param:accel_time_1", "DURApulse GS10"]);
  });

  it("reports an empty result when the catalog has no matching mappings", async () => {
    const response = await GET(makeRequest("?concept=fault%3Aovercurrent"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      conceptId: "fault:overcurrent",
      entries: [],
      catalogAvailable: true,
    });
  });

  it("returns an empty result with unavailable catalog status for missing tables", async () => {
    query.mockRejectedValue({ code: "42P01" });
    const response = await GET(makeRequest("?concept=fault%3Aovercurrent"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      conceptId: "fault:overcurrent",
      entries: [],
      catalogAvailable: false,
    });
  });

  it("reports an unrelated database problem without exposing detail", async () => {
    query.mockRejectedValue({ code: "42501", detail: "internal detail" });
    const response = await GET(makeRequest("?concept=fault%3Aovercurrent"));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "OEM catalog unavailable" });
  });
});
