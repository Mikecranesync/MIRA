/**
 * Offline digest-verified OEM manual cited page renderer (P1-09).
 *
 * Verifies the cited page's SHA-256 `contentDigest` and `pdfSha256` completely offline
 * (zero network requests, zero `fetch` calls) and renders the verified OEM page content
 * alongside the unsaved passdown draft on the same phone screen. Surfaces an honest
 * unavailable/unverified state whenever offline page data or digest verification fails.
 */

import type { ManualCitation, OfflineOemPageData } from "./state-machine";

const HEX64_RE = /^[0-9a-f]{64}$/i;

// Pure deterministic SHA-256 (FIPS 180-4) so offline digest verification works
// synchronously with zero network and zero WebCrypto/environment flakiness.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256HexOffline(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Compute canonical SHA-256 digest matching backend `compute_offline_page_digest(...)`.
 * Keys are sorted strictly alphabetically to match Python `json.dumps(..., sort_keys=True, separators=(",", ":"))`.
 */
export function computeOfflineOemPageDigest(
  page: Omit<OfflineOemPageData, "contentDigest">,
): string {
  const canonicalJson = JSON.stringify({
    chapterLabel: String(page.chapterLabel ?? ""),
    edition: String(page.edition ?? ""),
    entryId: String(page.entryId ?? ""),
    excerpt: String(page.excerpt ?? ""),
    faultCode: String(page.faultCode ?? ""),
    manufacturer: String(page.manufacturer ?? ""),
    model: String(page.model ?? ""),
    nonClaims: String(page.nonClaims ?? ""),
    pageNumber: Number(page.pageNumber ?? 0),
    pdfSha256: String(page.pdfSha256 ?? ""),
    printedPageLabel: String(page.printedPageLabel ?? ""),
    publicationId: String(page.publicationId ?? ""),
    safetyNotes: String(page.safetyNotes ?? ""),
    sourceUrl: String(page.sourceUrl ?? ""),
  });
  return sha256HexOffline(canonicalJson);
}

export type OfflinePageVerification =
  | { readonly valid: true; readonly digest: string; readonly page: OfflineOemPageData }
  | { readonly valid: false; readonly reason: string };

function normalizeBindingText(value: string | undefined | null): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function citationModelMatchesPage(
  citationModel: string,
  pageManufacturer: string,
  pageModel: string,
): boolean {
  const c = normalizeBindingText(citationModel);
  const m = normalizeBindingText(pageModel);
  const full = normalizeBindingText(`${pageManufacturer} ${pageModel}`);
  if (!c || !m) return false;
  return c === m || c === full;
}

function escapeSvgXml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapSvgLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length >= maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function buildOfflineReferenceSheetSvgDataUri(page: OfflineOemPageData, digest: string): string {
  const header = `${page.manufacturer} ${page.model} · ${page.edition}`;
  const subheader = `${page.chapterLabel} · Printed p. ${page.printedPageLabel} (PDF #${page.pageNumber})`;
  const codeLine = page.faultCode ? `Fault / Parameter: ${page.faultCode}` : `Entry: ${page.entryId}`;
  const excerptLines = wrapSvgLines(page.excerpt, 62, 4);
  const excerptSvg = excerptLines
    .map(
      (line, idx) =>
        `<text x="20" y="${124 + idx * 18}" font-family="monospace" font-size="11" fill="#1e293b">${escapeSvgXml(line)}</text>`,
    )
    .join("");
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="520" height="230" viewBox="0 0 520 230">',
    '<rect x="1" y="1" width="518" height="228" rx="8" fill="#f8fafc" stroke="#94a3b8" stroke-width="2"/>',
    '<rect x="1" y="1" width="518" height="44" rx="8" fill="#0f172a"/>',
    `<text x="20" y="20" font-family="sans-serif" font-size="12" font-weight="bold" fill="#f8fafc">${escapeSvgXml(header)}</text>`,
    `<text x="20" y="36" font-family="monospace" font-size="10" fill="#cbd5e1">${escapeSvgXml(subheader)}</text>`,
    `<text x="20" y="68" font-family="sans-serif" font-size="11" font-weight="bold" fill="#0f172a">CURATED OEM SUMMARY SHEET (VERIFIED AGAINST SOURCE PDF DIGEST)</text>`,
    `<text x="20" y="88" font-family="monospace" font-size="11" fill="#334155">${escapeSvgXml(codeLine)} · ${escapeSvgXml(page.publicationId)}</text>`,
    '<line x1="20" y1="98" x2="500" y2="98" stroke="#cbd5e1" stroke-width="1"/>',
    excerptSvg,
    '<line x1="20" y1="196" x2="500" y2="196" stroke="#cbd5e1" stroke-width="1"/>',
    `<text x="20" y="214" font-family="monospace" font-size="9" fill="#475569">PDF SHA-256: ${escapeSvgXml(page.pdfSha256.slice(0, 20))}... · Bundle Digest: ${escapeSvgXml(digest.slice(0, 20))}...</text>`,
    "</svg>",
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function verifyOfflineOemPage(
  citationOrPage: ManualCitation | OfflineOemPageData | null | undefined,
): OfflinePageVerification {
  const isCitation =
    citationOrPage !== null &&
    citationOrPage !== undefined &&
    "id" in citationOrPage &&
    "available" in citationOrPage;
  const citation: ManualCitation | null = isCitation ? citationOrPage : null;
  const page: OfflineOemPageData | null | undefined = isCitation
    ? citationOrPage.offlinePage
    : citationOrPage;

  if (!page) {
    return {
      valid: false,
      reason: "Offline cited OEM page bundle is not attached for this citation.",
    };
  }
  if (!HEX64_RE.test(page.pdfSha256)) {
    return {
      valid: false,
      reason: "Source OEM PDF SHA-256 digest is missing or invalid.",
    };
  }
  if (!/^https:\/\//i.test(page.sourceUrl)) {
    return {
      valid: false,
      reason: "Official OEM source URL is missing or not HTTPS.",
    };
  }
  if (!page.excerpt.trim()) {
    return {
      valid: false,
      reason: "Offline OEM page excerpt is empty.",
    };
  }
  if (!HEX64_RE.test(page.contentDigest)) {
    return {
      valid: false,
      reason: "Offline OEM page content digest is missing or malformed.",
    };
  }
  const expected = computeOfflineOemPageDigest(page);
  if (expected.toLowerCase() !== page.contentDigest.toLowerCase()) {
    return {
      valid: false,
      reason: "Offline OEM page digest check failed — unverified page content withheld.",
    };
  }

  // Strictly verify the offline bundle binds to the enclosing ManualCitation so a
  // valid bundle from another page or model can never render under a mismatched citation.
  if (citation) {
    if (page.entryId !== citation.id) {
      return {
        valid: false,
        reason: `Offline OEM page entryId (${page.entryId}) does not match citation (${citation.id}).`,
      };
    }
    if (page.pageLabel !== citation.pageLabel) {
      return {
        valid: false,
        reason: `Offline OEM page label (${page.pageLabel}) does not match cited page (${citation.pageLabel}).`,
      };
    }
    if (citation.printedPageLabel && page.printedPageLabel !== citation.printedPageLabel) {
      return {
        valid: false,
        reason: `Offline OEM printed page (${page.printedPageLabel}) does not match cited page (${citation.printedPageLabel}).`,
      };
    }
    if (citation.pageNumber !== undefined && page.pageNumber !== citation.pageNumber) {
      return {
        valid: false,
        reason: `Offline OEM PDF page number (${page.pageNumber}) does not match citation (${citation.pageNumber}).`,
      };
    }
    if (citation.edition && page.edition !== citation.edition) {
      return {
        valid: false,
        reason: `Offline OEM manual edition (${page.edition}) does not match citation (${citation.edition}).`,
      };
    }
    if (citation.publicationId && page.publicationId !== citation.publicationId) {
      return {
        valid: false,
        reason: `Offline OEM publicationId (${page.publicationId}) does not match citation (${citation.publicationId}).`,
      };
    }
    if (
      citation.model &&
      !citationModelMatchesPage(citation.model, page.manufacturer, page.model)
    ) {
      return {
        valid: false,
        reason: `Offline OEM model (${page.manufacturer} ${page.model}) does not match citation (${citation.model}).`,
      };
    }
    if (
      citation.pdfSha256 &&
      page.pdfSha256.toLowerCase() !== citation.pdfSha256.toLowerCase()
    ) {
      return {
        valid: false,
        reason: "Offline OEM PDF SHA-256 does not match the enclosing citation.",
      };
    }
    if (
      citation.documentHash &&
      HEX64_RE.test(citation.documentHash) &&
      page.pdfSha256.toLowerCase() !== citation.documentHash.toLowerCase()
    ) {
      return {
        valid: false,
        reason: "Offline OEM PDF SHA-256 does not match the citation documentHash.",
      };
    }
    const enclosingSourceUrl = citation.sourceUrl || citation.fileUrl;
    if (enclosingSourceUrl && page.sourceUrl !== enclosingSourceUrl) {
      return {
        valid: false,
        reason: "Offline OEM source URL does not match the enclosing citation.",
      };
    }
  }

  return { valid: true, digest: expected, page };
}

export interface OfflineCitedOemPageProps {
  readonly citation: ManualCitation;
  readonly onOpenFullViewer?: () => void;
}

export function OfflineCitedOemPage({ citation, onOpenFullViewer }: OfflineCitedOemPageProps) {
  const check = verifyOfflineOemPage(citation);

  if (!check.valid) {
    return (
      <div
        className="osm-banner osm-banner--safety"
        data-testid="osm-offline-page-unavailable"
        data-citation-id={citation.id}
        role="status"
      >
        <p>
          <strong>Offline OEM Page Unavailable ({citation.model} · {citation.pageLabel}):</strong>{" "}
          {check.reason}
        </p>
      </div>
    );
  }

  const { page, digest } = check;
  const previewSvgUri = buildOfflineReferenceSheetSvgDataUri(page, digest);

  return (
    <article
      className="osm-card"
      data-testid="osm-offline-cited-page"
      data-citation-id={citation.id}
      data-verified="true"
    >
      <div className="osm-row">
        <h4>
          {page.manufacturer} {page.model} · {page.edition} · {page.pageLabel}
        </h4>
        <span className="osm-pill osm-pill--ok" data-testid="osm-offline-page-verified-badge">
          Digest Verified · Offline
        </span>
      </div>
      <p className="osm-muted" data-testid="osm-offline-page-summary-label">
        <strong>Curated OEM Summary (Verified Against Source PDF Digest)</strong> — offline
        reference sheet bound to {page.publicationId} printed p. {page.printedPageLabel}.
      </p>
      <div className="osm-card" data-testid="osm-offline-page-sheet">
        <img
          src={previewSvgUri}
          alt={`Offline reference sheet for ${page.manufacturer} ${page.model} ${page.pageLabel}`}
          data-testid="osm-offline-page-preview"
          style={{ width: "100%", height: "auto", display: "block", borderRadius: 6 }}
        />
        <p className="osm-mono" data-testid="osm-offline-page-provenance">
          {page.chapterLabel} · Printed p. {page.printedPageLabel} (PDF #{page.pageNumber})
          {page.faultCode ? ` · Code: ${page.faultCode}` : ""} · PDF SHA-256:{" "}
          {page.pdfSha256.slice(0, 12)}… · Page Digest: {digest.slice(0, 12)}…
        </p>
      </div>
      <div className="osm-card" data-testid="osm-offline-page-body">
        <p>{page.excerpt}</p>
        {page.safetyNotes ? (
          <p className="osm-banner osm-banner--safety" data-testid="osm-offline-page-safety">
            <strong>Safety / LOTO:</strong> {page.safetyNotes}
          </p>
        ) : null}
        {page.nonClaims ? (
          <p className="osm-muted" data-testid="osm-offline-page-nonclaims">
            <strong>Scope limit:</strong> {page.nonClaims}
          </p>
        ) : null}
      </div>
      {onOpenFullViewer ? (
        <button type="button" className="osm-btn" onClick={onOpenFullViewer}>
          Open Full Manual Viewer ({page.pageLabel})
        </button>
      ) : null}
    </article>
  );
}
