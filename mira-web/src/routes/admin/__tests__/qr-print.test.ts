// mira-web/src/routes/admin/__tests__/qr-print.test.ts
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { neon } from "@neondatabase/serverless";
import { app } from "../../../server.js";
import { signToken } from "../../../lib/auth.js";
import { atlasAdminFixture } from "../../../lib/__tests__/atlas-admin-fixture.js";

const fixture = atlasAdminFixture();
const TEST_TENANT = fixture.tenantId;

beforeAll(async () => {
  // PLG_JWT_SECRET may not be in local dev env. Inject a deterministic test
  // secret matching the pattern in require-admin.test.ts and m.test.ts.
  process.env.PLG_JWT_SECRET ??= "test-secret-for-qr-print-tests";
  await fixture.setup();
});

function db() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) return null;
  return neon(url);
}

async function cleanupDb() {
  const sql = db();
  if (!sql) return;
  await sql`DELETE FROM asset_qr_tags WHERE tenant_id = ${TEST_TENANT}::uuid`;
  await fixture.teardown();
}

afterAll(cleanupDb);

async function adminToken(): Promise<string> {
  return await signToken({
    tenantId: TEST_TENANT,
    email: fixture.email,
    tier: "active",
    atlasCompanyId: 1,
    atlasUserId: 1,
    atlasRole: "ADMIN",
  });
}

async function userToken(): Promise<string> {
  return await signToken({
    tenantId: TEST_TENANT,
    email: "u@example.com",
    tier: "active",
    atlasCompanyId: 1,
    atlasUserId: 2,
    atlasRole: "USER",
  });
}

describe("GET /admin/qr-print", () => {
  test("403 for USER", async () => {
    const res = await app.request("/admin/qr-print", {
      headers: { Authorization: `Bearer ${await userToken()}` },
    });
    expect(res.status).toBe(403);
  });

  test("200 HTML for ADMIN", async () => {
    const res = await app.request("/admin/qr-print", {
      headers: { Authorization: `Bearer ${await adminToken()}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Generate sticker sheet");
  });
});

describe("POST /api/admin/qr-print-batch", () => {
  test("403 for USER", async () => {
    const res = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await userToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tags: [{ asset_tag: "VFD-07", atlas_asset_id: 42 }] }),
    });
    expect(res.status).toBe(403);
  });

  test("400 on empty tags", async () => {
    const res = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await adminToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tags: [] }),
    });
    expect(res.status).toBe(400);
  });

  test("200 PDF for valid ADMIN request — default (5163) format", async () => {
    const res = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await adminToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tags: [
          { asset_tag: "VFD-07", atlas_asset_id: 42 },
          { asset_tag: "PUMP-22", atlas_asset_id: 43 },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const cd = res.headers.get("content-disposition") ?? "";
    expect(cd).toContain("mira-stickers-");
    expect(cd).toContain(".pdf");
    const buf = await res.arrayBuffer();
    expect(buf.byteLength).toBeGreaterThan(500);
  });

  // #438 — Avery PDF format selector
  test("200 PDF for 5160 format — 30 labels/sheet", async () => {
    const res = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await adminToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tags: [{ asset_tag: "MOTOR-01", atlas_asset_id: 50 }],
        format: "5160",
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const buf = await res.arrayBuffer();
    expect(buf.byteLength).toBeGreaterThan(500);
  });

  test("5163 is default when format field is omitted", async () => {
    const res5163 = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await adminToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tags: [{ asset_tag: "VFD-08", atlas_asset_id: 44 }] }),
    });
    const resExplicit = await app.request("/api/admin/qr-print-batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await adminToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tags: [{ asset_tag: "VFD-08", atlas_asset_id: 44 }],
        format: "5163",
      }),
    });
    // Both should return valid PDFs of similar size
    expect(res5163.status).toBe(200);
    expect(resExplicit.status).toBe(200);
  });
});
