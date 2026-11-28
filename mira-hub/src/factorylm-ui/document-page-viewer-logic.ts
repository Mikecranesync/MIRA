/**
 * Pure rules for the cited-page viewer (#5333). Kept free of the DOM so the
 * page's decisions (which file, which page, native viewer or drawn page, what
 * the technician is told) are testable without a browser.
 *
 * Why the viewer exists: Android Chrome has no inline PDF viewer
 * (`navigator.pdfViewerEnabled === false`). A framed PDF is swapped for a
 * `data:` placeholder, which the page CSP (`frame-src 'self'`) blocks, so the
 * source viewer showed "This content is blocked" on phones. Draw pages in an
 * embed or for an explicit citation. A standalone uncited file can open natively.
 */
import { API_BASE } from "@/lib/config";
import { isOemSourceAddress } from "@/capabilities/oem-source-hosts";

/** The same-origin page that shows one cited page of a parked document. */
export function viewerHref(fileId: string, page: number | null | undefined): string {
  const base = process.env.NEXT_PUBLIC_BASE_PATH ?? "/hub";
  const query = new URLSearchParams({ file: fileId });
  if (page && page > 0) query.set("page", String(page));
  return `${base}/v3/source/?${query.toString()}`;
}

/** The byte route of the parked original, at its cited page for a native viewer. */
export function nativeFileHref(fileId: string, page: number | null): string {
  return `${API_BASE}/api/namespace/files/${encodeURIComponent(fileId)}/${page ? `#page=${page}` : ""}`;
}

/** #6119: the same viewer for a public manufacturer manual, by its shared-library row id.
 *  The vendor's own address rides along (allowlisted hosts only) as the Open document fallback. */
export function viewerHrefForOem(entryId: string, page: number | null | undefined, sourceUrl?: string | null): string {
  const base = process.env.NEXT_PUBLIC_BASE_PATH ?? "/hub";
  const query = new URLSearchParams({ oem: entryId });
  if (page && page > 0) query.set("page", String(page));
  if (sourceUrl && isOemSourceAddress(sourceUrl)) query.set("src", sourceUrl);
  return `${base}/v3/source/?${query.toString()}`;
}

/** A parked upload (`?file=`) or a public manufacturer manual (`?oem=`, #6119). */
export type ViewerRequest =
  | { readonly fileId: string; readonly page: number | null }
  | { readonly oemId: string; readonly page: number | null; readonly sourceUrl?: string };

/** Reads `?file=…&page=…` or `?oem=…&page=…`. Neither, or both, is no request; a bad page is no page. */
export function parseViewerRequest(search: string): ViewerRequest | null {
  const params = new URLSearchParams(search);
  const fileId = (params.get("file") ?? "").trim();
  const oemId = (params.get("oem") ?? "").trim();
  if (fileId && oemId) return null;
  if (!fileId && !oemId) return null;
  const raw = params.get("page");
  const n = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const page = Number.isSafeInteger(n) && n > 0 ? n : null;
  if (fileId) return { fileId, page };
  const src = params.get("src") ?? "";
  return isOemSourceAddress(src) ? { oemId, page, sourceUrl: src } : { oemId, page };
}

/** The byte route the viewer reads, at the page for a native viewer. */
export function requestBytesHref(req: ViewerRequest, page: number | null): string {
  if ("fileId" in req) return nativeFileHref(req.fileId, page);
  return `${API_BASE}/api/oem-sources/${encodeURIComponent(req.oemId)}/${page ? `#page=${page}` : ""}`;
}

/** Open document: the vendor's own allowlisted address when known (never fetched, only linked),
 *  otherwise the byte route. A manual the Hub can't load still opens at the vendor. */
export function openDocumentHref(req: ViewerRequest, page: number | null): string {
  if ("oemId" in req && req.sourceUrl) {
    if (req.sourceUrl.includes("#") || !page) return req.sourceUrl;
    return `${req.sourceUrl}#page=${page}`;
  }
  return requestBytesHref(req, page);
}

/** The id the caption names: the parked file, or the manual's shared-library row. */
export function requestId(req: ViewerRequest): string {
  return "fileId" in req ? req.fileId : req.oemId;
}

/** The platform handles only a standalone opening with no cited page. */
export function viewerMode(
  pdfViewerEnabled: boolean | undefined,
  request: { readonly embedded: boolean; readonly page: number | null; readonly manufacturerManual?: boolean },
): "native" | "render" {
  // #6119 R2 F2: a manufacturer manual always stays in the viewer, so its edition line and the
  // vendor fallback stay on screen; only a parked upload may hand off to the native viewer.
  if (request.manufacturerManual) return "render";
  return pdfViewerEnabled === true && !request.embedded && request.page === null ? "native" : "render";
}

/** The page actually shown: the cited one when it exists, else the first. */
export function pageToShow(cited: number | null, numPages: number): { page: number; outOfRange: boolean } {
  if (cited === null) return { page: 1, outOfRange: false };
  if (cited > numPages) return { page: 1, outOfRange: true };
  return { page: cited, outOfRange: false };
}

/** `inline; filename="GS10 manual.pdf"` → `GS10 manual.pdf`. */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/i.exec(header);
  const name = (plain?.[1] ?? plain?.[2] ?? "").trim();
  if (!name) return null;
  // The file route percent-encodes the stored name (spaces left as spaces).
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

export function isPdf(contentType: string | null): boolean {
  return /^application\/pdf\b/i.test(contentType ?? "");
}

/** What the technician reads when the page cannot be shown. Plain words, one next step. */
export function failureMessage(status: number, manufacturerManual = false, errorCode: string | null = null): string {
  if (status === 401 || status === 403) return "You're signed out. Sign in again, then reopen this source.";
  // #6119 R2 F1: a citation saved while the viewer was on still opens here after it is switched off.
  if (status === 404 && manufacturerManual && errorCode === "oem_viewer_disabled") {
    return "The manual viewer is off here. Use Open document.";
  }
  // #6119: a manufacturer manual with no stored copy yet opens at the vendor instead.
  if (status === 404 && manufacturerManual) return "This manual isn't stored here yet. Use Open document.";
  // #6119 R2 F3: too many manuals being delivered at once.
  if (status === 503 && manufacturerManual) return "This manual is busy right now. Try again in a moment, or use Open document.";
  if (status === 404) return "This document is no longer in this workspace.";
  if (status === 502) return "This manual can't be loaded here. Use Open document.";
  return "This page couldn't be shown. Use Open document to try the file itself.";
}

/** The line that names exactly what is on screen: source, page and revision. */
export function pageCaption(name: string, page: number, numPages: number, fileId: string): string {
  return `${name} · page ${page} of ${numPages} · file ${fileId.slice(0, 8)}`;
}

/**
 * #6119: the stored copy of a manufacturer manual is the edition the crawler indexed, so the
 * viewer names it and the date it was read in. A parked upload is the customer's own file and
 * gets no line.
 */
export function oemEditionNotice(req: ViewerRequest, readInHeader: string | null): string | null {
  if (!("oemId" in req)) return null;
  const t = readInHeader ? Date.parse(readInHeader) : NaN;
  const when = Number.isFinite(t) ? `, edition read in ${new Date(t).toISOString().slice(0, 10)}` : "";
  return `Manufacturer's manual${when}.`;
}
