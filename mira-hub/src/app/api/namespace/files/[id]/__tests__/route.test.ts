// Vitest coverage for /api/namespace/files/[id] — the filing-cabinet retention
// law (verified documents can never be deleted; DELETE → 409) and the inline
// picture rendering (raster images serve Content-Disposition: inline; SVG and
// everything else stays attachment).
//
// Run: cd mira-hub && npx vitest run "src/app/api/namespace/files/[id]"

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

import { GET, DELETE } from "../route";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";

const VALID_UUID = "11111111-2222-3333-4444-555555555555";

const goodSession = {
  userId: "u_1",
  tenantId: "tenant-aaaa-bbbb",
  email: "x@y",
  status: "trial",
  trialExpiresAt: null,
};

const makeReq = (method: string) =>
  new Request(`https://hub.test/api/namespace/files/${VALID_UUID}`, { method });
const makeParams = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.resetAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test-only-not-used";
});

describe("GET /api/namespace/files/[id] — inline pictures, attachment for the rest", () => {
  const contentRow = (mime: string) => ({
    id: VALID_UUID,
    filename: "x.bin",
    mime_type: mime,
    content: Buffer.from([1, 2, 3]),
  });

  it("serves raster images inline (thumbnails / click-to-view)", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(contentRow("image/png"));

    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });

  it("keeps SVG (scriptable) as an attachment download", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(contentRow("image/svg+xml"));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("serves PDF inline — the notebook source viewer iframes it at the cited page", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(contentRow("application/pdf"));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });
});

describe("GET /api/namespace/files/[id] — #6513 PDF bytes stored with a generic type open as a PDF", () => {
  const row = (mime: string, content: Buffer, filename = "manual.pdf") => ({ id: VALID_UUID, filename, mime_type: mime, content });
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

  it("serves generic-type PDF bytes as application/pdf, inline, so a citation opens at its page", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(row("application/octet-stream", pdfBytes));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("finds the PDF header after leading bytes, as PDF readers do", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(row("application/octet-stream", Buffer.concat([Buffer.from("\r\n\r\n"), pdfBytes]), "x.bin"));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });

  it("control: generic-type bytes that are not a PDF stay a download, even when named .pdf", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(row("application/octet-stream", Buffer.from("plain notes, not a PDF")));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("control: a PDF header past the first 1024 bytes is not read as a PDF", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(row("application/octet-stream", Buffer.concat([Buffer.alloc(1024, 0x20), pdfBytes])));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  it("control: only the generic type is re-read; any other stored type is served as stored", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(row("image/svg+xml", pdfBytes));
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });
});

describe("DELETE /api/namespace/files/[id] — verified documents are kept forever", () => {
  it("refuses to delete a verified document (409 verified_retention)", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue("verified");

    const res = await DELETE(makeReq("DELETE"), makeParams(VALID_UUID));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("verified_retention");
  });

  it("deletes an unverified document", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue("deleted");

    const res = await DELETE(makeReq("DELETE"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
  });

  it("404s when the file does not exist for this tenant", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue("not_found");

    const res = await DELETE(makeReq("DELETE"), makeParams(VALID_UUID));
    expect(res.status).toBe(404);
  });

  it("propagates a 401 from the session helper", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await DELETE(makeReq("DELETE"), makeParams(VALID_UUID));
    expect(res.status).toBe(401);
  });
});
