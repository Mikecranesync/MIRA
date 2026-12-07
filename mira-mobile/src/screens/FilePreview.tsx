// In-app preview of an AUTHENTICATED file's original bytes.
//
// Everything here starts from `requestBinary` — never `window.open(url)`. On
// native the session cookie lives in our persisted jar, so an external open of
// a Hub URL lands on a login page, and handing the cookie to an external
// browser would breach the ADR-0034 trust boundary. We fetch the bytes with
// the session we already hold, wrap them in a `blob:` URL (which carries no
// credentials and is scoped to this WebView), and render locally. No remote
// application UI is ever loaded into the shell.
//
import { useEffect, useState } from "react";
import { useFileBytes } from "../api/use-file-bytes";
import { Loading, ErrorState } from "./common";
import { MediaViewer } from "./MediaViewer";
import { canHandOffNatively, openWithDevice, type HandoffResult } from "../lib/open-with";

// Compatibility export for existing consumers. Canonical presentation uses the API seam.
export { useFileBytes } from "../api/use-file-bytes";

export function isImage(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isPdf(mimeType: string): boolean {
  return mimeType.split(";")[0].trim().toLowerCase().endsWith("/pdf");
}

export function isText(mimeType: string): boolean {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  return base.startsWith("text/") || base === "application/json";
}

/** Inline image — photos of nameplates/panels render here. Tapping opens the
 *  approved MediaViewer (commodity lightbox: pinch/zoom/double-tap); closing
 *  it lands back exactly here, sheet and scroll untouched. */
function ImagePreview({ url, filename }: { url: string; filename: string }) {
  const [full, setFull] = useState(false);
  return (
    <>
      <img
        src={url}
        alt={filename}
        onClick={() => setFull(true)}
        style={{
          width: "100%",
          maxHeight: "60vh",
          objectFit: "contain",
          borderRadius: "var(--fl-radius)",
          background: "var(--fl-surface)",
          border: "1px solid var(--fl-line)",
          cursor: "zoom-in",
        }}
      />
      {full && <MediaViewer url={url} filename={filename} onClose={() => setFull(false)} />}
    </>
  );
}


/** The one "open this with the device" control (Phase 3 item 3). On device
 *  the old blob-URL `<a download>` did NOTHING (no DownloadListener in the
 *  shell — audit §3.2), so native uses the OS share sheet via open-with.ts;
 *  the web build keeps the anchor, which browsers handle natively. */
function OpenWithButton({ url, filename, label }: { url: string; filename: string; label: string }) {
  const [state, setState] = useState<"idle" | "busy" | HandoffResult>("idle");
  const style = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 12,
    width: "auto",
    padding: "0 18px",
    textDecoration: "none",
    color: "var(--fl-accent)",
  } as const;
  if (!canHandOffNatively()) {
    return (
      <a className="btn" href={url} download={filename} style={style}>
        {label}
      </a>
    );
  }
  return (
    <>
      <button
        className="btn"
        style={style}
        disabled={state === "busy"}
        onClick={async () => {
          setState("busy");
          setState(await openWithDevice(url, filename));
        }}
      >
        {state === "busy" ? "Preparing…" : label}
      </button>
      {state === "too_large" && (
        <div className="meta" style={{ marginTop: 6 }}>
          This file is too large to hand off to another app on the phone.
        </div>
      )}
      {state === "failed" && (
        <div className="meta" style={{ marginTop: 6 }}>
          Couldn&apos;t hand this file to the device — try again.
        </div>
      )}
    </>
  );
}

type PdfPage =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; image: string; pageCount: number };

function PdfPreview({ url, filename, page }: { url: string; filename: string; page?: number | null }) {
  const [preview, setPreview] = useState<PdfPage>({ kind: "loading" });
  const pageNumber = page ?? 1;

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        // Use the same bundled PDF.js runtime as the Hub. Rasterizing a page
        // also lets the existing in-app lightbox provide pinch-to-zoom.
        const { getResolvedPDFJS, renderPageAsImage } = await import("unpdf");
        const data = new Uint8Array(await (await fetch(url, { signal: abort.signal })).arrayBuffer());
        const { getDocument } = await getResolvedPDFJS();
        if (abort.signal.aborted) return;
        const task = getDocument({ data, isEvalSupported: false, useSystemFonts: true });
        const destroy = () => { void task.destroy().catch(() => {}); };
        abort.signal.addEventListener("abort", destroy, { once: true });
        try {
          const pdf = await task.promise;
          if (abort.signal.aborted) return;
          if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
            setPreview({ kind: "failed", message: `Page ${pageNumber} is outside this PDF (${pdf.numPages} pages).` });
            return;
          }
          const viewport = (await pdf.getPage(pageNumber)).getViewport({ scale: 1 });
          if (abort.signal.aborted) return;
          const width = Math.max(1, Math.min(1600, Math.floor(2200 * viewport.width / viewport.height)));
          const image = await renderPageAsImage(pdf, pageNumber, { width, toDataURL: true });
          if (!abort.signal.aborted) setPreview({ kind: "ready", image, pageCount: pdf.numPages });
        } finally {
          abort.signal.removeEventListener("abort", destroy);
          if (!abort.signal.aborted) destroy();
        }
      } catch {
        if (!abort.signal.aborted) setPreview({ kind: "failed", message: "This PDF page couldn't be shown." });
      }
    })();
    return () => abort.abort();
  }, [url, pageNumber]);

  return (
    <div className="card" style={{ marginBottom: 0 }}>
      {preview.kind === "loading" && <p role="status">Opening page {pageNumber}…</p>}
      {preview.kind === "failed" && <p role="alert">{preview.message}</p>}
      {preview.kind === "ready" && (
        <>
          <p className="meta" style={{ marginTop: 0 }}>Page {pageNumber} of {preview.pageCount}</p>
          <ImagePreview url={preview.image} filename={`Page ${pageNumber} of ${filename}`} />
        </>
      )}
      {page == null && <OpenWithButton url={url} filename={filename} label="Open in your PDF viewer" />}
    </div>
  );
}

/** Plain text renders directly (PRD §8 allows; audit gap "Text viewing").
 *  Provenance sidecars and pasted notes are small; anything bigger is
 *  truncated honestly with the handoff door still available below. */
const TEXT_PREVIEW_MAX_CHARS = 20_000;

function TextPreview({ url, filename }: { url: string; filename: string }) {
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void fetch(url)
      .then((r) => r.text())
      .then((t) => {
        if (!cancelled) setText(t);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);
  if (failed) return <OpaquePreview url={url} filename={filename} contentType="text/plain" />;
  if (text === null) return <Loading what="the text" />;
  const truncated = text.length > TEXT_PREVIEW_MAX_CHARS;
  return (
    <div className="card" style={{ marginBottom: 0 }}>
      <pre
        style={{
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontSize: 13,
          lineHeight: 1.45,
          maxHeight: "60vh",
          overflowY: "auto",
          margin: 0,
        }}
      >
        {truncated ? text.slice(0, TEXT_PREVIEW_MAX_CHARS) : text}
      </pre>
      {truncated && (
        <div className="meta" style={{ marginTop: 8 }}>
          Showing the first part of {filename} — open it with another app for the full file.
        </div>
      )}
      {truncated && <OpenWithButton url={url} filename={filename} label="Open with another app" />}
    </div>
  );
}

/** Anything we can neither render nor sensibly hand off. */
function OpaquePreview({
  url,
  filename,
  contentType,
}: {
  url: string;
  filename: string;
  contentType: string;
}) {
  return (
    <div className="card" style={{ marginBottom: 0, textAlign: "center" }}>
      <div style={{ fontSize: 34, lineHeight: 1 }}>🗄</div>
      <div className="title" style={{ marginTop: 8 }}>
        {filename}
      </div>
      <div className="meta">No in-app preview for {contentType}.</div>
      <OpenWithButton url={url} filename={filename} label="Open with another app" />
    </div>
  );
}

/** Fetch and preview the original at its 1-based physical PDF page. */
export function FilePreview({
  fileId,
  filename,
  mimeType,
  page,
}: {
  fileId: string;
  filename: string;
  mimeType?: string | null;
  page?: number | null;
}) {
  const { state, bytes, error } = useFileBytes(fileId);
  if (state === "loading") return <Loading what="the original" />;
  if (state === "error") return <ErrorState error={error} />;
  if (!bytes) return null;
  const type = mimeType || bytes.contentType;
  if (isImage(type)) return <ImagePreview url={bytes.url} filename={filename} />;
  if (isPdf(type) || isPdf(bytes.contentType)) {
    return <PdfPreview key={`${bytes.url}:${page ?? 1}`} url={bytes.url} filename={filename} page={page} />;
  }
  if (isText(type)) return <TextPreview url={bytes.url} filename={filename} />;
  return <OpaquePreview url={bytes.url} filename={filename} contentType={type} />;
}

/** Tiny authenticated thumbnail for a source row — the attachment-card
 *  affordance. Renders the image when the file IS an image, a conventional
 *  frame glyph while loading, and nothing exotic ever (no custom iconography:
 *  a JPEG looks like a JPEG). */
export function SourceThumb({ fileId }: { fileId: string }) {
  const { state, bytes } = useFileBytes(fileId);
  if (state === "ready" && bytes && isImage(bytes.contentType)) {
    return (
      <img
        src={bytes.url}
        alt=""
        style={{
          width: 40,
          height: 40,
          objectFit: "cover",
          borderRadius: 6,
          border: "1px solid var(--fl-line)",
          flex: "0 0 auto",
        }}
      />
    );
  }
  return <span aria-hidden>🖼</span>;
}
