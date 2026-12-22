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

export function verifyOfflineOemPage(
  page: OfflineOemPageData | null | undefined,
): OfflinePageVerification {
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
  return { valid: true, digest: expected, page };
}

export interface OfflineCitedOemPageProps {
  readonly citation: ManualCitation;
  readonly onOpenFullViewer?: () => void;
}

export function OfflineCitedOemPage({ citation, onOpenFullViewer }: OfflineCitedOemPageProps) {
  const check = verifyOfflineOemPage(citation.offlinePage);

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
      <p className="osm-mono" data-testid="osm-offline-page-provenance">
        {page.chapterLabel} · Printed p. {page.printedPageLabel} (PDF #{page.pageNumber})
        {page.faultCode ? ` · Code: ${page.faultCode}` : ""} · PDF SHA-256:{" "}
        {page.pdfSha256.slice(0, 12)}… · Page Digest: {digest.slice(0, 12)}…
      </p>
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
