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
 *   text is never a PDF, whatever its bytes quote or its stored type says
 *   (#6519: a note first parked as application/pdf).
 * - Not indexed yet (being read, or the read failed), or its ingest record was
 *   deleted (#6521: upload_id has no foreign key, so it can point at nothing):
 *   the bytes decide, and only structurally: a PDF header in the first 1024
 *   bytes AND an end-of-file marker in the last 1024 (where PDF readers look
 *   for each), on a row whose stored type or name could have been read as a PDF.
 * - Indexed, but the ingest record could not be read (#6520): unknown (null).
 *   A failed lookup is never an answer; each caller says what it does instead.
 * - #6527: for a linked original (it has a document) whose record is gone or
 *   unreadable, the stored name and type are not a gate. Dedup keeps the row
 *   first parked under another name and type, so a PDF first saved as
 *   manual.txt / text/plain keeps that metadata after a later PDF upload. The
 *   PDF structure alone decides (linkedBytesArePdf).
 */

export const PDF_PROBE_BYTES = 1024;

const PDF_HEADER = Buffer.from("%PDF-");
const PDF_EOF = Buffer.from("%%EOF");

/** A stored type that could hold a PDF read by the upload route. */
const PDF_CANDIDATE_TYPES = new Set(["application/pdf", "application/octet-stream"]);

/** The incoming name and type a document was ingested under (hub_uploads). */
export type IngestRecord = { filename: string; mimeType: string | null };

/**
 * The result of reading a file's ingest record: the record, "missing" when the
 * read succeeded and found none (the document was deleted), or "failed" when
 * the read itself failed.
 */
export type IngestLookup = IngestRecord | "missing" | "failed";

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

/** A PDF file starts with its header (after optional whitespace) ... */
const PDF_LEADING = /^\s*%PDF-\d\.\d/;
/** ... and ends with its cross-reference pointer and end-of-file marker. */
const PDF_TRAILING = /startxref\s+\d+\s+%%EOF\s*$/;

/**
 * #6527: a linked original with no readable ingest record is a PDF exactly when
 * its bytes are laid out as a PDF file, whatever name and type its row kept.
 * Stricter than hasPdfStructure (#6539 F3): the header must open the file and
 * the file must end with startxref and %%EOF, so a note that merely quotes the
 * two markers keeps its stored type.
 */
export function linkedBytesArePdf(head: Buffer | null, tail: Buffer | null): boolean {
  if (!head || !tail) return false;
  return PDF_LEADING.test(head.subarray(0, PDF_PROBE_BYTES).toString("latin1")) &&
    PDF_TRAILING.test(tail.subarray(Math.max(0, tail.length - PDF_PROBE_BYTES)).toString("latin1"));
}

export function storedFileIsPdf(f: {
  mimeType: string | null;
  filename: string;
  /** The file has a linked document (upload_id). */
  indexed: boolean;
  /** That document's ingest record lookup; ignored when not indexed. */
  ingest: IngestLookup | null;
  /** First and last PDF_PROBE_BYTES of the content (needed when the bytes decide). */
  head: Buffer | null;
  tail: Buffer | null;
}): boolean | null {
  if (f.indexed) {
    if (f.ingest === "failed" || f.ingest === null) return null;
    if (f.ingest !== "missing") return ingestedAsPdf(f.ingest);
    return linkedBytesArePdf(f.head, f.tail);
  }
  const candidate =
    PDF_CANDIDATE_TYPES.has(f.mimeType ?? "") || f.filename.toLowerCase().endsWith(".pdf");
  if (!candidate || !f.head || !f.tail) return false;
  return hasPdfStructure(f.head, f.tail);
}
