import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createFixRequestIds, fixRefusalMessage, type FixRequestIds } from "@factorylm/ui";
import {
  buildPassdownDraft,
  formatCitedPageLabel,
  preparePassdownApproval,
  type EditablePassdown,
  type PassdownDraft,
  type PassdownDraftInput,
} from "../../../../mira-hub/src/capabilities/fix-records/passdown-draft";
import type { FixCitedPage } from "../../../../mira-hub/src/capabilities/fix-records/evidence";
import {
  mergeFixPages,
  parseFix,
  parseFixesPage,
  type SavedFixesPage,
} from "../../../../mira-hub/src/capabilities/fix-records/saved-fixes-page";
import { ApiError, request } from "../../api/client";
import { Sheet } from "../../screens/Sheet";
import "./shift-passdown.css";

export type { FixCitedPage };

export type ShiftPassdownDraftInput = Pick<
  PassdownDraftInput,
  "symptom" | "faultCode" | "attachedPhotoIds" | "sourceTurnId"
>;

/** A persisted answer may only be auto-linked to a passdown draft when its
 *  server-authoritative machine binding matches the notebook's current target
 *  machine (B13 R2 F6). Unmatched turns must not block direct shift handoffs
 *  or carry prior-machine symptom/photo context forward. */
export function isTurnCompatibleWithMachine(
  turn: { equipmentEntityId?: string | null } | undefined,
  expectedAssetEntityId: string | null,
): boolean {
  if (!turn) return false;
  return (turn.equipmentEntityId ?? null) === expectedAssetEntityId;
}
type NotebookScope = { notebookId?: string | null; assetBinding?: string | null };
type Panel = { scope: NotebookScope; draft: PassdownDraft; expectedAssetEntityId: string | null };
type SourcePreviewState = { scope: NotebookScope; page: FixCitedPage };

const SYMPTOM_LIMIT = 500;

const verificationLabels: Record<EditablePassdown["verificationStatus"], string> = {
  unverified: "Unverified",
  pending_verification: "Verification pending",
  verified: "Verified by technician",
};

function fixesPath(notebookId: string): string {
  return `/api/equipment-notebooks/${encodeURIComponent(notebookId)}/fixes/`;
}

function isAccessRefused(error: unknown): boolean {
  return error instanceof ApiError && ["auth", "forbidden", "not_found"].includes(error.kind);
}

/** One notebook surface for both recording and picking up an approved shift handoff. */
export function useShiftPassdown(
  notebookId: string | null | undefined,
  machineName: string | null | undefined,
  onOpenCitedPage?: (page: FixCitedPage) => void,
  assetBinding?: string | null,
  expectedAssetEntityId: string | null = null,
  renderSourcePreview?: (page: FixCitedPage) => ReactNode,
) {
  const scope = useMemo(() => ({ notebookId, assetBinding }), [notebookId, assetBinding]);
  const currentScope = useRef<NotebookScope | null>(null);
  useLayoutEffect(() => {
    currentScope.current = scope;
    return () => { currentScope.current = null; };
  }, [scope]);
  const requestIds = useMemo(() => createFixRequestIds(), []);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [sourcePreview, setSourcePreview] = useState<SourcePreviewState | null>(null);

  const openDraft = useCallback(
    ({ symptom, faultCode, attachedPhotoIds = [], sourceTurnId = null }: Partial<ShiftPassdownDraftInput> = {}) => {
      if (!notebookId || currentScope.current !== scope) return;
      const draft = buildPassdownDraft({
        symptom: symptom?.trim().slice(0, SYMPTOM_LIMIT),
        faultCode,
        machineName,
        // The native viewer cannot confirm what page the technician opened.
        openedPages: [],
        attachedPhotoIds,
        sourceTurnId,
      });
      setPanel((current) => (current?.scope === scope ? current : { scope, draft, expectedAssetEntityId }));
    },
    [expectedAssetEntityId, machineName, notebookId, scope],
  );

  const handleOpenCitedPage = useCallback(
    (page: FixCitedPage) => {
      if (renderSourcePreview) {
        if (currentScope.current === scope) {
          setSourcePreview({ scope, page });
        }
        return;
      }
      onOpenCitedPage?.(page);
    },
    [onOpenCitedPage, renderSourcePreview, scope],
  );

  const activeSourcePage = sourcePreview?.scope === scope ? sourcePreview.page : null;

  const surface = notebookId ? (
    <>
      {panel?.scope === scope && (
        <DraftSheet
          draft={panel.draft}
          expectedAssetEntityId={panel.expectedAssetEntityId}
          machineName={machineName}
          path={fixesPath(notebookId)}
          requestIds={requestIds}
          close={() => setPanel((current) => (current === panel ? null : current))}
          isCurrent={() => currentScope.current === scope}
          onOpenCitedPage={handleOpenCitedPage}
        />
      )}
      {activeSourcePage && renderSourcePreview && (
        <Sheet label="Passdown source" onClose={() => setSourcePreview(null)}>
          {renderSourcePreview(activeSourcePage)}
          <button type="button" onClick={() => setSourcePreview(null)}>
            Close
          </button>
        </Sheet>
      )}
    </>
  ) : null;

  return { openDraft, surface };
}

function DraftSheet({ draft, expectedAssetEntityId, machineName, path, requestIds, close, isCurrent, onOpenCitedPage }: {
  draft: PassdownDraft;
  expectedAssetEntityId: string | null;
  machineName?: string | null;
  path: string;
  requestIds: FixRequestIds;
  close: () => void;
  isCurrent: () => boolean;
  onOpenCitedPage: (page: FixCitedPage) => void;
}) {
  const [history, setHistory] = useState<"browse" | "saved" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const [activeDraft, setActiveDraft] = useState<PassdownDraft>(draft);
  const [edits, setEdits] = useState<EditablePassdown>(draft);

  function switchToDirectPassdown() {
    if (saving.current) return;
    setActiveDraft((current) => ({
      ...current,
      sourceTurnId: null,
      recordMode: "direct_passdown",
      citedPages: [],
      photoFileIds: [],
    }));
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current || !isCurrent()) return;
    const approved = preparePassdownApproval(activeDraft, edits);
    if (!approved) return;
    const payload = {
      symptom: approved.symptom,
      faultCode: approved.faultCode,
      fix: approved.fix,
      verificationStatus: approved.verificationStatus,
      verificationNote: approved.verificationNote,
      draftCorrections: approved.draftCorrections,
      evidence: approved.evidence,
      sourceTurnId: approved.sourceTurnId,
      ...(approved.recordMode === "direct_passdown" ? { recordMode: "direct_passdown" as const } : {}),
      expectedAssetEntityId,
    };
    const fingerprint = JSON.stringify(payload);
    const clientRequestId = requestIds.idFor(path, fingerprint);

    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await request(path, {
        method: "POST",
        idempotencyKey: clientRequestId,
        json: { ...payload, clientRequestId },
      });
      const body = response.data as { fix?: unknown } | null;
      if (!parseFix(body?.fix)) throw new Error("missing_fix_receipt");
      if (isCurrent()) {
        requestIds.settle(path, fingerprint);
        setHistory("saved");
      }
    } catch (cause) {
      const refusal = cause instanceof ApiError ? fixRefusalMessage(cause.detail) : null;
      if (isCurrent()) {
        if (refusal) requestIds.settle(path, fingerprint);
        setError(refusal ?? (isAccessRefused(cause)
          ? "You do not have access to save passdown for this notebook."
          : "Could not confirm the save. Try again."));
      }
    } finally {
      saving.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  const dismiss = () => {
    if (!saving.current) close();
  };
  if (history) {
    return (
      <SavedSheet
        close={history === "browse" ? () => setHistory(null) : close}
        closeLabel={history === "browse" ? "Back to passdown draft" : "Close"}
        path={path}
        justSaved={history === "saved"}
        onOpenCitedPage={onOpenCitedPage}
      />
    );
  }

  return (
    <Sheet label="Approve shift passdown" onClose={dismiss}>
      <form className="fl-native-passdown" onSubmit={(event) => void submit(event)}>
        <header className="fl-native-passdown__head">
          <h3>Record shift passdown{machineName ? ` · ${machineName}` : ""}</h3>
          <button type="button" className="btn-link" onClick={() => setHistory("browse")} disabled={busy}>
            Saved passdowns
          </button>
        </header>
        <fieldset disabled={busy} className="fl-native-passdown__body">
          <label>
            Problem / symptom
            <input required maxLength={SYMPTOM_LIMIT} value={edits.symptom}
              onChange={(event) => setEdits({ ...edits, symptom: event.target.value })} />
          </label>
          <label>
            Fault code (optional)
            <input maxLength={64} value={edits.faultCode}
              onChange={(event) => setEdits({ ...edits, faultCode: event.target.value })} />
          </label>
          <label>
            What fixed it / shift handoff summary
            <textarea required rows={3} maxLength={2000} value={edits.fix}
              onChange={(event) => setEdits({ ...edits, fix: event.target.value })} />
          </label>
          {activeDraft.photoFileIds.length > 0 && <p>Job photos attached ({activeDraft.photoFileIds.length})</p>}
          {activeDraft.sourceTurnId && (
            <p className="fl-native-passdown__note">
              Linked to latest answer.{" "}
              <button type="button" className="btn-link" onClick={switchToDirectPassdown} disabled={busy}>
                Save as direct passdown
              </button>
            </p>
          )}
          <label>
            Verification status
            <select value={edits.verificationStatus}
              onChange={(event) => setEdits({ ...edits, verificationStatus: event.target.value as EditablePassdown["verificationStatus"] })}>
              {Object.entries(verificationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>
            Verification note (optional)
            <textarea rows={2} maxLength={1000} value={edits.verificationNote}
              onChange={(event) => setEdits({ ...edits, verificationNote: event.target.value })} />
          </label>
        </fieldset>
        <footer className="fl-native-passdown__footer">
          {error && <p className="error" role="alert">{error}</p>}
          <div>
            <button type="button" onClick={dismiss} disabled={busy}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy || !edits.symptom.trim() || !edits.fix.trim()}>
              {busy ? "Saving…" : "Approve & save passdown"}
            </button>
          </div>
        </footer>
      </form>
    </Sheet>
  );
}

function SavedSheet({ path, close, closeLabel, justSaved, onOpenCitedPage }: {
  path: string;
  close: () => void;
  closeLabel: string;
  justSaved: boolean;
  onOpenCitedPage: (page: FixCitedPage) => void;
}) {
  const [page, setPage] = useState<SavedFixesPage | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const activeRead = useRef<symbol | null>(null);

  const load = useCallback(async (
    before?: string,
    expectedAssetEntityId?: string | null,
    allowBindingReload = true,
  ) => {
    if (activeRead.current) return;
    const read = Symbol();
    activeRead.current = read;
    setBusy(true);
    setError(null);
    let reloadFreshPage = false;
    try {
      const params = new URLSearchParams({ scope: "asset" });
      if (before) {
        params.set("before", before);
        if (expectedAssetEntityId !== undefined) {
          params.set("expectedAssetEntityId", expectedAssetEntityId ?? "");
        }
      }
      const response = await request(`${path}?${params.toString()}`);
      if (activeRead.current !== read) return;
      const next = parseFixesPage(response.data);
      if (!next) throw new Error("missing_fixes_page");
      const bindingChanged = Boolean(
        before &&
        (expectedAssetEntityId !== undefined || next.assetEntityId !== undefined) &&
        (expectedAssetEntityId ?? null) !== (next.assetEntityId ?? null),
      );
      if (bindingChanged && allowBindingReload) {
        setPage(null);
        reloadFreshPage = true;
      } else {
        setPage((shown) => {
          if (!before || !shown) return next;
          if (next.assetConfirmed === false || shown.assetConfirmed !== next.assetConfirmed) return next;
          if (
            (shown.assetEntityId !== undefined || next.assetEntityId !== undefined) &&
            (shown.assetEntityId ?? null) !== (next.assetEntityId ?? null)
          ) {
            return next;
          }
          return { ...next, fixes: mergeFixPages(shown.fixes, next.fixes) };
        });
      }
    } catch (cause) {
      if (activeRead.current !== read) return;
      if (before && allowBindingReload && cause instanceof ApiError && cause.detail === "asset_binding_changed") {
        setPage(null);
        reloadFreshPage = true;
      } else {
        if (isAccessRefused(cause)) setPage(null);
        setError(isAccessRefused(cause) ? "Passdowns are unavailable for this notebook." : "Could not load saved passdowns.");
      }
    } finally {
      if (activeRead.current === read) {
        activeRead.current = null;
        setBusy(false);
      }
    }
    if (reloadFreshPage) {
      void load(undefined, undefined, false);
    }
  }, [path]);

  useEffect(() => {
    let closed = false;
    queueMicrotask(() => {
      if (!closed) void load();
    });
    return () => {
      closed = true;
      activeRead.current = null;
    };
  }, [load]);

  return (
    <Sheet label="Saved shift passdowns" onClose={close}>
      <section className="fl-native-passdown">
        <h3>Saved shift passdowns</h3>
        <div className="fl-native-passdown__body">
          {justSaved && <p role="status">Shift passdown saved.</p>}
          {page?.assetConfirmed === false && <p>Confirm which machine this is to see its passdowns.</p>}
          {page && page.assetConfirmed !== false && (page.fixes.length === 0 ? <p>No saved passdowns.</p> : (
            <ul className="fl-native-passdown__saved">
              {page.fixes.map((fix) => (
                <li key={fix.id}>
                  <strong>{fix.symptom}</strong>
                  {fix.faultCode && <p>Fault code {fix.faultCode}</p>}
                  <p className="fl-native-passdown__note">{fix.fix}</p>
                  <p>{verificationLabels[fix.verificationStatus ?? "unverified"]}</p>
                  {fix.verificationNote && <p className="fl-native-passdown__note">{fix.verificationNote}</p>}
                  {fix.evidence?.citedPages.map((citedPage) => (
                    <button key={`${citedPage.fileId}:${citedPage.page}`} type="button" onClick={() => onOpenCitedPage(citedPage)}>
                      {citedPage.filename ?? "OEM manual"} · {formatCitedPageLabel(citedPage.printedLabel, citedPage.page)}
                    </button>
                  ))}
                  {Boolean(fix.evidence?.photoFileIds.length) && <p>Job photos attached ({fix.evidence?.photoFileIds.length})</p>}
                </li>
              ))}
            </ul>
          ))}
          {busy && <p role="status">Loading passdowns…</p>}
          {error && <p className="error" role="alert">{error}</p>}
          {!busy && error && <button type="button" onClick={() => void load(page?.nextCursor ?? undefined, page ? page.assetEntityId : undefined)}>Retry</button>}
          {!busy && !error && page?.assetConfirmed !== false && page?.nextCursor && (
            <button type="button" onClick={() => void load(page.nextCursor ?? undefined, page.assetEntityId)}>Show more</button>
          )}
        </div>
        <footer className="fl-native-passdown__footer">
          <button type="button" onClick={close}>{closeLabel}</button>
        </footer>
      </section>
    </Sheet>
  );
}
