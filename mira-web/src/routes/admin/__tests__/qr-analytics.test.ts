// mira-web/src/routes/admin/__tests__/qr-analytics.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { app } from "../../../server.js";
import { signToken } from "../../../lib/auth.js";
import { atlasAdminFixture } from "../../../lib/__tests__/atlas-admin-fixture.js";

const fixture = atlasAdminFixture();

beforeAll(async () => {
  process.env.PLG_JWT_SECRET ??= "test-secret-for-qr-analytics-tests";
  await fixture.setup();
});

afterAll(fixture.teardown);

async function adminToken(): Promise<string> {
  return await signToken({
    tenantId: fixture.tenantId,
    email: fixture.email,
    tier: "active",
    atlasCompanyId: 1,
    atlasUserId: 1,
    atlasRole: "ADMIN",
  });
}

describe("GET /admin/qr-analytics", () => {
  test("200 HTML with asset_tag table header", async () => {
    const res = await app.request("/admin/qr-analytics", {
      headers: { Authorization: `Bearer ${await adminToken()}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Asset tag");
    expect(html).toContain("Scan count");
    expect(html).toContain("Last scan");
  });
});
