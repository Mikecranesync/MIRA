import { encode } from "next-auth/jwt";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import { findUserById, type HubUser } from "@/lib/users";
import { GET } from "../route";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/users", () => ({ findUserById: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

const SECRET = "local-asset-lookup-test-secret-123456789";
const WORKSPACE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OTHER_WORKSPACE = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const USER: HubUser = {
  id: "11111111-1111-1111-1111-111111111111",
  email: "tech@example.test",
  passwordHash: null,
  googleSub: null,
  tenantId: WORKSPACE,
  name: "Test technician",
  role: "member",
  status: "approved",
  trialExpiresAt: null,
  plan: null,
  preferences: {},
};

const CONVEYOR = {
  id: "22222222-2222-2222-2222-222222222222",
  equipment_number: "CV-101",
  description: "Discharge Conveyor",
};
const CHILD = {
  id: "33333333-3333-3333-3333-333333333333",
  equipment_number: "VFD-101",
  description: "Conveyor drive",
};
const query = vi.fn<(sql: string, values: unknown[]) => Promise<{ rows: object[] }>>();

function lookup(tag: string) {
  return GET(new Request("http://localhost/api/assets/by-tag/" + encodeURIComponent(tag)), {
    params: Promise.resolve({ tag }),
  });
}

async function setCookie(tenant = WORKSPACE, credentialEpoch = 0) {
  const token = await encode({ secret: SECRET, token: { uid: USER.id, tid: tenant, credentialEpoch } });
  const request = new NextRequest("http://localhost", {
    headers: { cookie: `next-auth.session-token=${token}` },
  });
  vi.mocked(cookies).mockResolvedValue(request.cookies as never);
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.stubEnv("NEON_DATABASE_URL", "postgres://unit-test");
  vi.mocked(findUserById).mockResolvedValue(USER);
  query.mockResolvedValue({ rows: [] });
  vi.mocked(withTenantContext).mockImplementation((_tenantId, fn) =>
    fn({ query } as unknown as PoolClient),
  );
  await setCookie();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/assets/by-tag/[tag]", () => {
  it("keeps the exact QR tag match and returns only its workspace's children", async () => {
    query.mockResolvedValueOnce({ rows: [CONVEYOR] }).mockResolvedValueOnce({ rows: [CHILD] });

    const response = await lookup("CV-101");

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: CONVEYOR.id, tag: "CV-101", name: "Discharge Conveyor",
      children: [{ id: CHILD.id, tag: "VFD-101", name: "Conveyor drive" }],
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(withTenantContext).toHaveBeenNthCalledWith(1, WORKSPACE, expect.any(Function));
    expect(withTenantContext).toHaveBeenNthCalledWith(2, WORKSPACE, expect.any(Function));
    expect(query).toHaveBeenNthCalledWith(1, expect.stringMatching(/equipment_number = \$1\s+AND tenant_id = \$2/), ["CV-101", WORKSPACE]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringMatching(/parent_asset_id = \$1 AND tenant_id = \$2/), [CONVEYOR.id, WORKSPACE]);
  });

  it("returns the stored tag on a unique case-insensitive match in the same workspace", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [CONVEYOR] }).mockResolvedValueOnce({ rows: [] });

    const response = await lookup("  cv-101  ");

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: CONVEYOR.id, tag: "CV-101" });
    expect(query).toHaveBeenNthCalledWith(1, expect.stringMatching(/equipment_number = \$1\s+AND tenant_id = \$2/), ["cv-101", WORKSPACE]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringMatching(/LOWER\(equipment_number[^)]*\) = LOWER\(\$1[^)]*\)\s+AND tenant_id = \$2/), ["cv-101", WORKSPACE]);
  });

  it("declines to choose among multiple case-insensitive matches", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [CONVEYOR, { ...CHILD, equipment_number: "cv-101" }],
    });

    const response = await lookup("Cv-101");

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "asset_tag_ambiguous" });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain("LIMIT 2");
  });

  it("declines to choose among duplicate exact matches in legacy data", async () => {
    query.mockResolvedValueOnce({ rows: [CONVEYOR, { ...CHILD, equipment_number: "CV-101" }] });

    const response = await lookup("CV-101");

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "asset_tag_ambiguous" });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain("LIMIT 2");
  });

  it("reports a workspace-scoped miss without looking up any other workspace", async () => {
    query.mockResolvedValue({ rows: [] });

    const response = await lookup("CV-999");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Asset not found", code: "asset_not_found" });
    expect(query).toHaveBeenCalledTimes(2);
    expect(withTenantContext).toHaveBeenCalledExactlyOnceWith(WORKSPACE, expect.any(Function));
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain("AND tenant_id = $2");
      expect(params).toEqual(["CV-999", WORKSPACE]);
    }
  });

  it("rejects a literal percent in a decoded tag", async () => {
    const response = await lookup("CV-%");

    expect(response.status).toBe(400);
    expect(withTenantContext).not.toHaveBeenCalled();
  });

  it("reports a stale workspace cookie before any equipment lookup", async () => {
    await setCookie(OTHER_WORKSPACE);

    const response = await lookup("CV-101");

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "workspace_mismatch" });
    expect(withTenantContext).not.toHaveBeenCalled();
  });

  it("preserves the generic 401 in existing strict session callers", async () => {
    await setCookie(OTHER_WORKSPACE);

    const response = await sessionOr401({ requireCurrentUser: true });

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(401);
    expect(await (response as Response).json()).toEqual({ error: "Unauthorized" });
  });

  it("rejects a signed cookie whose user no longer exists", async () => {
    vi.mocked(findUserById).mockResolvedValue(null);

    const response = await lookup("CV-101");

    expect(response.status).toBe(401);
    expect(withTenantContext).not.toHaveBeenCalled();
  });

  it("rejects a revoked cookie without disclosing a workspace change", async () => {
    await setCookie(OTHER_WORKSPACE);
    vi.mocked(findUserById).mockResolvedValue({ ...USER, credentialEpoch: 1 });

    const response = await lookup("CV-101");

    expect(response.status).toBe(401);
    expect(withTenantContext).not.toHaveBeenCalled();
  });

  it("returns 403 for an ended pilot with a current cookie", async () => {
    vi.mocked(findUserById).mockResolvedValue({ ...USER, status: "expired" });

    const response = await lookup("CV-101");

    expect(response.status).toBe(403);
    expect(withTenantContext).not.toHaveBeenCalled();
  });
});
