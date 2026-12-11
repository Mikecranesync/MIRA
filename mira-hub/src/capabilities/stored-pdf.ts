/**
 * Whether a stored workspace file is a PDF, for pending-manual recovery (the
 * node file list's `pdf` flag) and the byte route's served type. One decision
 * for both, so a file is never offered as a manual and then served as
 * something else.
 *
 * Neither the stored type nor the stored name is proof on its own: identical
 * bytes reuse the row first parked under another name and type (#6511), a text
 * note can sit under a .pdf name (#6512), a PDF can arrive typed text/plain
 * (#6515), and a typeless text note can quote the PDF marker (#6516).
 *
 * - Indexed file (it has a document): the document's own ingest record decides.
 *   The node upload route reads a file as a PDF exactly when the incoming type
 *   is application/pdf or the incoming name ends in .pdf, and the linked
 *   document only exists because that reading succeeded. A file indexed as
 *   text is never a PDF, whatever its bytes quote.
 * - Not indexed yet (being read, or the read failed): the bytes decide, and
 *   only structurally: a PDF header in the first 1024 bytes AND an end-of-file
 *   marker in the last 1024 (where PDF readers look for each), on a row whose
 *   stored type or name could have been read as a PDF.
 */

export const PDF_PROBE_BYTES = 1024;

const PDF_HEADER = Buffer.from("%PDF-");
const PDF_EOF = Buffer.from("%%EOF");

/** A stored type that could hold a PDF read by the upload route. */
const PDF_CANDIDATE_TYPES = new Set(["application/pdf", "application/octet-stream"]);

/** The incoming name and type a document was ingested under (hub_uploads). */
export type IngestRecord = { filename: string; mimeType: string | null };

/** The node upload route's own PDF choice (POST /api/namespace/node/[id]/files, isPdf). */
export function ingestedAsPdf(rec: IngestRecord): boolean {
  return rec.mimeType === "application/pdf" || rec.filename.toLowerCase().endsWith(".pdf");
}

/** A PDF header in the first bytes and an end-of-file marker in the last bytes. */
export function hasPdfStructure(head: Buffer, tail: Buffer): boolean {
  return (
    head.subarray(0, PDF_PROBE_BYTES).includes(PDF_HEADER) &&
    tail.subarray(Math.max(0, tail.length - PDF_PROBE_BYTES)).includes(PDF_EOF)
  );
}

export function storedFileIsPdf(f: {
  mimeType: string | null;
  filename: string;
  /** The file has a linked document (upload_id). */
  indexed: boolean;
  /** That document's ingest record; null when it could not be read. */
  ingest: IngestRecord | null;
  /** First and last PDF_PROBE_BYTES of the content (only needed when not indexed). */
  head: Buffer | null;
  tail: Buffer | null;
}): boolean {
  if (f.indexed) return f.ingest !== null && ingestedAsPdf(f.ingest);
  const candidate =
    PDF_CANDIDATE_TYPES.has(f.mimeType ?? "") || f.filename.toLowerCase().endsWith(".pdf");
  if (!candidate || !f.head || !f.tail) return false;
  return hasPdfStructure(f.head, f.tail);
}
