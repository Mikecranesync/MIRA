import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey } from "@/lib/i3x/auth";

const { dbQuery, mockSessionOr401 } = vi.hoisted(() => ({
  dbQuery: vi.fn(),
  mockSessionOr401: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: { query: dbQuery } }));
vi.mock("@/lib/session", () => ({ sessionOr401: mockSessionOr401 }));

import { DELETE, GET, POST } from "../route";

const TENANT_ID = "5d6d5664-863e-4822-a4aa-2c625a102b1a";
const KEY_ID = "11111111-2222-4333-8444-555555555555";

beforeEach(() => {
  dbQuery.mockReset();
  mockSessionOr401.mockReset();
  mockSessionOr401.mockResolvedValue({ tenantId: TENANT_ID, userId: "user-1", role: "owner" });
});

describe("self-serve /api/partner-keys", () => {
  it("rejects unauthenticated callers on GET, POST, and DELETE", async () => {
    mockSessionOr401.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    expect((await GET()).status).toBe(401);
    expect((await POST()).status).toBe(401);
    expect((await DELETE(new Request(`https://app.factorylm.com/api/partner-keys?id=${KEY_ID}`))).status).toBe(401);
    expect(dbQuery).not.toHaveBeenCalled();
  });

  it.each(["technician", "operator", "scheduler", "viewer", "manager", "", undefined])(
    "returns 403 forbidden for non-admin role %j on GET, POST, and DELETE without touching DB (P1-RBAC)",
    async (role) => {
      mockSessionOr401.mockResolvedValue({ tenantId: TENANT_ID, userId: "user-2", role });
      const expectedBody = {
        error: "forbidden",
        message: "Workspace admin or owner role required to manage Partner API keys.",
      };

      const getRes = await GET();
      expect(getRes.status).toBe(403);
      expect(getRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await getRes.json()).toEqual(expectedBody);

      const postRes = await POST();
      expect(postRes.status).toBe(403);
      expect(postRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await postRes.json()).toEqual(expectedBody);

      const delRes = await DELETE(
        new Request(`https://app.factorylm.com/api/partner-keys?id=${KEY_ID}`),
      );
      expect(delRes.status).toBe(403);
      expect(delRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await delRes.json()).toEqual(expectedBody);

      expect(dbQuery).not.toHaveBeenCalled();
    },
  );

  it("allows workspace admin role on GET, POST, and DELETE", async () => {
    mockSessionOr401.mockResolvedValue({ tenantId: TENANT_ID, userId: "user-admin", role: "admin" });

    dbQuery.mockResolvedValueOnce({ rows: [] });
    expect((await GET()).status).toBe(200);

    dbQuery.mockResolvedValueOnce({ rows: [] });
    dbQuery.mockResolvedValueOnce({
      rows: [{
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: true,
        created_at: "2026-12-12T00:00:00Z",
      }],
    });
    expect((await POST()).status).toBe(201);

    dbQuery.mockResolvedValueOnce({
      rows: [{
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: false,
        created_at: "2026-12-12T00:00:00Z",
      }],
    });
    expect((await DELETE(new Request(`https://app.factorylm.com/api/partner-keys?id=${KEY_ID}`))).status).toBe(200);
  });

  it("lists tenant keys without exposing hashes or secrets", async () => {
    dbQuery.mockResolvedValueOnce({
      rows: [{
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: true,
        created_at: "2026-12-12T00:00:00Z",
        last_used_at: null,
      }],
    });

    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).not.toHaveProperty("key_hash");
  });

  it("mints a trial-50-per-day key once and stores only its SHA-256 hash", async () => {
    dbQuery.mockResolvedValueOnce({ rows: [] });
    dbQuery.mockResolvedValueOnce({
      rows: [{
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: true,
        created_at: "2026-12-12T00:00:00Z",
      }],
    });

    const res = await POST();
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.key).toMatch(/^flm_pk_[0-9a-f]{64}$/);
    const [, insertParams] = dbQuery.mock.calls[1];
    expect(insertParams).toEqual([TENANT_ID, hashKey(body.key), "trial-50-per-day"]);
  });

  it("caps active trial-50-per-day keys at 3 per workspace", async () => {
    dbQuery.mockResolvedValueOnce({
      rows: [1, 2, 3].map((n) => ({
        id: `11111111-2222-4333-8444-55555555555${n}`,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: true,
        created_at: "2026-12-12T00:00:00Z",
        last_used_at: null,
      })),
    });

    const res = await POST();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "trial_key_limit_reached" });
    expect(dbQuery).toHaveBeenCalledTimes(1);
  });

  it("revokes only keys scoped to the caller's tenant and validates UUID", async () => {
    const bad = await DELETE(new Request("https://app.factorylm.com/api/partner-keys?id=not-a-uuid"));
    expect(bad.status).toBe(400);

    dbQuery.mockResolvedValueOnce({ rows: [] });
    const missing = await DELETE(new Request(`https://app.factorylm.com/api/partner-keys?id=${KEY_ID}`));
    expect(missing.status).toBe(404);

    dbQuery.mockResolvedValueOnce({
      rows: [{
        id: KEY_ID,
        tenant_id: TENANT_ID,
        label: "trial-50-per-day",
        enabled: false,
        created_at: "2026-12-12T00:00:00Z",
      }],
    });
    const ok = await DELETE(new Request(`https://app.factorylm.com/api/partner-keys?id=${KEY_ID}`));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ revoked: true, record: { id: KEY_ID, enabled: false } });
  });
});
