"use client";
/**
 * WP-1 guided troubleshooting on the notebook (Hub adapter, outside the frozen legacy trees).
 * Shows one manufacturer step at a time with its page; the server decides every outcome and keeps
 * the session, so closing this panel (or the phone) and coming back resumes the same step.
 * Styling uses the shared --fl-* tokens only.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { API_BASE } from "@/lib/config";
import type { SessionView } from "@/capabilities/diagnostic-plan/guided";
import { useMenuItem } from "./notebook-actions-menu";

type Applicability =
  | { applies: true; revision: "exact"; notice: string }
  | { applies: false; reason: string; message: string };
type SessionPayload = { sessionId: string; recordCount: number; revision: string; view: SessionView; askMira: string | null } | null;
type Procedure = { templateId: string; title: string; applicability: Applicability; session: SessionPayload };

/**
 * The pill sits over the right end of the shell's notebook title row. Reserve that much room at
 * the row's end so a long notebook title ellipsizes before the pill instead of running under it
 * (the crumbs already truncate with an ellipsis). Width + the pill's 12px inset + a 12px gap.
 */
export function titleRowReserveCss(pillWidth: number): string {
  return `.hub-shell-host .fl-conversation .fl-conversation__bar{padding-inline-end:${Math.ceil(pillWidth) + 24}px}`;
}

/**
 * Anchored to the page, not the screen: the title row it sits on scrolls with the page, so the pill
 * scrolls with it. As `position: fixed` it stayed put while the chat scrolled under it and hid the
 * opening words of MIRA's answer — including the "general guidance beyond the manual" label
 * (Pixel 9a walk, 2026-10-21). No ancestor of the host is positioned, so `top` is from the page top.
 */
export const PILL_STYLE: CSSProperties = {
  // A length, not a token: --fl-header is a colour (Codex #4573 F7). Clears the shell header + safe area.
  position: "absolute", top: "calc(env(safe-area-inset-top, 0px) + 72px)", right: 12, zIndex: 40,
  background: "var(--fl-accent)", color: "var(--fl-surface)", border: "none",
  borderRadius: "var(--fl-radius-pill, 999px)", padding: "8px 14px", fontSize: "var(--fl-fs-sm)",
  minHeight: 44, cursor: "pointer",
};

const S: Record<string, CSSProperties> = {
  pill: PILL_STYLE,
  dialog: {
    border: "none", padding: 0, margin: "0 auto", width: "100%", maxWidth: 640, height: "100%", maxHeight: "100%",
    background: "var(--fl-surface)", color: "var(--fl-ink)",
  },
  sheet: { height: "100%", overflowY: "auto", padding: "var(--fl-pad, 16px)", boxSizing: "border-box", fontFamily: "var(--fl-font)" },
  head: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, marginBottom: 12 },
  title: { fontSize: "var(--fl-fs)", fontWeight: 600, margin: 0 },
  muted: { color: "var(--fl-muted)", fontSize: "var(--fl-fs-xs)" },
  card: { border: "1px solid var(--fl-line)", borderRadius: "var(--fl-radius-card, 10px)", padding: 14, marginTop: 12 },
  warn: { background: "var(--fl-warn-bg)", border: "1px solid var(--fl-warn)", borderRadius: "var(--fl-radius-sm, 6px)", padding: 12, whiteSpace: "pre-wrap", fontSize: "var(--fl-fs-sm)" },
  cite: { color: "var(--fl-muted)", fontSize: "var(--fl-fs-xs)", marginTop: 8 },
  btn: {
    display: "block", width: "100%", textAlign: "left", marginTop: 8, padding: "12px 14px", minHeight: 44,
    border: "1px solid var(--fl-line-strong)", borderRadius: "var(--fl-radius, 8px)", background: "var(--fl-surface)",
    color: "var(--fl-ink)", fontSize: "var(--fl-fs-sm)", cursor: "pointer",
  },
  primary: { background: "var(--fl-accent)", color: "var(--fl-surface)", borderColor: "var(--fl-accent)" },
  input: { width: "100%", boxSizing: "border-box", padding: 10, minHeight: 44, border: "1px solid var(--fl-line-strong)", borderRadius: "var(--fl-radius-sm, 6px)", fontSize: "var(--fl-fs)" },
  ok: { background: "var(--fl-ok-bg)", border: "1px solid var(--fl-ok)", borderRadius: "var(--fl-radius-sm, 6px)", padding: 12 },
  fault: { background: "var(--fl-fault-bg)", border: "1px solid var(--fl-fault)", borderRadius: "var(--fl-radius-sm, 6px)", padding: 12 },
};

const UNIT_LABEL: Record<string, string> = { ohm: "Ω", kohm: "kΩ" };

export type Drafts = { readings: Record<string, string>; note: string };
const EMPTY_DRAFTS: Drafts = { readings: {}, note: "" };

/**
 * What the technician's unsent entries become after a save attempt: cleared only when the answer
 * was saved; kept for a retry on any failure or refusal (Codex #4573 F9).
 */
/**
 * The escalation hand-off while chat is busy (#4575): the host's send refuses silently while a
 * reply streams, so the button is disabled and says why, and the dialog stays open.
 */
export function askMiraButton(chatBusy: boolean): { disabled: boolean; label: string } {
  return chatBusy
    ? { disabled: true, label: "MIRA is still answering — wait, then ask about this" }
    : { disabled: false, label: "Ask MIRA for general advice (beyond the manual)" };
}

/**
 * The escalation question with what the technician is actually seeing. The procedure's own record
 * says which steps were checked but not the symptom (e.g. "none of these" at Table 48), and without
 * it MIRA can only decline to guess. Returns null until there is a description, so the hand-off
 * cannot be sent empty.
 */
export function askMiraQuestion(base: string, seeing: string): string | null {
  const said = seeing.trim();
  return said ? `${base}\nWhat I'm seeing: ${said}` : null;
}

export function draftsAfterSave(saved: boolean, drafts: Drafts): Drafts {
  return saved ? EMPTY_DRAFTS : drafts;
}

function Guidance({ g }: { g: NonNullable<SessionView["guidance"]> }) {
  return (
    <div data-testid="guided-guidance" style={S.card}>
      <strong style={{ fontSize: "var(--fl-fs-sm)" }}>Possible causes</strong>
      <ul style={{ margin: "6px 0 10px 18px", padding: 0, fontSize: "var(--fl-fs-sm)" }}>{g.causes.map((c) => <li key={c}>{c}</li>)}</ul>
      <strong style={{ fontSize: "var(--fl-fs-sm)" }}>Possible solutions</strong>
      <ul style={{ margin: "6px 0 0 18px", padding: 0, fontSize: "var(--fl-fs-sm)" }}>{g.solutions.map((s) => <li key={s}>{s}</li>)}</ul>
      <div style={S.cite}>From {g.cite.ref}, p.{g.cite.page}</div>
    </div>
  );
}

export function GuidedProcedure({
  notebookId,
  onAskMira,
  chatBusy = false,
}: {
  notebookId: string;
  /** The dead-end hand-off: the question plus the guided session it came from (the chat route
   *  confirms that session ended at a dead end before answering from general knowledge). */
  onAskMira: (question: string, sessionId: string) => void;
  /** True while a notebook chat reply is streaming: the host's send would refuse (#4575). */
  chatBusy?: boolean;
}) {
  const [procs, setProcs] = useState<Procedure[] | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [readings, setReadings] = useState<Record<string, string>>({});
  const [unit, setUnit] = useState("ohm");
  const [note, setNote] = useState("");
  const [seeing, setSeeing] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const url = `${API_BASE}/api/equipment-notebooks/${encodeURIComponent(notebookId)}/procedure/`;
  const [previousUrl, setPreviousUrl] = useState(url);
  if (previousUrl !== url) {
    setPreviousUrl(url);
    setProcs(null);
    setOpen(false);
  }

  // A native modal <dialog> (Codex #4573 F5): the browser traps focus and closes it on Escape, and
  // the shell's Back handler closes an open dialog before anything underneath. Focus returns to
  // the button that opened it.
  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, {
      credentials: "include",
      headers: { accept: "application/json" },
      signal: controller.signal,
    }).then(async (res) => {
      const body = res.ok ? (await res.json()) as { procedures?: Procedure[] } : null;
      if (!controller.signal.aborted) setProcs(body?.procedures ?? []);
    }).catch(() => {
      if (!controller.signal.aborted) setProcs([]);
    });
    return () => controller.abort();
  }, [url]);

  const [pillWidth, setPillWidth] = useState(0);
  // Re-measure whenever the procedure payload changes: the pill's label (and so its width) follows it.
  useLayoutEffect(() => {
    const width = openerRef.current?.offsetWidth ?? 0;
    setPillWidth((current) => (current === width ? current : width));
  }, [procs]);

  const proc = procs?.[0];
  const resuming = proc?.session?.view?.status === "active" && (proc.session.view.history.length ?? 0) > 0;
  const pillLabel = !proc ? "" : !proc.applicability.applies
    ? "Guided troubleshooting unavailable"
    : resuming ? "Resume troubleshooting" : "Guided troubleshooting";
  const { inMenu, focusMore } = useMenuItem(
    proc ? { id: "guided", label: pillLabel, description: "Step-by-step from the manual", ...(resuming ? { status: "In progress" } : {}) } : null,
    () => setOpen(true),
  );
  if (!proc) return null;
  const session = proc.session;
  const view = session?.view;
  const step = view?.status === "active" ? view.step : undefined;

  async function call(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST", credentials: "include",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ templateId: proc!.templateId, ...body }),
      });
      const data = (await res.json().catch(() => ({}))) as { session?: SessionPayload; message?: string; error?: string };
      if (data.session) setProcs((p) => (p ? [{ ...p[0], session: data.session ?? null }, ...p.slice(1)] : p));
      if (!res.ok && res.status !== 409) setError(data.message ?? "That answer could not be saved. Try again.");
      if (res.status === 409 && !data.session) setError(data.message ?? "This session changed. Reload to continue.");
      const next = draftsAfterSave(res.ok, { readings, note });
      setReadings(next.readings);
      setNote(next.note);
    } catch {
      setError("No connection. Your progress is saved; try again when you're back online.");
    } finally {
      setBusy(false);
    }
  }
  const answer = (input: Record<string, unknown>) =>
    call({ op: "answer", sessionId: session!.sessionId, recordCount: session!.recordCount, input: { stepId: step!.id, ...input } });


  return (
    <>
      {pillWidth > 0 ? <style data-testid="guided-title-reserve">{titleRowReserveCss(pillWidth)}</style> : null}
      {inMenu ? null : <button type="button" ref={openerRef} data-testid="guided-open" style={S.pill} onClick={() => setOpen(true)}>{pillLabel}</button>}
      <dialog
        ref={dialogRef}
        style={S.dialog}
        aria-label={proc.title}
        data-testid="guided-dialog"
        onClose={() => { setOpen(false); if (openerRef.current) openerRef.current.focus(); else focusMore(); }}
      >
        {open && (
          <div style={S.sheet} data-testid="guided-sheet">
            <div style={S.head}>
              <div>
                <h2 style={S.title}>{proc.title}</h2>
                <div style={S.muted}>
                  {proc.applicability.applies ? proc.applicability.notice : proc.applicability.message}
                </div>
              </div>
              <button type="button" data-testid="guided-close" style={{ ...S.btn, width: "auto", marginTop: 0 }} onClick={() => setOpen(false)}>Close</button>
            </div>

            {proc.applicability.applies && !session && (
              <button type="button" data-testid="guided-start" disabled={busy} style={{ ...S.btn, ...S.primary }} onClick={() => call({ op: "start" })}>
                Start the manufacturer&apos;s troubleshooting
              </button>
            )}

            {view && view.history.length > 0 && (
              <details style={S.card} data-testid="guided-history">
                <summary style={{ fontSize: "var(--fl-fs-sm)" }}>Steps so far ({view.history.length})</summary>
                <ol style={{ margin: "8px 0 0 18px", padding: 0, fontSize: "var(--fl-fs-xs)" }}>
                  {view.history.map((h, i) => <li key={i}>{h.answer} <span style={S.muted}>(p.{h.page})</span></li>)}
                </ol>
              </details>
            )}

            {step && (
              <div style={S.card} data-testid={`guided-step-${step.id}`} data-step-kind={step.kind}>
                <div style={{ fontSize: "var(--fl-fs)", fontWeight: 600 }}>{step.prompt}</div>
                {step.safetyWording && <div style={{ ...S.warn, marginTop: 10 }} data-testid="guided-safety">{step.safetyWording}</div>}
                {step.expected && <div style={{ ...S.muted, marginTop: 8 }}>{step.expected}</div>}

                {step.kind === "safety" && (
                  <>
                    <button type="button" data-testid="guided-ack" disabled={busy} style={{ ...S.btn, ...S.primary }} onClick={() => answer({ kind: "acknowledge", acknowledged: true })}>I have read these and will follow them</button>
                    <button type="button" data-testid="guided-decline" disabled={busy} style={S.btn} onClick={() => answer({ kind: "acknowledge", acknowledged: false })}>I can&apos;t do this safely</button>
                  </>
                )}

                {step.kind === "isolation" && (
                  <>
                    <label style={{ display: "block", marginTop: 10, fontSize: "var(--fl-fs-sm)" }}>
                      Name of the person confirming
                      <input data-testid="guided-name" style={S.input} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
                    </label>
                    <button type="button" data-testid="guided-isolated" disabled={busy || !name.trim()} style={{ ...S.btn, ...S.primary }} onClick={() => answer({ kind: "isolation", confirmed: true, reportedBy: name })}>Main power is disconnected</button>
                    <button type="button" data-testid="guided-not-isolated" disabled={busy || !name.trim()} style={S.btn} onClick={() => answer({ kind: "isolation", confirmed: false, reportedBy: name })}>It is not disconnected</button>
                  </>
                )}

                {step.kind === "choice" && (
                  <>
                    {step.options?.map((o) => (
                      <button type="button" key={o.key} data-testid={`guided-choice-${o.key}`} disabled={busy} style={S.btn} onClick={() => answer({ kind: "choice", choice: o.key })}>{o.label}</button>
                    ))}
                    <button type="button" data-testid="guided-choice-none" disabled={busy} style={{ ...S.btn, color: "var(--fl-muted)" }} onClick={() => answer({ kind: "choice", choice: null })}>None of these</button>
                  </>
                )}

                {step.kind === "measure" && step.measure && (
                  <form onSubmit={(e) => { e.preventDefault(); void answer({ kind: "measurement", readings: step.measure!.points.map((point) => ({ point, value: Number(readings[point]), unit })) }); }}>
                    <label style={{ display: "block", marginTop: 10, fontSize: "var(--fl-fs-sm)" }}>
                      Unit
                      <select data-testid="guided-unit" style={S.input} value={unit} onChange={(e) => setUnit(e.target.value)}>
                        {Object.entries(UNIT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </select>
                    </label>
                    {step.measure.points.map((point) => (
                      <label key={point} style={{ display: "block", marginTop: 10, fontSize: "var(--fl-fs-sm)" }}>
                        {point}
                        <input data-testid={`guided-reading-${point}`} style={S.input} inputMode="decimal" value={readings[point] ?? ""} onChange={(e) => setReadings((r) => ({ ...r, [point]: e.target.value }))} />
                      </label>
                    ))}
                    <button type="submit" data-testid="guided-submit-readings" disabled={busy || step.measure.points.some((p) => !(readings[p] ?? "").trim())} style={{ ...S.btn, ...S.primary }}>Record readings</button>
                  </form>
                )}

                {step.kind === "result" && (
                  <>
                    {step.guidance && <Guidance g={step.guidance} />}
                    <label style={{ display: "block", marginTop: 10, fontSize: "var(--fl-fs-sm)" }}>
                      What you found (optional)
                      <input data-testid="guided-note" style={S.input} value={note} onChange={(e) => setNote(e.target.value)} />
                    </label>
                    <button type="button" data-testid="guided-fixed" disabled={busy} style={{ ...S.btn, ...S.primary }} onClick={() => answer({ kind: "result", fixed: true, note })}>That fixed it</button>
                    <button type="button" data-testid="guided-not-fixed" disabled={busy} style={S.btn} onClick={() => answer({ kind: "result", fixed: false, note })}>Still not fixed</button>
                  </>
                )}

                <div style={S.cite} data-testid="guided-cite">{step.cite.publication} · p.{step.cite.page} · {step.cite.ref}</div>
              </div>
            )}

            {view && view.status !== "active" && (
              <div style={{ marginTop: 12 }} data-testid="guided-end" data-status={view.status}>
                <div style={view.status === "resolved" ? S.ok : view.status === "escalate" ? S.warn : S.fault}>{view.endReason}</div>
                {view.guidance && <Guidance g={view.guidance} />}
                {view.status === "escalate" && session?.askMira && (
                  <>
                    <label style={{ display: "block", marginTop: 10, fontSize: "var(--fl-fs-sm)" }}>
                      What are you seeing? MIRA needs this to help.
                      <textarea
                        data-testid="guided-seeing"
                        rows={3}
                        style={S.input}
                        value={seeing}
                        placeholder="e.g. motor hums at start, display says Stopped, bypass contactor clicks"
                        onChange={(e) => setSeeing(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      data-testid="guided-ask-mira"
                      disabled={askMiraButton(chatBusy).disabled || !askMiraQuestion(session.askMira, seeing)}
                      style={{ ...S.btn, ...S.primary, ...(chatBusy || !seeing.trim() ? { opacity: 0.6 } : {}) }}
                      onClick={() => {
                        const question = askMiraQuestion(session.askMira!, seeing);
                        if (askMiraButton(chatBusy).disabled || !question) return;
                        setOpen(false);
                        onAskMira(question, session.sessionId);
                      }}
                    >
                      {askMiraButton(chatBusy).label}
                    </button>
                  </>
                )}
                <button type="button" data-testid="guided-restart" disabled={busy} style={S.btn} onClick={() => call({ op: "restart" })}>Start again</button>
              </div>
            )}

            {error && <div role="alert" style={{ ...S.fault, marginTop: 12 }} data-testid="guided-error">{error}</div>}
          </div>
        )}
      </dialog>
    </>
  );
}
