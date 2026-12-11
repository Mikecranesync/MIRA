import { NextResponse } from "next/server";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import pool from "@/lib/db";
import { PDF_PROBE_BYTES, storedFileIsPdf, type IngestRecord } from "@/capabilities/stored-pdf";

export const dynamic = "force-dynamic";

interface FileContentRow {
  id: string;
  filename: string;
  mime_type: string;
  content: Buffer;
  upload_id: string | null;
}

// Raster images render inline (thumbnails + click-to-view in the filing
// cabinet). Deliberately a safelist, NOT `image/*`: SVG is scriptable and must
// stay a download. PDF is inline for the Equipment Notebook source viewer
// (citation tap → iframe at the cited page); browser PDF viewers render
// outside the page origin, and nosniff stays on.
const INLINE_MIME_SAFELIST = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
]);

// #6513/#6515/#6516: a PDF stored under another type (no browser type, or
// text/plain) is served as a PDF so a citation opens at its page, using the
// same decision as pending-manual recovery (stored-pdf.ts): an indexed file by
// its document's ingest record, an unindexed one by its PDF structure. A text
// note is served exactly as stored, whatever its bytes quote.
function servedType(row: FileContentRow, ingest: IngestRecord | null): string {
  if (row.mime_type === "application/pdf") return row.mime_type;
  const pdf = storedFileIsPdf({
    mimeType: row.mime_type,
    filename: row.filename,
    indexed: row.upload_id !== null,
    ingest,
    head: row.content.subarray(0, PDF_PROBE_BYTES),
    tail: row.content.subarray(Math.max(0, row.content.length - PDF_PROBE_BYTES)),
  });
  return pdf ? "application/pdf" : row.mime_type;
}

/** The incoming name and type the file's document was ingested under (owner pool: no tenant-role grant on hub_uploads). */
async function ingestRecordOf(tenantId: string, uploadId: string | null): Promise<IngestRecord | null> {
  if (!uploadId) return null;
  try {
    const r = await pool.query<{ filename: string; mime_type: string | null }>(
      `SELECT filename, mime_type FROM hub_uploads WHERE tenant_id = $1 AND id = $2::uuid`,
      [tenantId, uploadId],
    );
    const row = r.rows[0];
    return row ? { filename: row.filename, mimeType: row.mime_type } : null;
  } catch (err) {
    console.warn("[api/namespace/files/:id GET] ingest record lookup skipped", err);
    return null;
  }
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;

  const { id } = await params;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }

  try {
    const row = await withTenantContext(ctx.tenantId, async (c) => {
      const res = await c.query<FileContentRow>(
        `SELECT id, filename, mime_type, content, upload_id::text AS upload_id
         FROM namespace_direct_uploads
         WHERE id = $1 AND tenant_id = $2`,
        [id, ctx.tenantId],
      );
      return res.rows[0] ?? null;
    });

    if (!row) {
      return NextResponse.json({ error: "file not found" }, { status: 404 });
    }

    const safeFilename = encodeURIComponent(row.filename).replace(/%20/g, " ");
    const ingest = row.mime_type === "application/pdf" ? null : await ingestRecordOf(ctx.tenantId, row.upload_id);
    const contentType = servedType(row, ingest);
    const disposition = INLINE_MIME_SAFELIST.has(contentType) ? "inline" : "attachment";
    return new Response(new Uint8Array(row.content), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `${disposition}; filename="${safeFilename}"`,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    console.error("[api/namespace/files/:id GET]", err);
    return NextResponse.json({ error: "Download failed" }, { status: 500 });
  }
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }
  const ctx = await sessionOr401();
  if (ctx instanceof NextResponse) return ctx;

  const { id } = await params;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "invalid id" }, { status: 400 });
  }

  try {
    const outcome = await withTenantContext(ctx.tenantId, async (c) => {
      // Verified documents are retained forever — refuse before touching the
      // row. (Migration 059's BEFORE DELETE trigger is the DB-layer backstop.)
      const check = await c.query<{ verified: boolean }>(
        `SELECT verified FROM namespace_direct_uploads
         WHERE id = $1 AND tenant_id = $2`,
        [id, ctx.tenantId],
      );
      if (check.rows.length === 0) return "not_found" as const;
      if (check.rows[0].verified) return "verified" as const;

      const res = await c.query(
        `DELETE FROM namespace_direct_uploads
         WHERE id = $1 AND tenant_id = $2 AND verified = false`,
        [id, ctx.tenantId],
      );
      return (res.rowCount ?? 0) > 0 ? ("deleted" as const) : ("not_found" as const);
    });

    if (outcome === "not_found") {
      return NextResponse.json({ error: "file not found" }, { status: 404 });
    }
    if (outcome === "verified") {
      return NextResponse.json(
        { error: "verified_retention", message: "This document is verified and retained forever. Un-verify it first." },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[api/namespace/files/:id DELETE]", err);
    return NextResponse.json({ error: "Delete failed" }, { status: 500 });
  }
}
