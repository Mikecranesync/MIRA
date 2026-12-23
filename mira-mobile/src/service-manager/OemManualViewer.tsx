import { useEffect, useRef, useState } from "react";
import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { resolveApiBase } from "../plugins/build-config";
import type { ManualCitation } from "./state-machine";

export interface OemManualViewerProps {
  readonly citation: ManualCitation;
  readonly zoom: number;
  readonly onZoomChange: (nextZoom: number) => void;
}

type PdfRenderState =
  | { readonly kind: "no_url" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly imageDataUrl: string; readonly pageCount: number }
  | { readonly kind: "error"; readonly message: string };

const MIN_ZOOM = 0.75;
const MAX_ZOOM = 2.0;

function parseInitialPage(citation: ManualCitation): number {
  if (typeof citation.pageNumber === "number" && Number.isInteger(citation.pageNumber) && citation.pageNumber >= 1) {
    return citation.pageNumber;
  }
  const match = /\d+/.exec(citation.pageLabel);
  if (match) {
    const parsed = Number.parseInt(match[0], 10);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

async function isSameOriginAsHub(fileUrl: string): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(fileUrl);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return false;
  }
  try {
    const hubBase = await resolveApiBase();
    return target.origin === new URL(hubBase).origin;
  } catch {
    return false;
  }
}

async function fetchPdfBytes(fileUrl: string, signal: AbortSignal): Promise<Uint8Array> {
  const sameOrigin = await isSameOriginAsHub(fileUrl);

  if (Capacitor.isNativePlatform() && /^https?:\/\//i.test(fileUrl)) {
    let cookieHeader = "";
    if (sameOrigin) {
      try {
        const { value } = await Preferences.get({ key: "flm.cookiejar.v1" });
        if (value) {
          const jar = JSON.parse(value) as Record<string, string>;
          cookieHeader = Object.entries(jar)
            .filter(([k, v]) => Boolean(k) && typeof v === "string")
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");
        }
      } catch {
        cookieHeader = "";
      }
    }
    const res = await CapacitorHttp.request({
      url: fileUrl,
      method: "GET",
      headers: sameOrigin && cookieHeader ? { Cookie: cookieHeader } : {},
      responseType: "arraybuffer",
      readTimeout: 30_000,
      connectTimeout: 15_000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (typeof res.data === "string") {
      const bin = atob(res.data);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (res.data instanceof ArrayBuffer) {
      return new Uint8Array(res.data);
    }
  }

  const res = await fetch(fileUrl, {
    credentials: sameOrigin ? "include" : "omit",
    signal,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function OemManualViewer({ citation, zoom, onZoomChange }: OemManualViewerProps) {
  const [pageNumber, setPageNumber] = useState<number>(() => parseInitialPage(citation));
  const [renderState, setRenderState] = useState<PdfRenderState>(() =>
    citation.fileUrl ? { kind: "loading" } : { kind: "no_url" },
  );
  const bytesCacheRef = useRef<{ url: string; bytes: Uint8Array } | null>(null);

  // Reset initial page whenever the selected citation changes
  useEffect(() => {
    setPageNumber(parseInitialPage(citation));
  }, [citation.id, citation.pageNumber, citation.pageLabel]);

  useEffect(() => {
    if (!citation.available) return;
    if (!citation.fileUrl) {
      setRenderState({ kind: "no_url" });
      return;
    }

    const abort = new AbortController();
    setRenderState({ kind: "loading" });

    void (async () => {
      try {
        const targetUrl = citation.fileUrl!;
        const cached =
          bytesCacheRef.current && bytesCacheRef.current.url === targetUrl
            ? bytesCacheRef.current.bytes
            : null;
        const [{ getResolvedPDFJS, renderPageAsImage }, bytes] = await Promise.all([
          import("unpdf"),
          cached ? Promise.resolve(cached) : fetchPdfBytes(targetUrl, abort.signal),
        ]);
        if (abort.signal.aborted) return;
        bytesCacheRef.current = { url: targetUrl, bytes };

        const { getDocument } = await getResolvedPDFJS();
        if (abort.signal.aborted) return;

        // Pass a copy of bytes because PDF.js may transfer/detach the underlying ArrayBuffer
        const task = getDocument({
          data: bytes.slice(),
          isEvalSupported: false,
          useSystemFonts: true,
        });
        const destroy = () => {
          void task.destroy().catch(() => {});
        };
        abort.signal.addEventListener("abort", destroy, { once: true });

        try {
          const pdf = await task.promise;
          if (abort.signal.aborted) return;
          if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
            setRenderState({
              kind: "error",
              message: `Cited page ${pageNumber} is outside this PDF (${pdf.numPages} pages).`,
            });
            return;
          }
          const viewport = (await pdf.getPage(pageNumber)).getViewport({ scale: 1 });
          if (abort.signal.aborted) return;
          const width = Math.max(
            1,
            Math.min(1600, Math.floor((1800 * viewport.width) / Math.max(1, viewport.height))),
          );
          const imageDataUrl = await renderPageAsImage(pdf, pageNumber, {
            width,
            toDataURL: true,
          });
          if (!abort.signal.aborted) {
            setRenderState({ kind: "ready", imageDataUrl, pageCount: pdf.numPages });
          }
        } finally {
          abort.signal.removeEventListener("abort", destroy);
          if (!abort.signal.aborted) destroy();
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setRenderState({
            kind: "error",
            message: `Could not render OEM PDF page (${err instanceof Error ? err.message : "unavailable"}).`,
          });
        }
      }
    })();

    return () => {
      abort.abort();
    };
  }, [citation.available, citation.fileUrl, pageNumber]);

  if (!citation.available) {
    return (
      <div className="osm-banner osm-banner--safety" data-testid="osm-manual-missing">
        Cited PDF for {citation.model} ({citation.edition}, {citation.pageLabel}) is not
        available locally. No substitute source will be shown.
      </div>
    );
  }

  const clampedZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  const pageCount = renderState.kind === "ready" ? renderState.pageCount : null;
  const pageText = pageCount ? `Page ${pageNumber} of ${pageCount}` : citation.pageLabel;

  return (
    <>
      <p className="osm-mono">
        {citation.model} · {citation.edition} · {citation.pageLabel}
      </p>
      <p className="osm-mono">Doc Hash: {citation.documentHash}</p>

      <div className="osm-row" role="toolbar" aria-label="Manual viewer controls">
        <button
          type="button"
          className="osm-btn"
          aria-label="Zoom Out"
          disabled={clampedZoom <= MIN_ZOOM}
          onClick={() => onZoomChange(Math.max(MIN_ZOOM, Number((clampedZoom - 0.25).toFixed(2))))}
        >
          Zoom Out
        </button>
        <span className="osm-mono" data-testid="osm-manual-zoom-value">
          {Math.round(clampedZoom * 100)}%
        </span>
        <button
          type="button"
          className="osm-btn"
          aria-label="Zoom In"
          disabled={clampedZoom >= MAX_ZOOM}
          onClick={() => onZoomChange(Math.min(MAX_ZOOM, Number((clampedZoom + 0.25).toFixed(2))))}
        >
          Zoom In
        </button>
        <button
          type="button"
          className="osm-btn"
          aria-label="Prev Page"
          disabled={!pageCount || pageNumber <= 1}
          onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
        >
          Prev Page
        </button>
        <span className="osm-mono" data-testid="osm-manual-page-label">
          {pageText}
        </span>
        <button
          type="button"
          className="osm-btn"
          aria-label="Next Page"
          disabled={!pageCount || pageNumber >= pageCount}
          onClick={() => setPageNumber((p) => (pageCount ? Math.min(pageCount, p + 1) : p))}
        >
          Next Page
        </button>
      </div>

      {renderState.kind === "no_url" ? (
        <div
          className="osm-banner osm-banner--safety"
          data-testid="osm-manual-pdf-unavailable"
          role="status"
        >
          No downloadable PDF file URL is attached to this citation. Showing verified OEM excerpt only.
        </div>
      ) : null}

      {renderState.kind === "loading" ? (
        <div className="osm-banner" role="status">
          Rendering OEM PDF page {pageNumber}…
        </div>
      ) : null}

      {renderState.kind === "error" ? (
        <div
          className="osm-banner osm-banner--fault"
          data-testid="osm-manual-pdf-unavailable"
          role="alert"
        >
          {renderState.message}
        </div>
      ) : null}

      <div
        data-testid="osm-manual-pdf-viewport"
        style={{
          overflow: "auto",
          maxBlockSize: "60vh",
          border: "1px solid var(--fl-line)",
          borderRadius: "var(--fl-radius)",
          padding: "var(--fl-space-3)",
          background: "var(--fl-bg)",
        }}
      >
        <div
          data-testid="osm-manual-zoom-surface"
          data-zoom={String(Math.round(clampedZoom * 100))}
          style={{
            transform: `scale(${clampedZoom})`,
            transformOrigin: "top left",
          }}
        >
          {renderState.kind === "ready" ? (
            <img
              data-testid="osm-manual-pdf-page-img"
              src={renderState.imageDataUrl}
              alt={`${citation.model} ${citation.edition} page ${pageNumber}`}
              style={{ width: "100%", height: "auto", display: "block" }}
            />
          ) : (
            <div className="osm-card">
              <strong>{citation.title}</strong>
              <p>{citation.excerpt ?? citation.title}</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
