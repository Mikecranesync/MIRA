"use client";
/**
 * Draws cited pages and embedded PDFs with the PDF.js build the Hub already
 * uses for text extraction. A native viewer can still open the original in a
 * standalone tab.
 */
import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  failureMessage,
  filenameFromDisposition,
  isPdf,
  nativeFileHref,
  pageCaption,
  pageToShow,
  parseViewerRequest,
  viewerMode,
} from "./document-page-viewer-logic";

type PdfDoc = Awaited<ReturnType<typeof import("unpdf").getDocumentProxy>>;
type RenderTask = ReturnType<Awaited<ReturnType<PdfDoc["getPage"]>>["render"]>;

type ViewState =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; name: string; numPages: number; page: number; outOfRange: boolean; rendered: boolean };

const wrap: CSSProperties = {
  height: "100dvh",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  margin: 0,
  padding: "var(--fl-workspace-space-2)",
  background: "var(--fl-workspace-bg)",
  color: "var(--fl-workspace-ink)",
  fontFamily: "var(--fl-workspace-font)",
  fontSize: "var(--fl-workspace-fs-sm)",
  boxSizing: "border-box",
};
const bar: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--fl-workspace-space-2)", marginBlockEnd: "var(--fl-workspace-space-2)" };
const button: CSSProperties = { minHeight: 44, minWidth: 44, padding: "0 var(--fl-workspace-space-3)", border: "1px solid var(--fl-workspace-line-strong)", borderRadius: "var(--fl-workspace-radius)", background: "var(--fl-workspace-surface)", color: "var(--fl-workspace-ink)", font: "inherit", fontWeight: 600, cursor: "pointer" };
const linkStyle: CSSProperties = { marginInlineStart: "auto", color: "var(--fl-workspace-accent-ink)", fontWeight: 600, textDecoration: "underline", textUnderlineOffset: "3px" };
const pageScroll: CSSProperties = { flex: 1, minHeight: 0, overflow: "auto" };
const canvasStyle: CSSProperties = { display: "block", height: "auto", boxSizing: "border-box", border: "1px solid var(--fl-workspace-line-strong)", borderRadius: "var(--fl-workspace-radius)", boxShadow: "var(--fl-workspace-shadow)" };

const PAGE_ZOOM = 1.5;
const MAX_CANVAS_SIDE = 4096;

// This standalone document gets its query at navigation. The server has no
// browser URL; expose it after hydration without rendering a different first frame.
const subscribeToDocumentUrl = () => () => {};
const browserSearch = () => window.location.search;
const serverSearch = () => null;
const browserEmbedded = () => window.self !== window.top;
const serverEmbedded = () => false;

export function DocumentPageViewer() {
  const search = useSyncExternalStore(subscribeToDocumentUrl, browserSearch, serverSearch);
  const embedded = useSyncExternalStore(subscribeToDocumentUrl, browserEmbedded, serverEmbedded);
  const request = useMemo(() => (search === null ? null : parseViewerRequest(search)), [search]);
  const [loadedState, setState] = useState<ViewState>({ kind: "loading" });
  const state: ViewState = search !== null && !request
    ? { kind: "failed", message: "No document was given to open." }
    : loadedState;
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [zoom, setZoom] = useState(1);
  const [availableWidth, setAvailableWidth] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = pageScrollRef.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      setAvailableWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const readTheme = () => {
      try {
        setTheme(window.localStorage.getItem("fl-workspace-theme") === "dark" ? "dark" : "light");
      } catch {
        setTheme("light");
      }
    };
    readTheme();
    const onStorage = (event: StorageEvent) => {
      if (event.key === "fl-workspace-theme") readTheme();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!request) return;
    const req = request;
    if (viewerMode(navigator.pdfViewerEnabled, { embedded, page: req.page }) === "native") {
      window.location.replace(nativeFileHref(req.fileId, null));
      return;
    }
    const abort = new AbortController();
    let loaded: PdfDoc | null = null;
    void (async () => {
      try {
        const res = await fetch(nativeFileHref(req.fileId, null), {
          credentials: "same-origin",
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        if (!res.ok) {
          setState({ kind: "failed", message: failureMessage(res.status) });
          return;
        }
        if (!isPdf(res.headers.get("content-type"))) {
          if (embedded) {
            setState({ kind: "failed", message: "Use Open document to view the original file." });
          } else {
            window.location.replace(nativeFileHref(req.fileId, null));
          }
          return;
        }
        const name = filenameFromDisposition(res.headers.get("content-disposition")) ?? "Document";
        const data = new Uint8Array(await res.arrayBuffer());
        const { getDocumentProxy } = await import("unpdf");
        if (abort.signal.aborted) return;
        // Keep PDF-supplied code disabled and use the bundled PDF.js runtime.
        const pdf = await getDocumentProxy(data, { isEvalSupported: false });
        if (abort.signal.aborted) {
          await pdf.destroy();
          return;
        }
        loaded = pdf;
        const shown = pageToShow(req.page, pdf.numPages);
        setDoc(pdf);
        setState({ kind: "ready", name, numPages: pdf.numPages, ...shown, rendered: false });
      } catch (err) {
        if (abort.signal.aborted) return;
        console.error("[DocumentPageViewer]", err);
        setState({ kind: "failed", message: failureMessage(500) });
      }
    })();
    return () => {
      abort.abort();
      void loaded?.destroy().catch(() => {});
    };
  }, [request, embedded]);

  const page = state.kind === "ready" ? state.page : 0;
  useEffect(() => {
    if (!doc || page < 1 || availableWidth <= 0) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    void (async () => {
      const canvas = canvasRef.current;
      const context = canvas?.getContext("2d");
      if (!canvas || !context) throw new Error("PDF canvas unavailable");
      const p = await doc.getPage(page);
      if (cancelled) return;
      const intrinsic = p.getViewport({ scale: 1 });
      const cssWidth = availableWidth * zoom;
      const scale = Math.min(
        (cssWidth / intrinsic.width) * Math.min(window.devicePixelRatio || 1, 3),
        MAX_CANVAS_SIDE / Math.max(intrinsic.width, intrinsic.height),
      );
      const viewport = p.getViewport({ scale });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      renderTask = p.render({ canvas, canvasContext: context, viewport });
      await renderTask.promise;
      if (!cancelled) {
        setState((current) => current.kind === "ready" && current.page === page
          ? { ...current, rendered: true }
          : current);
      }
    })().catch((err) => {
      if (cancelled) return;
      console.error("[DocumentPageViewer] render", err);
      setState({ kind: "failed", message: failureMessage(500) });
    });
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [doc, page, availableWidth, zoom]);

  const go = (delta: number) => setState((current) => {
    if (current.kind !== "ready" || !current.rendered) return current;
    const nextPage = Math.min(current.numPages, Math.max(1, current.page + delta));
    if (nextPage === current.page) return current;
    return { ...current, page: nextPage, outOfRange: false, rendered: false };
  });
  const rendered = state.kind === "ready" && state.rendered;
  const openDocument = request ? (
    <a href={nativeFileHref(request.fileId, request.page)} style={linkStyle} target="_blank" rel="noopener noreferrer">Open document</a>
  ) : null;

  return (
    <main style={wrap} data-theme={theme} data-viewer-state={state.kind === "ready" && !rendered ? "loading" : state.kind}>
      {state.kind === "loading" ? (
        <>
          <p role="status">Opening the cited page…</p>
          {openDocument ? <p>{openDocument}</p> : null}
        </>
      ) : null}
      {state.kind === "failed" ? (
        <div role="alert">
          <p>{state.message}</p>
          {openDocument ? <p>{openDocument}</p> : null}
        </div>
      ) : null}
      {state.kind === "ready" && request ? (
        <>
          {rendered ? (
            <p data-testid="viewer-caption" style={{ margin: "0 0 var(--fl-workspace-space-1)", fontWeight: 700, overflowWrap: "anywhere" }}>
              {pageCaption(state.name, state.page, state.numPages, request.fileId)}
            </p>
          ) : <p role="status">Opening page {state.page}…</p>}
          {rendered && state.outOfRange ? (
            <p role="status" style={{ margin: "0 0 var(--fl-workspace-space-1)", color: "var(--fl-workspace-muted)" }}>
              The cited page {request.page} isn&apos;t in this file; showing page 1.
            </p>
          ) : null}
          <nav style={bar} aria-label="Pages">
            <button type="button" style={button} onClick={() => go(-1)} disabled={!rendered || state.page <= 1}>Previous page</button>
            <button type="button" style={button} onClick={() => go(1)} disabled={!rendered || state.page >= state.numPages}>Next page</button>
            <button type="button" style={button} disabled={!rendered} onClick={() => setZoom(zoom === 1 ? PAGE_ZOOM : 1)}>
              {zoom === 1 ? "Zoom in" : "Fit width"}
            </button>
            {embedded ? null : openDocument}
          </nav>
        </>
      ) : null}
      <div ref={pageScrollRef} style={pageScroll} role="region" aria-label="PDF page" tabIndex={rendered ? 0 : -1}>
        <canvas
          ref={canvasRef}
          style={rendered ? { ...canvasStyle, width: `${zoom * 100}%` } : { display: "none" }}
          aria-label={rendered ? `Page ${state.page} of ${state.name}` : undefined}
          data-rendered-page={rendered ? state.page : undefined}
        />
      </div>
    </main>
  );
}
