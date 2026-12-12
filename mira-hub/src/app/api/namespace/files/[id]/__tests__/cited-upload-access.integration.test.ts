// Run with the integration config against a disposable PostgreSQL database with
// migrations 001, 027 and 059 and the factorylm_app role. Real RLS and the file GET
// route run here. The signed-in tenant is the only mocked authority.
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { pool, databaseUrl } = await vi.hoisted(async () => {
  const { Pool } = await import("pg");
  const { equipmentTestDatabaseUrl } = await import("../../../../../../../scripts/equipment-test-database.mjs");
  const databaseUrl = equipmentTestDatabaseUrl(process.env.TEST_DATABASE_URL, process.env.MIRA_TEST_DB_CONFIRM);
  return { pool: new Pool({ connectionString: databaseUrl }), databaseUrl };
});
vi.mock("@/lib/db", () => ({ default: pool }));
vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));

import { sessionOr401 } from "@/lib/session";
import { GET } from "../route";

const ownerTenant = randomUUID();
const otherTenant = randomUUID();
const fileId = randomUUID();
const filename = "cited-uploaded-manual.pdf";
// #6528: a readable one-page PDF (header, xref, startxref, end-of-file marker).
// The route serves a file as an inline PDF only when it is laid out as one (#6519).
function minimalPdf(): Buffer {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const content = minimalPdf();

const signIn = (tenantId: string) => vi.mocked(sessionOr401).mockResolvedValue({
  userId: randomUUID(), tenantId, email: "technician@example.test", status: "trial", trialExpiresAt: null,
});
const file = (id: string) => GET(new Request(`https://hub.test/api/namespace/files/${id}/`), { params: Promise.resolve({ id }) });

beforeAll(async () => {
  vi.stubEnv("NEON_DATABASE_URL", databaseUrl);
  await pool.query(
    "INSERT INTO namespace_direct_uploads (id, tenant_id, filename, mime_type, size_bytes, content) VALUES ($1, $2, $3, 'application/pdf', $4, $5)",
    [fileId, ownerTenant, filename, content.length, content],
  );
});

afterAll(async () => {
  try {
    await pool.query("DELETE FROM namespace_direct_uploads WHERE id = $1 AND tenant_id = $2", [fileId, ownerTenant]);
  } finally {
    await pool.end();
    vi.unstubAllEnvs();
  }
});

describe("cited uploaded PDF byte access", () => {
  it("returns the original bytes inline to the owning tenant", async () => {
    signIn(ownerTenant);
    const response = await file(fileId);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe(`inline; filename="${filename}"`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(content);
  });

  it("makes a different tenant's file indistinguishable from a missing ID", async () => {
    signIn(otherTenant);
    const responses = await Promise.all([file(fileId), file(randomUUID())]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.has("content-disposition")).toBe(false);
      expect(await response.json()).toEqual({ error: "file not found" });
    }
  });

  it("requires a session even when the requested file exists", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(NextResponse.json({ error: "Unauthorized" }, { status: 401 }));
    const response = await file(fileId);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });
});
