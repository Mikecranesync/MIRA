import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { sessionOr401 } from "@/lib/session";
import { withTenantContext } from "@/lib/tenant-context";
import { ingestPdfToNode, ingestTextToNode, deleteOrphanNodeIngest } from "@/lib/node-knowledge-ingest";
import { findDuplicateUpload } from "@/lib/uploads";
import pool from "@/lib/db";
import { PDF_PROBE_BYTES, storedFileIsPdf, type IngestLookup, type IngestRecord } from "@/capabilities/stored-pdf";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from "@/lib/config";
import {
  parkOrReuseFile,
  linkFileToUpload,
  attachFileToTargets,
  fileCapability,
  claimIngest,
  releaseIngestClaim,
} from "@/lib/workspace-files";

export const dynamic = "force-dynamic";

// Types we recognize well enough to keep their declared MIME. Everything else
// is RETAINED (a maintenance workspace holds arbitrary files) but normalized to
// application/octet-stream so it is parked as capability "stored": never
// indexed, never rendered inline, download-only. The only hard rejection left
// on this door is the size limit.
const KNOWN_MIME_PREFIXES = [
  "application/pdf",
  "image/",
  "text/",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.",
];

const MAX_BYTES = MAX_UPLOAD_BYTES;

function isKnownMime(mime: string): boolean {
  return KNOWN_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

interface FileRow {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: string;
  source: "direct" | "upload";
  created_at: string;
  upload_id: string | null;
  verified: boolean;
  pdf_head: Buffer | null;
  pdf_tail: Buffer | null;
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
    const files = await withTenantContext(ctx.tenantId, async (c) => {
      // Verify node belongs to this tenant.
      const nodeCheck = await c.query(
        `SELECT id FROM kg_entities WHERE id = $1 AND tenant_id = $2`,
        [id, ctx.tenantId],
      );
      if (nodeCheck.rows.length === 0) return null;

      // Parked originals — never select content.
      //
      // #3396: filing lives in workspace_file_links since migration 075, and
      // `node_id` is only "the legacy single-node column ... kept in sync for
      // backward compat" (parkOrReuseFile). Listing by node_id alone hid two
      // whole classes of file:
      //   * a file whose bytes were already parked elsewhere — parkOrReuseFile
      //     returns reused:true and never moves node_id, so the second folder's
      //     filing exists ONLY as a link;
      //   * a file parked with no node at all — POST /api/files parks first and
      //     files afterwards, which is why migration 082 made node_id nullable.
      // Both were invisible here while node chat and RAG could see them, because
      // those paths already read the link table.
      //
      // EXISTS rather than a JOIN so a file with several links to the same node
      // cannot multiply into duplicate rows.
      //
      // Tenant scoping is deliberately belt-and-braces. workspace_file_links has
      // NO foreign key on target_id — 075 delegates ownership to per-target
      // validators — so a forged link can name any node id. Measured under
      // mutation: RLS (this runs inside withTenantContext, SET LOCAL ROLE
      // factorylm_app) is what actually blocks the cross-tenant row today; the
      // explicit tenant predicates below are defence in depth, and become the
      // ONLY guard the moment anyone moves this query to the raw owner pool,
      // which is BYPASSRLS. Keep both.
      const directRes = await c.query<FileRow>(
        `SELECT u.id, u.filename, u.mime_type, u.size_bytes::text, 'direct' AS source,
                u.created_at, u.upload_id::text AS upload_id, u.verified,
                -- #6515/#6516: the first and last bytes of a file that has no
                -- document yet, for the structural PDF check (stored-pdf.ts). An
                -- indexed file is decided by its document's ingest record, so its
                -- bytes are not read at all.
                CASE WHEN u.upload_id IS NULL THEN substring(u.content FROM 1 FOR $3) END AS pdf_head,
                CASE WHEN u.upload_id IS NULL
                     THEN substring(u.content FROM greatest(octet_length(u.content) - $3 + 1, 1)) END AS pdf_tail
         FROM namespace_direct_uploads u
         WHERE u.tenant_id = $2
           AND (
             u.node_id = $1
             OR EXISTS (
               SELECT 1
                 FROM workspace_file_links l
                WHERE l.file_id = u.id
                  AND l.tenant_id = u.tenant_id
                  AND l.target_type = 'namespace_node'
                  AND l.target_id = $1::uuid
             )
           )
         ORDER BY u.created_at DESC`,
        [id, ctx.tenantId, PDF_PROBE_BYTES],
      );

      return directRes.rows.map((r) => ({
        id: r.id,
        filename: r.filename,
        mime_type: r.mime_type,
        size_bytes: Number(r.size_bytes),
        source: r.source,
        created_at: r.created_at,
        verified: r.verified === true,
        indexed: r.upload_id !== null,
        upload_id: r.upload_id,
        pdf_head: r.pdf_head,
        pdf_tail: r.pdf_tail,
      }));
    });

    if (files === null) {
      return NextResponse.json({ error: "node not found" }, { status: 404 });
    }

    // #1900: also list PDFs indexed into this node (hub_uploads v2 attach) so a
    // folder holding a citable manual doesn't read "0 files / No files attached".
    // hub_uploads is an app-pool table (no RLS) — query on the owner pool. Since
    // the filing cabinet parks the original bytes alongside ingest, a document
    // usually appears as a `direct` row carrying upload_id; only legacy uploads
    // (pre-parking) surface here as read-only `upload` rows (no bytes to
    // download/delete). A failure must never break the panel.
    const parkedUploadIds = new Set(files.map((f) => f.upload_id).filter(Boolean));
    let indexed: Array<{
      id: string;
      filename: string;
      mime_type: string;
      size_bytes: number;
      source: "upload";
      created_at: string;
      verified: boolean;
      indexed: boolean;
    }> = [];
    try {
      const r = await pool.query<{
        id: string;
        filename: string;
        mime_type: string;
        size_bytes: string;
        created_at: string;
      }>(
        `SELECT id::text AS id,
                filename,
                COALESCE(mime_type, 'application/pdf') AS mime_type,
                COALESCE(size_bytes, 0)::text AS size_bytes,
                created_at
           FROM hub_uploads
          WHERE tenant_id = $1
            AND kg_entity_id = $2
            AND status = 'parsed'
            AND kind = 'document'
          ORDER BY created_at DESC`,
        [ctx.tenantId, id],
      );
      indexed = r.rows
        .filter((row) => !parkedUploadIds.has(row.id))
        .map((row) => ({
          id: row.id,
          filename: row.filename,
          mime_type: row.mime_type,
          size_bytes: Number(row.size_bytes),
          source: "upload" as const,
          created_at: row.created_at,
          verified: false,
          indexed: true,
        }));
    } catch (err) {
      console.warn("[api/namespace/node/:id/files] indexed list skipped", err);
    }

    // #6515/#6516: the ingest record (incoming name and type) of each indexed
    // file's document, which says whether it was read as a PDF. hub_uploads has
    // no grant for the tenant role, so this runs on the owner pool with an
    // explicit tenant predicate. A failed read never breaks the list.
    // #6520: it never answers either. An indexed file then reports pdf null
    // (unknown), so pending-manual recovery reports a failed check and keeps
    // the manual pending, instead of reading "not a PDF" and hiding it.
    const ingestRecords = new Map<string, IngestRecord>();
    let lookupFailed = false;
    const uploadIds = [...parkedUploadIds] as string[];
    if (uploadIds.length > 0) {
      try {
        const r = await pool.query<{ id: string; filename: string; mime_type: string | null }>(
          `SELECT id::text AS id, filename, mime_type
             FROM hub_uploads
            WHERE tenant_id = $1
              AND id = ANY($2::uuid[])`,
          [ctx.tenantId, uploadIds],
        );
        for (const row of r.rows) ingestRecords.set(row.id, { filename: row.filename, mimeType: row.mime_type });
      } catch (err) {
        console.warn("[api/namespace/node/:id/files] ingest record lookup failed", err);
        lookupFailed = true;
      }
    }
    // #6521: a file whose document was deleted keeps a stale upload_id (no
    // foreign key). Its bytes are not read here: recovery could only offer a
    // document that no longer exists, so it is listed as not a PDF. The byte
    // route still serves it by its bytes.
    const ingestOf = (uploadId: string): IngestLookup =>
      lookupFailed ? "failed" : ingestRecords.get(uploadId) ?? "missing";

    // Strip the internal join key and byte slices before responding.
    const direct = files.map((f) => ({
      id: f.id,
      filename: f.filename,
      mime_type: f.mime_type,
      size_bytes: f.size_bytes,
      source: f.source,
      created_at: f.created_at,
      verified: f.verified,
      indexed: f.indexed,
      pdf: storedFileIsPdf({
        mimeType: f.mime_type,
        filename: f.filename,
        indexed: f.upload_id !== null,
        ingest: f.upload_id ? ingestOf(f.upload_id) : null,
        head: f.pdf_head,
        tail: f.pdf_tail,
      }),
    }));
    return NextResponse.json({ files: [...indexed, ...direct] });
  } catch (err) {
    console.error("[api/namespace/node/:id/files GET]", err);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }
}

/** Map a server-side ingest error to a message the panel can show verbatim. */
function friendlyIngestError(msg: string): string {
  // ARPK 1c: zero extractable text is a property of the file — name it, don't
  // hide it behind the generic "couldn't read" (checked FIRST: the raw message
  // would otherwise be swallowed by broader patterns below).
  if (/no extractable text/i.test(msg)) {
    return "This PDF has no extractable text — it appears to be scanned or image-only. OCR isn't supported yet, so it can't be indexed for chat; the original file is kept.";
  }
  if (/unpdf\/pdfjs|Serverless PDF\.js bundle|Cannot find module/i.test(msg)) {
    return "PDF processing is temporarily unavailable on the server. Please try again shortly.";
  }
  if (/Invalid PDF|getDocument|extractText|XRef|FormatError/i.test(msg)) {
    return "We couldn't read this PDF — it may be image-only, encrypted, or corrupted. Try a text-based PDF.";
  }
  if (/permission denied|does not exist|violates|constraint/i.test(msg)) {
    return "Server storage error while saving the document. The error has been logged.";
  }
  return "Couldn't process this file. The error has been logged — please try again.";
}

export async function POST(
  req: Request,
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

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart/form-data" }, { status: 400 });
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "file field is required" }, { status: 422 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: `file exceeds ${MAX_UPLOAD_MB} MB limit` }, { status: 413 });
  }

  // Unknown types are kept, not rejected — normalized to octet-stream so the
  // capability model parks them as "stored" (see KNOWN_MIME_PREFIXES above).
  const declaredMime = file.type || "application/octet-stream";
  const mimeRaw = isKnownMime(declaredMime) ? declaredMime : "application/octet-stream";

  const buffer = Buffer.from(await file.arrayBuffer());
  const isPdf = mimeRaw === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  // Plain text is indexable too (copied-text source door): the bytes ARE the
  // text — no extraction, single-page chunking via writeTextChunksForNode.
  const isText =
    mimeRaw.startsWith("text/plain") ||
    file.name.toLowerCase().endsWith(".txt") ||
    file.name.toLowerCase().endsWith(".md");

  try {
    // Validate the node belongs to the tenant + read its UNS path.
    const node = await withTenantContext(ctx.tenantId, async (c) => {
      const r = await c.query<{ id: string; uns_path: string | null }>(
        `SELECT id, uns_path::text AS uns_path FROM kg_entities WHERE id = $1 AND tenant_id = $2`,
        [id, ctx.tenantId],
      );
      return r.rows[0] ?? null;
    });
    if (!node) {
      return NextResponse.json({ error: "node not found" }, { status: 404 });
    }

    // Filing cabinet: park the original bytes FIRST, for every upload — through
    // the canonical Files service (075), which resolves identical bytes to the
    // EXISTING canonical file instead of parking a second blob. The document is
    // kept even when downstream indexing fails (an image-only PDF used to 500
    // and be lost entirely) — the cabinet never loses a file it accepted.
    const park = await parkOrReuseFile({
      tenantId: ctx.tenantId,
      filename: file.name,
      mimeType: mimeRaw,
      sizeBytes: file.size,
      buffer,
      createdBy: ctx.userId,
      nodeId: id,
    });
    const directId = park.fileId;

    // Every upload files the canonical file at THIS node. Attaching is
    // idempotent (unique relationship constraint), and a link failure must
    // never lose the parked bytes.
    try {
      await attachFileToTargets(
        ctx.tenantId,
        directId,
        [{ targetType: "namespace_node", targetId: id, isPrimary: false }],
        { createdBy: ctx.userId },
      );
    } catch (err) {
      console.warn("[api/namespace/node/:id/files POST] node link skipped", err);
    }

    // Exact bytes already parsed for this tenant → reuse the existing document.
    // No re-parse, no re-chunk, no re-embed; the file is simply now ALSO filed
    // here (the link above did that).
    if (park.reused && park.uploadId !== null) {
      return NextResponse.json(
        {
          ok: true,
          indexed: true,
          duplicate: true,
          uploadId: park.uploadId,
          fileId: directId,
          file: {
            id: directId,
            filename: file.name,
            size_bytes: file.size,
            capability: fileCapability(mimeRaw, file.name),
          },
        },
        { status: 200 },
      );
    }

    // Indexable docs (PDF + plain text) → mira-ingest-v2 path: chunk into
    // knowledge_entries attached to this node. Re-readable + citable via chat.
    if (isPdf || isText) {
      // Atomic ingestion claim (Codex round 2, 2026-08-16): close the same
      // check-then-ingest race the confirm route had.
      const claim = await claimIngest(ctx.tenantId, directId);
      if (!claim.claimed) {
        if (claim.reason === "already_ingested" && claim.uploadId) {
          return NextResponse.json(
            { ok: true, indexed: true, duplicate: true, uploadId: claim.uploadId, fileId: directId },
            { status: 200 },
          );
        }
        return NextResponse.json(
          { ok: true, indexed: false, indexing: true, fileId: directId },
          { status: 202 },
        );
      }
      try {
        // #5318: a completed document can outlive a failed final file link.
        // Read AFTER acquiring the claim: another worker may have completed
        // indexing while this request was parking. Reconcile the same scoped
        // document instead of returning early or creating another chunk set.
        let duplicateUpload: Awaited<ReturnType<typeof findDuplicateUpload>> = null;
        const contentSha256 = createHash("sha256").update(buffer).digest("hex");
        if (isPdf) {
          try {
            duplicateUpload = await findDuplicateUpload(ctx.tenantId, contentSha256, id);
          } catch (err) {
            console.warn("[api/namespace/node/:id/files POST] dedup lookup skipped", err);
            // This retained file may already have an index. Preserve its bytes
            // for retry; a failed read cannot justify creating another index.
            // First-time uploads retain their best-effort fallback.
            if (park.reused) throw err;
          }
        }
        const ingest = isPdf ? ingestPdfToNode : ingestTextToNode;
        const { uploadId, chunkCount } = duplicateUpload
          ? { uploadId: duplicateUpload.id, chunkCount: duplicateUpload.kbChunkCount }
          : await ingest({
              tenantId: ctx.tenantId,
              nodeId: id,
              unsPath: node.uns_path,
              filename: file.name,
              mimeType: mimeRaw,
              sizeBytes: file.size,
              buffer,
              contentSha256,
            });
        // Link the parked original to its indexed upload so the panel shows ONE
        // row per document (downloadable AND citable) and the tree doesn't
        // double-count it. Token-fenced against stale-window takeover.
        const won = await linkFileToUpload(ctx.tenantId, directId, uploadId, claim.claimToken);
        if (!won) {
          // Only this request's new chunk set is ours to remove. A reused
          // completed document may already serve another supported consumer.
          if (!duplicateUpload) await deleteOrphanNodeIngest(ctx.tenantId, uploadId, directId);
          return NextResponse.json(
            { ok: true, indexed: false, indexing: true, fileId: directId },
            { status: 202 },
          );
        }
        return NextResponse.json(
          {
            ok: true,
            indexed: true,
            ...(duplicateUpload ? { duplicate: true } : {}),
            uploadId,
            chunkCount,
            fileId: directId,
            file: {
              id: directId,
              filename: file.name,
              size_bytes: file.size,
              capability: fileCapability(mimeRaw, file.name),
            },
          },
          { status: duplicateUpload ? 200 : 201 },
        );
      } catch (err) {
        await releaseIngestClaim(ctx.tenantId, directId, claim.claimToken).catch(() => {});
        // The original is already parked — the file is NOT lost. Report the
        // indexing failure honestly (#1899: visible, durable) without failing
        // the upload.
        console.error("[api/namespace/node/:id/files POST] ingest failed (file kept)", err);
        return NextResponse.json(
          {
            ok: true,
            indexed: false,
            warning: friendlyIngestError((err as Error)?.message ?? ""),
            fileId: directId,
            file: {
              id: directId,
              filename: file.name,
              size_bytes: file.size,
              capability: fileCapability(mimeRaw, file.name),
            },
          },
          { status: 201 },
        );
      }
    }

    return NextResponse.json(
      {
        ok: true,
        indexed: false,
        fileId: directId,
        file: {
          id: directId,
          filename: file.name,
          size_bytes: file.size,
          capability: fileCapability(mimeRaw, file.name),
        },
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[api/namespace/node/:id/files POST]", err);
    // #1899: a 500 must NOT render as "nothing happened". Return a specific,
    // actionable message (the client surfaces body.error in a toast + a durable
    // error row), while the full error stays server-side in the log above.
    const msg = (err as Error)?.message ?? "";
    let userError = "Couldn't save this file. The error has been logged — please try again.";
    if (/permission denied|does not exist|violates|constraint/i.test(msg)) {
      userError = "Server storage error while saving the document. The error has been logged.";
    }
    return NextResponse.json({ error: userError }, { status: 500 });
  }
}
