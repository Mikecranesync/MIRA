// mira-web/src/lib/__tests__/require-admin.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";
import { Hono } from "hono";
import { requireAdmin, signToken } from "../auth.js";

const testDatabase = "postgres://test:test@atlas-admin-fixture.invalid/test";
const tenantId = "00000000-0000-0000-0000-000000000001";
const previousFetch = neonConfig.fetchFunction;
const previousDatabase = process.env.NEON_DATABASE_URL;
const previousJwtSecret = process.env.PLG_JWT_SECRET;
let entitlement: "allowed" | "denied" | "unavailable" = "denied";

beforeAll(() => {
  process.env.PLG_JWT_SECRET = "test-secret-for-require-admin-tests";
  process.env.NEON_DATABASE_URL = testDatabase;
  neonConfig.fetchFunction = async (_url: RequestInfo | URL, request?: RequestInit) => {
    const query = JSON.parse(String(request?.body)) as { query: string; params: unknown[] };
    if (query.query.trim().startsWith("SELECT t.id, t.email")) {
      expect(query.params).toContain(tenantId);
      if (entitlement === "unavailable") throw new Error("Test data unavailable");
      return Response.json({
        fields: [{ name: "id", dataTypeID: 25 }],
        rows: entitlement === "allowed" ? [[tenantId]] : [],
      });
    }
    expect(query.query).toContain("plg_stripe_events");
    return Response.json({ fields: [], rows: [] });
  };
});

afterAll(() => {
  neonConfig.fetchFunction = previousFetch;
  if (previousDatabase === undefined) delete process.env.NEON_DATABASE_URL;
  else process.env.NEON_DATABASE_URL = previousDatabase;
  if (previousJwtSecret === undefined) delete process.env.PLG_JWT_SECRET;
  else process.env.PLG_JWT_SECRET = previousJwtSecret;
});

function appWith() {
  const app = new Hono();
  app.get("/admin-only", requireAdmin, (c) => c.json({ ok: true }));
  return app;
}

async function token(role: "ADMIN" | "USER"): Promise<string> {
  return await signToken({
    tenantId,
    email: "t@example.com",
    tier: "active",
    atlasCompanyId: 1,
    atlasUserId: 1,
    atlasRole: role,
  });
}

describe("requireAdmin", () => {
  test("401 without auth", async () => {
    const app = appWith();
    const res = await app.request("/admin-only");
    expect(res.status).toBe(401);
  });

  test("403 for USER role", async () => {
    const app = appWith();
    const res = await app.request("/admin-only", {
      headers: { Authorization: `Bearer ${await token("USER")}` },
    });
    expect(res.status).toBe(403);
  });

  test("200 for ADMIN with a current Atlas entitlement", async () => {
    entitlement = "allowed";
    const app = appWith();
    const res = await app.request("/admin-only", {
      headers: { Authorization: `Bearer ${await token("ADMIN")}` },
    });
    expect(res.status).toBe(200);
  });

  test("403 for ADMIN without current Atlas entitlement", async () => {
    entitlement = "denied";
    const res = await appWith().request("/admin-only", {
      headers: { Authorization: `Bearer ${await token("ADMIN")}` },
    });
    expect(res.status).toBe(403);
  });

  test("503 when current Atlas entitlement cannot be read", async () => {
    entitlement = "unavailable";
    const res = await appWith().request("/admin-only", {
      headers: { Authorization: `Bearer ${await token("ADMIN")}` },
    });
    expect(res.status).toBe(503);
  });
});
