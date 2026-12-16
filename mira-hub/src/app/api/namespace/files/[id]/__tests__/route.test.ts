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
vi.mock("@/lib/db", () => ({ default: { query: vi.fn() } }));

import { GET, DELETE } from "../route";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import pool from "@/lib/db";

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
    upload_id: null,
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
    // Real PDF structure: a stored application/pdf type alone is not proof (#6519).
    vi.mocked(withTenantContext).mockResolvedValue({ ...contentRow("application/pdf"), content: Buffer.from("%PDF-1.7\ntrailer\n%%EOF\n") });
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });
});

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

describe("GET /api/namespace/files/[id] — a PDF stored under another type opens as a PDF (#6513/#6515/#6516)", () => {
  const row = (mime: string, content: Buffer, filename = "manual.pdf", upload_id: string | null = null) =>
    ({ id: VALID_UUID, filename, mime_type: mime, content, upload_id });
  // A readable one-page PDF (header first, xref, startxref and %%EOF last), #6539 F3.
  const pdfBytes = minimalPdf();
  const noteQuoting = Buffer.from("bench note: the drive manual starts with %PDF-1.4 per the vendor\n");
  const serve = async (r: ReturnType<typeof row>) => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(r);
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    return { type: res.headers.get("Content-Type"), disposition: res.headers.get("Content-Disposition") ?? "" };
  };
  const ingestRecord = (filename: string, mime_type: string | null) =>
    vi.mocked(pool.query).mockResolvedValue({ rows: [{ filename, mime_type }] } as never);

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
    expect((await serve(row("application/octet-stream", Buffer.concat([Buffer.from("\r\n\r\n"), pdfBytes]), "x.bin"))).type).toBe("application/pdf");
  });

  it("#6515: a PDF stored as text/plain under a .pdf name opens as a PDF, before and after indexing", async () => {
    expect(await serve(row("text/plain", pdfBytes, "drive-manual.pdf"))).toEqual({ type: "application/pdf", disposition: expect.stringMatching(/^inline;/) });
    ingestRecord("drive-manual.pdf", "text/plain");
    expect(await serve(row("text/plain", pdfBytes, "drive-manual.pdf", "u-1"))).toEqual({ type: "application/pdf", disposition: expect.stringMatching(/^inline;/) });
  });

  it("#6516: a typeless note quoting the PDF marker stays a download", async () => {
    expect(await serve(row("application/octet-stream", noteQuoting, "bench-note.txt"))).toEqual({ type: "application/octet-stream", disposition: expect.stringMatching(/^attachment;/) });
  });

  it("#6516: a file indexed as text stays a download even when its bytes are a complete PDF", async () => {
    ingestRecord("bench-note.txt", "application/octet-stream");
    expect(await serve(row("application/octet-stream", pdfBytes, "bench-note.txt", "u-2"))).toEqual({ type: "application/octet-stream", disposition: expect.stringMatching(/^attachment;/) });
    const [sql, params] = vi.mocked(pool.query).mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("tenant_id = $1");
    expect(params).toEqual([goodSession.tenantId, "u-2"]);
  });

  const serveFull = async (r: ReturnType<typeof row>) => {
    vi.mocked(sessionOr401).mockResolvedValue(goodSession);
    vi.mocked(withTenantContext).mockResolvedValue(r);
    const res = await GET(makeReq("GET"), makeParams(VALID_UUID));
    expect(res.status).toBe(200);
    return {
      type: res.headers.get("Content-Type"),
      disposition: (res.headers.get("Content-Disposition") ?? "").split(";")[0],
      cache: res.headers.get("Cache-Control"),
    };
  };
  const textNote = Buffer.from("bench note: replaced the fan on the drive, re-torqued the terminals\n");

  it("#6519: a note parked as application/pdf and indexed as text is a download, not an inline PDF", async () => {
    ingestRecord("notes.txt", "text/plain");
    expect(await serveFull(row("application/pdf", textNote, "notes.pdf", "u-6519"))).toEqual({
      type: "application/octet-stream", disposition: "attachment", cache: "private, max-age=3600",
    });
  });

  it("#6519 control: a PDF stored as application/pdf stays inline, indexed as a PDF or not yet indexed", async () => {
    ingestRecord("manual.pdf", "application/pdf");
    expect(await serveFull(row("application/pdf", pdfBytes, "manual.pdf", "u-pdf"))).toEqual({
      type: "application/pdf", disposition: "inline", cache: "private, max-age=3600",
    });
    expect((await serveFull(row("application/pdf", pdfBytes, "manual.pdf"))).disposition).toBe("inline");
  });

  it("#6520: a failed ingest lookup keeps a real manual inline and the response out of every cache", async () => {
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(row("application/pdf", pdfBytes, "manual.pdf", "u-6520"))).toEqual({
      type: "application/pdf", disposition: "inline", cache: "no-store",
    });
    expect(await serveFull(row("text/plain", pdfBytes, "drive-manual.pdf", "u-3"))).toEqual({
      type: "application/pdf", disposition: "inline", cache: "no-store",
    });
  });

  it("#6520 control: a failed ingest lookup on a text note serves a download, uncached", async () => {
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(row("application/pdf", textNote, "notes.pdf", "u-6519"))).toEqual({
      type: "application/octet-stream", disposition: "attachment", cache: "no-store",
    });
  });

  it("#6521: a retained PDF whose ingest record was deleted still opens inline as a PDF", async () => {
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect(await serveFull(row("application/octet-stream", pdfBytes, "manual.bin", "u-gone"))).toEqual({
      type: "application/pdf", disposition: "inline", cache: "private, max-age=3600",
    });
  });

  it("#6521 control: a deleted ingest record does not turn a quoting note into a PDF", async () => {
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect((await serveFull(row("application/octet-stream", noteQuoting, "bench-note.txt", "u-gone"))).type).toBe("application/octet-stream");
  });

  // #6527: a PDF first parked through the workspace door as manual.txt / text/plain,
  // then uploaded to a node as manual.pdf. Dedup reuses the first row, which keeps
  // its text name and type; upload_id links the PDF document.
  const parkedAsText = (uploadId: string) => row("text/plain", pdfBytes, "manual.txt", uploadId);

  it("#6527: a deduped PDF kept as manual.txt / text/plain opens as a PDF when its record is found", async () => {
    ingestRecord("manual.pdf", "application/pdf");
    expect(await serveFull(parkedAsText("u-6527"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "private, max-age=3600" });
  });

  it("#6527: the same file opens as a PDF, uncached, when the ingest lookup throws", async () => {
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(parkedAsText("u-6527"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "no-store" });
  });

  it("#6527: the same file opens as a PDF when the lookup succeeds but the record was deleted", async () => {
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect(await serveFull(parkedAsText("u-6527"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "private, max-age=3600" });
  });

  it("#6527 control: a linked plain-text note stays text/plain whether its record is found, gone or unreadable", async () => {
    const note = row("text/plain", textNote, "notes.txt", "u-note");
    ingestRecord("notes.txt", "text/plain");
    expect((await serveFull(note)).type).toBe("text/plain");
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect((await serveFull(note)).type).toBe("text/plain");
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(note)).toEqual({ type: "text/plain", disposition: "attachment", cache: "no-store" });
  });

  it("#6539 F3: a linked text note quoting both PDF markers keeps its type when the record is gone or unreadable", async () => {
    const quoting = Buffer.from("bench note: the manual header reads %PDF-1.4 and the file ends at %%EOF, but it will not open\n");
    const note = row("text/plain", quoting, "notes.txt", "u-note");
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect(await serveFull(note)).toEqual({ type: "text/plain", disposition: "attachment", cache: "private, max-age=3600" });
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(note)).toEqual({ type: "text/plain", disposition: "attachment", cache: "no-store" });
    const opensWithMarker = row("text/plain", Buffer.from("%PDF-1.4 is the header my manual should have\nit ends with %%EOF\n"), "notes.txt", "u-note");
    expect((await serveFull(opensWithMarker)).type).toBe("text/plain");
  });

  it("#6539 R2 F3: a note transcribing a PDF header and trailer keeps its type when the record is gone or unreadable", async () => {
    const transcript = Buffer.from("%PDF-1.4\nbench note: the damaged manual ended like this:\ntrailer\nstartxref\n9\n%%EOF\n");
    const note = row("text/plain", transcript, "notes.txt", "u-note");
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect(await serveFull(note)).toEqual({ type: "text/plain", disposition: "attachment", cache: "private, max-age=3600" });
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(note)).toEqual({ type: "text/plain", disposition: "attachment", cache: "no-store" });
  });

  it("#6539 R2 F4: a readable PDF with an exporter comment after its last %%EOF still opens as a PDF", async () => {
    const withSuffix = Buffer.concat([pdfBytes, Buffer.from("% exported by PlantDocs 4.2\n")]);
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect(await serveFull(row("text/plain", withSuffix, "manual.txt", "u-6527"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "private, max-age=3600" });
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(row("application/pdf", withSuffix, "manual.pdf", "u-6527"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "no-store" });
  });

  it("#6539 R3 F3: a pointer to an ordinary object is not a cross-reference stream", async () => {
    const fake = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Note (bench) >>\nendobj\nstartxref\n9\n%%EOF\n");
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);
    expect((await serveFull(row("text/plain", fake, "notes.txt", "u-note"))).type).toBe("text/plain");
  });

  it("#6539 R3 F4: a readable PDF that starts with a byte-order mark still opens as a PDF", async () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), pdfBytes]);
    vi.mocked(pool.query).mockRejectedValue(new Error("pool down"));
    expect(await serveFull(row("application/pdf", bom, "manual.pdf", "u-bom"))).toEqual({ type: "application/pdf", disposition: "inline", cache: "no-store" });
  });

  it("control: a text/plain note not named .pdf is served as stored, whatever its bytes", async () => {
    expect((await serve(row("text/plain", pdfBytes, "notes.txt"))).type).toBe("text/plain");
  });

  it("control: generic-type bytes that are not a PDF stay a download, even when named .pdf", async () => {
    expect(await serve(row("application/octet-stream", Buffer.from("plain notes, not a PDF")))).toEqual({ type: "application/octet-stream", disposition: expect.stringMatching(/^attachment;/) });
  });

  it("control: a PDF header past the first 1024 bytes is not read as a PDF", async () => {
    expect((await serve(row("application/octet-stream", Buffer.concat([Buffer.alloc(1024, 0x20), pdfBytes])))).type).toBe("application/octet-stream");
  });

  it("control: a stored image or SVG type is served as stored", async () => {
    expect(await serve(row("image/svg+xml", pdfBytes, "x.svg"))).toEqual({ type: "image/svg+xml", disposition: expect.stringMatching(/^attachment;/) });
    expect((await serve(row("image/png", pdfBytes, "wiring.png"))).type).toBe("image/png");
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
