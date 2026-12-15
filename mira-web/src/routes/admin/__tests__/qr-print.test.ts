import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";
import { Hono } from "hono";
import { PDFDocument } from "pdf-lib";
import { adminApi, adminPages } from "../qr-print.js";
import { signToken } from "../../../lib/auth.js";

const app = new Hono();
app.route("/admin", adminPages);
app.route("/", adminApi);
const tenantId = "11000000-0000-4000-8000-000000000001";
const companyId = 41;
const atlasUserId = 71;
const email = "qr-fixture@example.invalid";
const atlasAccessToken = "fixture-atlas-tenant";
const assets = Array.from({ length: 11 }, (_, i) => ({ id: 42 + i, name: `Fixture asset ${i + 1}` }));

type Query = { query: string; params: string[] };
type AssetFilter = { field: string; operation: string; value: number; values?: number[] };
const printWrites: Query[][] = [];
const assetSearches: AssetFilter[][] = [];
const billingTransactions: Query[][] = [];
const previousNeonFetch = neonConfig.fetchFunction;
const previousFetch = globalThis.fetch;
const fixtureEnv = {
  NEON_DATABASE_URL: "postgres://fixture:fixture@db.qr-fixture.invalid/test",
  PLG_JWT_SECRET: "signed-local-qr-fixture",
  ATLAS_PASSWORD_DERIVATION_KEY: "local-qr-derivation-key",
  MIRA_TENANT_NAME: "Fixture workspace",
};
const previousEnv = Object.keys(fixtureEnv).map((key) => [key, process.env[key]] as const);
let entitled = true;
let assetSearchAvailable = true;
let revokeDuringLookup = false;

beforeAll(() => {
  Object.assign(process.env, fixtureEnv);
  neonConfig.fetchFunction = async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(new URL(String(input)).hostname).toBe("api.qr-fixture.invalid");
    const body = JSON.parse(String(init?.body)) as Query | { queries: Query[] };
    const empty = { fields: [], rows: [], rowCount: 0 };
    if ("queries" in body) {
      const locks = body.queries.filter((query) => query.query.includes("pg_advisory_xact_lock"));
      const writes = body.queries.filter((query) => !locks.includes(query));
      expect(new Headers(init?.headers).get("Neon-Batch-Isolation-Level")).toBe("ReadCommitted");
      expect(locks.length).toBe(2);
      expect(body.queries.slice(0, locks.length)).toEqual(locks);
      expect(locks.map((lock) => lock.params)).toEqual([[email], ["sub_qr_fixture"]]);
      for (const query of writes) {
        expect(query.query).toContain("INSERT INTO asset_qr_tags");
        expect(query.query).toContain("WITH entitled AS MATERIALIZED");
        expect(query.query).toContain("FROM entitled");
        expect(query.params.at(-3)).toBe(tenantId);
      }
      billingTransactions.push(body.queries);
      if (entitled) printWrites.push(writes);
      const fields = [{ name: "asset_tag", dataTypeID: 25 }];
      const results = body.queries.map((query) => entitled && writes.includes(query)
        ? { fields, rows: [[query.params.at(-2)]], rowCount: 1 }
        : empty);
      return Response.json({ results });
    }
    if (body.query.includes("FROM plg_tenants t")) {
      expect(body.params[0]).toBe(tenantId);
      const fields = [
        { name: "id", dataTypeID: 25 },
        { name: "email", dataTypeID: 25 },
        { name: "atlas_company_id", dataTypeID: 23 },
        { name: "atlas_user_id", dataTypeID: 23 },
        { name: "stripe_customer_id", dataTypeID: 25 },
        { name: "stripe_subscription_id", dataTypeID: 25 },
      ];
      return Response.json({
        fields,
        rows: entitled ? [[tenantId, email, String(companyId), String(atlasUserId), "cus_qr_fixture", "sub_qr_fixture"]] : [],
        rowCount: entitled ? 1 : 0,
      });
    }
    if (body.query.includes("FROM asset_qr_tags")) {
      expect(body.params[0]).toBe(tenantId);
      return Response.json({
        fields: [{ name: "atlas_asset_id", dataTypeID: 23 }, { name: "asset_tag", dataTypeID: 25 }],
        rows: [["42", "FIXTURE-42"]],
        rowCount: 1,
      });
    }
    if (/^\s*(CREATE|ALTER)\b/.test(body.query) && body.query.includes("plg_stripe_events")) {
      return Response.json(empty);
    }
    throw new Error("Unexpected query in the isolated QR fixture");
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/auth/signin") {
      expect(JSON.parse(String(init?.body)).email).toBe(email);
      return Response.json({ accessToken: atlasAccessToken, companyId, userId: atlasUserId });
    }
    if (pathname !== "/assets/search") throw new Error("Unexpected transport in the isolated QR fixture");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${atlasAccessToken}`);
    expect(init?.method).toBe("POST");
    const search = JSON.parse(String(init?.body)) as { filterFields: AssetFilter[]; pageNum: number; pageSize: number };
    expect(search.pageNum).toBe(0);
    expect(search.filterFields).toContainEqual({ field: "company.id", operation: "eq", value: companyId });
    assetSearches.push(search.filterFields);
    if (!assetSearchAvailable) return new Response(null, { status: 503 });
    const ids = search.filterFields.find((filter) => filter.field === "id")?.values;
    if (revokeDuringLookup) entitled = false;
    return Response.json({ content: (ids ? assets.filter((asset) => ids.includes(asset.id)) : assets).slice(0, search.pageSize) });
  }) as typeof fetch;
});

beforeEach(() => {
  printWrites.length = 0;
  assetSearches.length = 0;
  billingTransactions.length = 0;
  entitled = true;
  assetSearchAvailable = true;
  revokeDuringLookup = false;
});

afterAll(() => {
  neonConfig.fetchFunction = previousNeonFetch;
  globalThis.fetch = previousFetch;
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function auth(role: "ADMIN" | "USER" = "ADMIN") {
  // Old Atlas claims must not replace the current Web tenant binding.
  return { Authorization: `Bearer ${await signToken({
    tenantId, email, tier: "active", atlasCompanyId: 1, atlasUserId: 2, atlasRole: role,
  })}` };
}

function tagsFor(ids: number[]) {
  return ids.map((id) => ({ asset_tag: `FIXTURE-${id}`, atlas_asset_id: id }));
}

async function print(ids: number[], format?: "5160" | "5163", role?: "ADMIN" | "USER") {
  return app.request("/api/admin/qr-print-batch", {
    method: "POST",
    headers: { ...await auth(role), "Content-Type": "application/json" },
    body: JSON.stringify({ tags: tagsFor(ids), format }),
  });
}

describe("GET /admin/qr-print", () => {
  test("denies a signed USER before asset lookup", async () => {
    const res = await app.request("/admin/qr-print", { headers: await auth("USER") });
    expect(res.status).toBe(403);
    expect(assetSearches).toHaveLength(0);
  });

  test("renders the company-scoped picker and its existing assigned tag for a signed ADMIN", async () => {
    const res = await app.request("/admin/qr-print", { headers: await auth() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain("Generate sticker sheet");
    expect(body).toContain("Fixture asset 1");
    expect(body).toContain("FIXTURE-42");
    expect(assetSearches).toEqual([[{ field: "company.id", operation: "eq", value: companyId }]]);
    expect(printWrites).toHaveLength(0);
    expect(billingTransactions).toHaveLength(0);
  });
});

describe("POST /api/admin/qr-print-batch", () => {
  test("preserves the signed ADMIN boundary and demands current Atlas entitlement", async () => {
    expect((await print([42], undefined, "USER")).status).toBe(403);
    entitled = false;
    expect((await print([42])).status).toBe(403);
    expect(assetSearches).toHaveLength(0);
    expect(printWrites).toHaveLength(0);
  });

  test("returns 400 on empty tags", async () => {
    expect((await print([])).status).toBe(400);
    expect(assetSearches).toHaveLength(0);
    expect(printWrites).toHaveLength(0);
  });

  test("checks the entire selection before recording any assignments", async () => {
    const res = await print([42, 53]);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "One or more selected assets are unavailable in this workspace" });
    expect(assetSearches).toEqual([[
      { field: "company.id", operation: "eq", value: companyId },
      { field: "id", operation: "in", value: 42, values: [42, 53] },
    ]]);
    expect(printWrites).toHaveLength(0);
  });

  test("does not print when Atlas cannot verify the selection", async () => {
    assetSearchAvailable = false;
    expect((await print([42])).status).toBe(503);
    expect(printWrites).toHaveLength(0);
  });

  test("rechecks entitlement at write time when access changes during the Atlas search", async () => {
    revokeDuringLookup = true;
    expect((await print([42])).status).toBe(403);
    expect(billingTransactions).toHaveLength(1);
    expect(printWrites).toHaveLength(0);
  });

  test.each([[undefined, 2], ["5163", 2], ["5160", 1]] as const)(
    "returns the active tenant's labels in %s Avery format",
    async (format, pages) => {
      const ids = assets.map((asset) => asset.id);
      const res = await print(ids, format);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("content-disposition")).toMatch(/mira-stickers-.*\.pdf/);
      expect((await PDFDocument.load(await res.arrayBuffer())).getPageCount()).toBe(pages);
      expect(printWrites).toHaveLength(1);
      expect(printWrites[0].map((query) => query.params.slice(-3))).toEqual(ids.map((id) => [tenantId, `FIXTURE-${id}`, String(id)]));
    },
  );
});
