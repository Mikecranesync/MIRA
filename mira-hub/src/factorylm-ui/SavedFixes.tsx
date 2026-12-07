"use client";
/**
 * #5089: the fixes a technician saved on this project, visible again after a reload (Hub adapter,
 * outside the frozen legacy trees). One button in the notebook-actions column; the list opens in
 * the same bottom sheet the machine-state panel uses.
 *
 * Read-only: GET /fixes only. Renders nothing while there is no saved fix, while the picked
 * machine is unconfirmed, or when the read fails. Saved fixes are technician notes; they are not
 * checked against a manual and do not feed MIRA's answers, and the panel says so.
 * Styling uses the shared --fl-* tokens only.
 */
import { useCallback, useEffect, useReducer, useRef, useState, type CSSProperties } from "react";
import type { FixCitedPage } from "@/capabilities/fix-records";
import { API_BASE } from "@/lib/config";
import { OBS_PILL_STYLE } from "./MachineObservations";
import { citedPageViewerHref, formatCitedPageLabel } from "./passdown-draft";
import {
  fixWhenLabel,
  fixesReducer,
  loadSavedFixes,
  savedFixesHeading,
  savedFixesPillLabel,
  type SavedFix,
} from "./saved-fixes-logic";
import { useMenuItem } from "./notebook-actions-menu";

const PANEL_STYLE: CSSProperties = {
  position: "fixed", inset: "auto 0 0 0", maxHeight: "82dvh", overflowY: "auto", zIndex: 60,
  background: "var(--fl-workspace-surface)", color: "var(--fl-workspace-ink)",
  borderTop: "1px solid var(--fl-workspace-line-strong)",
  borderTopLeftRadius: "var(--fl-workspace-radius-card)",
  borderTopRightRadius: "var(--fl-workspace-radius-card)",
  boxShadow: "var(--fl-workspace-shadow-pop)", padding: "var(--fl-workspace-space-4)",
  fontFamily: "var(--fl-workspace-font)",
};

const BUTTON_STYLE: CSSProperties = {
  minHeight: 44, padding: "8px 16px", borderRadius: "var(--fl-workspace-radius)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-surface)", color: "var(--fl-workspace-ink)",
  fontWeight: 600, cursor: "pointer",
};

const ITEM_STYLE: CSSProperties = {
  listStyle: "none", padding: "14px 0", borderTop: "1px solid var(--fl-workspace-line)",
};

const MUTED_STYLE: CSSProperties = { color: "var(--fl-workspace-muted)", fontSize: "var(--fl-workspace-fs-sm)" };

const BADGE_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  padding: "3px 10px",
  borderRadius: "var(--fl-workspace-radius-pill)",
  border: "1px solid var(--fl-workspace-line)",
  fontSize: "var(--fl-workspace-fs-xs)",
  fontWeight: 600,
  marginBottom: 8,
};

const PENDING_BADGE_STYLE: CSSProperties = {
  ...BADGE_STYLE,
  borderColor: "var(--fl-workspace-warn-line)",
  background: "var(--fl-workspace-warn-tint)",
  color: "var(--fl-workspace-warn-ink)",
};

const VERIFIED_BADGE_STYLE: CSSProperties = {
  ...BADGE_STYLE,
  borderColor: "var(--fl-workspace-ok-line)",
  background: "var(--fl-workspace-ok-tint)",
  color: "var(--fl-workspace-ok-ink)",
};

const PAGE_CHIP_STYLE: CSSProperties = {
  minHeight: 36,
  padding: "4px 10px",
  marginRight: 6,
  marginTop: 6,
  borderRadius: "var(--fl-workspace-radius)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-bg)",
  color: "var(--fl-workspace-ink)",
  cursor: "pointer",
  fontSize: "var(--fl-workspace-fs-sm)",
};

export interface SavedFixesViewProps {
  fixes: SavedFix[];
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string | null;
  open: boolean;
  assetConfirmed: boolean | null;
  locale?: string;
  timeZone?: string;
  onToggle: () => void;
  onClose: () => void;
  onMore: () => void;
  onOpenCitedPage?: (page: FixCitedPage) => void;
  /** Opened from the More list instead (Mike, 2026-11-20): no pill of its own. */
  hidePill?: boolean;
}

/** What is drawn for a loaded list. No fix, no button. */
export function SavedFixesView(props: SavedFixesViewProps) {
  const { fixes, hasMore, loadingMore, moreError, open, assetConfirmed, locale, timeZone } = props;
  if (fixes.length === 0) return null;
  const heading = savedFixesHeading(assetConfirmed);
  return (
    <>
      {props.hidePill ? null : (
        <button type="button" style={OBS_PILL_STYLE} data-testid="saved-fixes-pill" aria-expanded={open} onClick={props.onToggle}>
          {savedFixesPillLabel(fixes.length, hasMore)}
        </button>
      )}
      {open && (
        <section role="dialog" aria-label={heading} style={PANEL_STYLE} data-testid="saved-fixes-panel">
          <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <h2 style={{ margin: 0, fontSize: "var(--fl-fs-lg, 18px)" }}>{heading}</h2>
            <button type="button" style={BUTTON_STYLE} onClick={props.onClose}>Close</button>
          </header>
          <p style={MUTED_STYLE}>
            Technician notes. They are not checked against the manual, and MIRA does not use them in its answers.
          </p>
          <ul style={{ margin: 0, padding: 0 }}>
            {fixes.map((f) => {
              const when = fixWhenLabel(f.createdAt, locale, timeZone);
              const citedPages = f.evidence?.citedPages ?? [];
              const photoCount = f.evidence?.photoFileIds?.length ?? 0;
              return (
                <li key={f.id} style={ITEM_STYLE} data-testid="saved-fix">
                  {f.verificationStatus === "pending_verification" && (
                    <div style={PENDING_BADGE_STYLE} data-testid="saved-fix-pending-verification">
                      Verification pending
                    </div>
                  )}
                  {f.verificationStatus === "verified" && (
                    <div style={VERIFIED_BADGE_STYLE} data-testid="saved-fix-verified">
                      Verified by technician
                    </div>
                  )}
                  <div style={MUTED_STYLE}>Problem</div>
                  <div>{f.symptom}</div>
                  {f.faultCode && <div style={MUTED_STYLE}>Fault code {f.faultCode}</div>}
                  <div style={{ ...MUTED_STYLE, marginTop: 8 }}>What fixed it</div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{f.fix}</div>
                  {f.verificationNote && (
                    <div style={{ marginTop: 8 }} data-testid="saved-fix-verification-note">
                      <div style={MUTED_STYLE}>Verification note</div>
                      <div style={{ whiteSpace: "pre-wrap" }}>{f.verificationNote}</div>
                    </div>
                  )}
                  {citedPages.length > 0 && (
                    <div style={{ marginTop: 6 }} data-testid="saved-fix-cited-pages">
                      <div style={MUTED_STYLE}>Opened OEM pages</div>
                      <div>
                        {citedPages.map((cp) =>
                          props.onOpenCitedPage ? (
                            <button
                              key={`${cp.fileId}:${cp.page}`}
                              type="button"
                              style={PAGE_CHIP_STYLE}
                              data-testid="saved-fix-cited-page"
                              onClick={() => props.onOpenCitedPage?.(cp)}
                            >
                              {cp.filename ?? "OEM manual"} · {formatCitedPageLabel(cp.printedLabel, cp.page)}
                            </button>
                          ) : (
                            <a
                              key={`${cp.fileId}:${cp.page}`}
                              href={citedPageViewerHref(cp.fileId, cp.page)}
                              style={{ ...PAGE_CHIP_STYLE, display: "inline-block", textDecoration: "none" }}
                              data-testid="saved-fix-cited-page"
                            >
                              {cp.filename ?? "OEM manual"} · {formatCitedPageLabel(cp.printedLabel, cp.page)}
                            </a>
                          ),
                        )}
                      </div>
                    </div>
                  )}
                  {photoCount > 0 && (
                    <div style={{ ...MUTED_STYLE, marginTop: 6 }}>
                      {photoCount} attached job photo{photoCount === 1 ? "" : "s"}
                    </div>
                  )}
                  {when && <div style={{ ...MUTED_STYLE, marginTop: 8 }}>Saved {when}</div>}
                </li>
              );
            })}
          </ul>
          {moreError && <p role="alert" style={MUTED_STYLE}>{moreError}</p>}
          {hasMore && (
            <button type="button" style={BUTTON_STYLE} disabled={loadingMore} data-testid="saved-fixes-more" onClick={props.onMore}>
              {loadingMore ? "Loading…" : "Show more"}
            </button>
          )}
        </section>
      )}
    </>
  );
}

/**
 * The project's saved fixes. `refresh` is a counter the host bumps after a successful save, so
 * the new fix is listed without a reload; a reload reads the same route from scratch.
 * What the list holds as reads come back is decided in `fixesReducer` (tested there).
 */
export function SavedFixes({
  notebookId,
  refresh,
  scope = "asset",
  onOpenCitedPage,
}: {
  notebookId: string;
  refresh: number;
  scope?: "notebook" | "asset";
  onOpenCitedPage?: (page: FixCitedPage) => void;
}) {
  const [state, dispatch] = useReducer(fixesReducer, null);
  const [open, setOpen] = useState(false);
  // Set in the effect's setup, not only at first render: StrictMode runs cleanup then setup again.
  const mounted = useRef(true);
  // A newer read from the top (a save) wins over an older one still in flight.
  const latest = useRef(0);

  useEffect(() => {
    mounted.current = true;
    const mine = ++latest.current;
    void loadSavedFixes(fetch, API_BASE, notebookId, undefined, scope).then((page) => {
      if (mounted.current && mine === latest.current) dispatch({ type: "first-page", page });
    });
    return () => { mounted.current = false; };
  }, [notebookId, refresh, scope]);

  const before = state?.cursor ?? null;
  const loadingMore = state?.loadingMore ?? false;
  const onMore = useCallback(() => {
    if (!before || loadingMore) return;
    dispatch({ type: "more-started" });
    void loadSavedFixes(fetch, API_BASE, notebookId, before, scope).then((page) => {
      if (mounted.current) dispatch({ type: "more-loaded", before, page });
    });
  }, [before, loadingMore, notebookId, scope]);

  const hasPending = Boolean(state?.fixes.some((f) => f.verificationStatus === "pending_verification"));
  const { inMenu } = useMenuItem(
    state && state.fixes.length > 0
      ? {
          id: "saved-fixes",
          label: hasPending
            ? `${savedFixesPillLabel(state.fixes.length, state.cursor !== null)} · Verification pending`
            : savedFixesPillLabel(state.fixes.length, state.cursor !== null),
          description: savedFixesHeading(state.assetConfirmed),
        }
      : null,
    () => setOpen(true),
  );

  if (!state) return null;
  return (
    <SavedFixesView
      hidePill={inMenu && !hasPending}
      fixes={state.fixes} hasMore={state.cursor !== null} loadingMore={state.loadingMore} moreError={state.moreError}
      open={open} assetConfirmed={state.assetConfirmed}
      onToggle={() => setOpen((v) => !v)} onClose={() => setOpen(false)} onMore={onMore}
      onOpenCitedPage={onOpenCitedPage}
    />
  );
}
