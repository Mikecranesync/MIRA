"use client";
/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Read-only CV-101 Ask MIRA shared-UI replica
 * and interactive Trends evidence panel (AC01–AC07, Cases A & B, D1–D6 locked).
 *
 * Canonical Hub adapter inside `mira-hub/src/factorylm-ui/` (zero guarded-legacy edits,
 * zero `public/` assets, --fl-* / --fl-workspace-* tokens ONLY, default-OFF feature flag).
 *
 * Zero LLM calls, zero paid providers, zero PLC write paths, zero camera capture.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  clearHold,
  createCv101CaseAFixture,
  createCv101SessionScope,
  createInitialHmiSessionState,
  evaluateCv101Turn,
  evaluateProvenanceState,
  formatTelemetryCell,
  isCv101HmiEnabled,
  loadDurableHold,
  openHmiSession,
  purgeSession,
  saveDurableHold,
  type ClearanceRole,
  type Cv101HmiSessionState,
  type Cv101ReplayTrace,
  type HmiEventMarker,
  type HmiSessionScope,
  type SourceProvenanceMode,
} from "@/capabilities/cv101-hmi";
import { useMenuItem } from "./notebook-actions-menu";

const CV101_HMI_ITEM = {
  id: "cv101-hmi",
  label: "Ask MIRA (CV-101 HMI)",
  description: "Read-only CV-101 conveyor replay & stop evidence",
} as const;

export const CV101_HMI_RESPONSIVE_CSS = `
.cv101-hmi-panel {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  flex-direction: column;
  background: var(--fl-workspace-bg);
  color: var(--fl-workspace-ink);
  font-family: var(--fl-workspace-font);
  overflow-y: auto;
}
.cv101-hmi-body {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--fl-workspace-space-3);
  padding: var(--fl-workspace-space-3);
  flex: 1 1 auto;
}
@media (min-width: 806px) {
  .cv101-hmi-body {
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
    align-items: start;
  }
}
`;

const HEADER_STYLE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--fl-workspace-space-2)",
  padding: "var(--fl-workspace-space-3)",
  background: "var(--fl-workspace-header)",
  color: "var(--fl-workspace-header-ink)",
  borderBottom: "1px solid var(--fl-workspace-line-strong)",
};

const CARD_STYLE: CSSProperties = {
  background: "var(--fl-workspace-surface)",
  color: "var(--fl-workspace-ink)",
  border: "1px solid var(--fl-workspace-line-strong)",
  borderRadius: "var(--fl-workspace-radius-card)",
  padding: "var(--fl-workspace-space-4)",
  boxShadow: "var(--fl-workspace-shadow)",
};

const TAP_BTN_BASE: CSSProperties = {
  minHeight: 48,
  minWidth: 48,
  padding: "10px 16px",
  borderRadius: "var(--fl-workspace-radius)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-surface)",
  color: "var(--fl-workspace-ink)",
  font: "inherit",
  fontWeight: 600,
  cursor: "pointer",
};

const PRIMARY_BTN_STYLE: CSSProperties = {
  ...TAP_BTN_BASE,
  background: "var(--fl-workspace-accent)",
  color: "var(--fl-workspace-header-ink)",
  border: "1px solid var(--fl-workspace-accent-line)",
};

const STOP_BTN_STYLE: CSSProperties = {
  ...TAP_BTN_BASE,
  background: "var(--fl-workspace-fault-tint)",
  color: "var(--fl-workspace-fault-ink)",
  border: "1px solid var(--fl-workspace-fault-line)",
};

function badgeStyleFor(mode: SourceProvenanceMode): CSSProperties {
  const base: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    padding: "4px 10px",
    borderRadius: "var(--fl-workspace-radius-pill)",
    fontSize: "var(--fl-workspace-fs-sm)",
    fontWeight: 700,
    borderWidth: 1,
    borderStyle: "solid",
  };
  switch (mode) {
    case "live":
      return {
        ...base,
        background: "var(--fl-workspace-ok-tint)",
        color: "var(--fl-workspace-ok-ink)",
        borderColor: "var(--fl-workspace-ok-line)",
      };
    case "replay":
      return {
        ...base,
        background: "var(--fl-workspace-warn-tint)",
        color: "var(--fl-workspace-warn-ink)",
        borderColor: "var(--fl-workspace-warn-line)",
      };
    case "stale":
      return {
        ...base,
        background: "var(--fl-workspace-off-tint)",
        color: "var(--fl-workspace-off-ink)",
        borderColor: "var(--fl-workspace-off-line)",
      };
    case "unavailable":
      return {
        ...base,
        background: "var(--fl-workspace-fault-tint)",
        color: "var(--fl-workspace-fault-ink)",
        borderColor: "var(--fl-workspace-fault-line)",
      };
  }
}

export interface Cv101HmiReplayViewProps {
  readonly state: Cv101HmiSessionState;
  readonly trace: Cv101ReplayTrace;
  readonly draftQuestion: string;
  readonly onDraftQuestionChange: (next: string) => void;
  readonly onSubmitQuestion: (question: string) => void;
  readonly onStopSilence: () => void;
  readonly onClearHold: (role: ClearanceRole) => void;
  readonly onSelectMarker: (markerId: string | null) => void;
  readonly onClose: () => void;
}

/**
 * Pure presentational view exported for deterministic Vitest SSR (renderToStaticMarkup)
 * verification of AC01–AC07 at $0 without requiring a browser runtime.
 */
export function Cv101HmiReplayView({
  state,
  trace,
  draftQuestion,
  onDraftQuestionChange,
  onSubmitQuestion,
  onStopSilence,
  onClearHold,
  onSelectMarker,
  onClose,
}: Cv101HmiReplayViewProps) {
  const provenance = evaluateProvenanceState(
    trace.samples,
    trace.sourceMode,
    trace.evalTimeIso,
  );
  const answer = state.lastAnswer;
  const latestFreq =
    trace.samples.length > 0 ? trace.samples[trace.samples.length - 1] : null;
  const freqDisplay = formatTelemetryCell(
    latestFreq?.value ?? null,
    latestFreq?.unit ?? "Hz",
    provenance.mode,
  );
  const selectedMarker: HmiEventMarker | null =
    answer && state.selectedMarkerId
      ? answer.markers.find((m) => m.eventId === state.selectedMarkerId) ?? null
      : null;

  const isPe01Highlighted = answer?.highlightComponent === "PE-01";
  const isEmergency = state.holdKind === "emergency";
  const isHeld = state.phase === "held" || state.holdKind !== "none";

  return (
    <section
      className="cv101-hmi-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Ask MIRA — CV-101 HMI"
      data-testid="cv101-hmi-panel"
      data-phase={state.phase}
      data-provenance-mode={provenance.mode}
    >
      <style>{CV101_HMI_RESPONSIVE_CSS}</style>

      {/* Non-hidden header chrome preserved at both 412x915 phone portrait and 1280x800 tablet (AC01, AC02, AC11). */}
      <header style={HEADER_STYLE} data-testid="cv101-hmi-header">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span
            className="cv101-header-asset"
            data-testid="cv101-header-asset"
            style={{ fontSize: "var(--fl-workspace-fs-title)", fontWeight: 700 }}
          >
            CV-101 Conveyor HMI
          </span>
          <span
            className="cv101-provenance-badge"
            data-testid="cv101-provenance-badge"
            data-mode={provenance.mode}
            style={badgeStyleFor(provenance.mode)}
          >
            {provenance.displayLabel}
          </span>
          <span
            className="cv101-ai-disclosure"
            data-testid="cv101-ai-disclosure"
            style={{
              fontSize: "var(--fl-workspace-fs-sm)",
              padding: "4px 8px",
              borderRadius: "var(--fl-workspace-radius-pill)",
              border: "1px solid var(--fl-workspace-header-muted)",
              color: "var(--fl-workspace-header-ink)",
            }}
          >
            MIRA AI · Text + still portrait (read-only)
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="cv101-stop-btn"
            data-testid="cv101-stop-btn"
            style={STOP_BTN_STYLE}
            onClick={onStopSilence}
          >
            Stop
          </button>
          <button
            type="button"
            className="cv101-close-btn"
            data-testid="cv101-close-btn"
            style={TAP_BTN_BASE}
            onClick={onClose}
          >
            Close MIRA
          </button>
        </div>
      </header>

      {/* Always-visible alarms / emergency / hold strip (AC01, AC07, AC09). */}
      <div
        className="cv101-alarms-strip"
        data-testid="cv101-alarms-strip"
        role={isEmergency || isHeld ? "alert" : "status"}
        style={{
          padding: "var(--fl-workspace-space-2) var(--fl-workspace-space-3)",
          background: isEmergency
            ? "var(--fl-workspace-fault-tint)"
            : isHeld
              ? "var(--fl-workspace-warn-tint)"
              : "var(--fl-workspace-surface)",
          color: isEmergency
            ? "var(--fl-workspace-fault-ink)"
            : "var(--fl-workspace-ink)",
          borderBottom: "1px solid var(--fl-workspace-line-strong)",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <span data-testid="cv101-alarms-text">
          {isHeld && state.holdBanner
            ? state.holdBanner
            : trace.alarms.length > 0
              ? `Alarms: ${trace.alarms.join(", ")}`
              : "Alarms: None active · Read-only HMI replica (no machine commands)"}
        </span>
        {state.holdKind === "local_stop" ? (
          <button
            type="button"
            data-testid="cv101-clear-local-hold"
            style={TAP_BTN_BASE}
            onClick={() => onClearHold("technician")}
          >
            Resume MIRA
          </button>
        ) : null}
      </div>

      <div className="cv101-hmi-body">
        {/* Left column: Read-only CV-101 Conveyor Replica & Trends Evidence Panel */}
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--fl-workspace-space-3)" }}>
          <section style={CARD_STYLE} aria-label="CV-101 Conveyor Status" data-testid="cv101-replica-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: "var(--fl-workspace-fs-title)" }}>
                CV-101 Read-Only Replica
              </h2>
              <span style={{ fontSize: "var(--fl-workspace-fs-sm)", color: "var(--fl-workspace-muted)" }}>
                UNS: {trace.unsPath}
              </span>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                gap: "var(--fl-workspace-space-2)",
                marginTop: "var(--fl-workspace-space-3)",
              }}
            >
              <div
                data-testid="cv101-telemetry-freq"
                style={{
                  padding: "var(--fl-workspace-space-3)",
                  border: "1px solid var(--fl-workspace-line)",
                  borderRadius: "var(--fl-workspace-radius)",
                }}
              >
                <div style={{ fontSize: "var(--fl-workspace-fs-sm)", color: "var(--fl-workspace-muted)" }}>
                  Drive Output
                </div>
                <div style={{ fontSize: "var(--fl-workspace-fs-title)", fontWeight: 700, fontFamily: "var(--fl-workspace-mono)" }}>
                  {freqDisplay}
                </div>
              </div>

              <button
                type="button"
                data-testid="cv101-pe01-badge"
                data-highlighted={isPe01Highlighted ? "true" : "false"}
                onClick={() => onSubmitQuestion("Show me the eye")}
                style={{
                  ...TAP_BTN_BASE,
                  textAlign: "start",
                  borderWidth: isPe01Highlighted ? 2 : 1,
                  borderColor: isPe01Highlighted
                    ? "var(--fl-workspace-accent-line)"
                    : "var(--fl-workspace-line)",
                  background: isPe01Highlighted
                    ? "var(--fl-workspace-accent-tint)"
                    : "var(--fl-workspace-surface)",
                }}
              >
                <span style={{ display: "block", fontSize: "var(--fl-workspace-fs-sm)", color: "var(--fl-workspace-muted)" }}>
                  Photoeye (screen label)
                </span>
                <span style={{ display: "block", fontWeight: 700 }}>
                  {trace.photoeye.screenLabel} · Physical mapping unconfirmed
                </span>
              </button>
            </div>
          </section>

          {/* Interactive Trends Evidence Panel (AC04) — markers rendered strictly from answer.markers */}
          <section style={CARD_STYLE} aria-label="Trends Evidence" data-testid="cv101-trends-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: "var(--fl-workspace-fs-title)" }}>
                Trends &amp; Event Markers
              </h2>
              <span data-testid="cv101-trends-mode" style={badgeStyleFor(provenance.mode)}>
                {provenance.displayLabel}
              </span>
            </div>

            {answer && answer.markers.length > 0 ? (
              <div
                data-testid="cv101-trends-markers"
                style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: "var(--fl-workspace-space-3)" }}
              >
                {answer.markers.map((marker) => {
                  const selected = selectedMarker?.eventId === marker.eventId;
                  return (
                    <button
                      key={marker.eventId}
                      type="button"
                      data-testid={`cv101-marker-${marker.kind}`}
                      data-event-id={marker.eventId}
                      aria-pressed={selected}
                      onClick={() => onSelectMarker(selected ? null : marker.eventId)}
                      style={{
                        ...TAP_BTN_BASE,
                        background: selected
                          ? "var(--fl-workspace-accent-tint)"
                          : "var(--fl-workspace-surface)",
                        borderColor: selected
                          ? "var(--fl-workspace-accent-line)"
                          : "var(--fl-workspace-line-strong)",
                      }}
                    >
                      {marker.label} ({marker.offsetSeconds} s)
                    </button>
                  );
                })}
              </div>
            ) : (
              <p
                data-testid="cv101-trends-empty"
                style={{ color: "var(--fl-workspace-muted)", marginTop: "var(--fl-workspace-space-3)" }}
              >
                No event markers for the current view. Ask &ldquo;Why did you stop?&rdquo; or &ldquo;Show me&rdquo; to inspect recorded events.
              </p>
            )}

            {selectedMarker ? (
              <dl
                data-testid="cv101-marker-drilldown"
                style={{
                  marginTop: "var(--fl-workspace-space-3)",
                  padding: "var(--fl-workspace-space-3)",
                  border: "1px solid var(--fl-workspace-line-strong)",
                  borderRadius: "var(--fl-workspace-radius)",
                  display: "grid",
                  gridTemplateColumns: "auto 1fr",
                  gap: "6px 12px",
                  fontSize: "var(--fl-workspace-fs-sm)",
                }}
              >
                <dt>Event ID</dt>
                <dd data-testid="cv101-drilldown-eventId" style={{ margin: 0, fontFamily: "var(--fl-workspace-mono)" }}>
                  {selectedMarker.eventId}
                </dd>
                <dt>Source</dt>
                <dd data-testid="cv101-drilldown-source" style={{ margin: 0, fontFamily: "var(--fl-workspace-mono)" }}>
                  {selectedMarker.source}
                </dd>
                <dt>Acquisition time</dt>
                <dd data-testid="cv101-drilldown-acquisitionTime" style={{ margin: 0, fontFamily: "var(--fl-workspace-mono)" }}>
                  {selectedMarker.acquisitionTime}
                </dd>
                <dt>Receipt time</dt>
                <dd data-testid="cv101-drilldown-receiptTime" style={{ margin: 0, fontFamily: "var(--fl-workspace-mono)" }}>
                  {selectedMarker.receiptTime}
                </dd>
                <dt>Quality</dt>
                <dd data-testid="cv101-drilldown-quality" style={{ margin: 0 }}>
                  {selectedMarker.quality}
                </dd>
                <dt>Unit</dt>
                <dd data-testid="cv101-drilldown-unit" style={{ margin: 0 }}>
                  {selectedMarker.unit}
                </dd>
              </dl>
            ) : null}
          </section>
        </div>

        {/* Right column: Ask MIRA Companion Pane (Still Portrait + Deterministic Text Turn) */}
        <section style={CARD_STYLE} aria-label="Ask MIRA Companion" data-testid="cv101-ask-pane">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <svg
              width="48"
              height="48"
              viewBox="0 0 48 48"
              role="img"
              aria-label="MIRA still portrait"
              data-testid="cv101-still-portrait"
              style={{
                flex: "none",
                borderRadius: "50%",
                border: "1px solid var(--fl-workspace-line-strong)",
                background: "var(--fl-workspace-accent-tint)",
                color: "var(--fl-workspace-accent-ink)",
              }}
            >
              <circle cx="24" cy="18" r="8" fill="none" stroke="currentColor" strokeWidth="2.5" />
              <path d="M10 40c2.5-7 7.5-10 14-10s11.5 3 14 10" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            </svg>
            <div>
              <h2 style={{ margin: 0, fontSize: "var(--fl-workspace-fs-title)" }}>Ask MIRA</h2>
              <p style={{ margin: "2px 0 0", fontSize: "var(--fl-workspace-fs-sm)", color: "var(--fl-workspace-muted)" }}>
                Text + still portrait · Voice &amp; paid avatar off by default (D3)
              </p>
            </div>
          </div>

          <div
            data-testid="cv101-answer-box"
            aria-live="polite"
            style={{
              marginTop: "var(--fl-workspace-space-3)",
              padding: "var(--fl-workspace-space-3)",
              borderRadius: "var(--fl-workspace-radius)",
              border: "1px solid var(--fl-workspace-line)",
              background: "var(--fl-workspace-bg)",
              minHeight: 72,
            }}
          >
            {answer ? (
              <p data-testid="cv101-answer-text" data-answer-kind={answer.kind} style={{ margin: 0 }}>
                {answer.replyText}
              </p>
            ) : (
              <p style={{ margin: 0, color: "var(--fl-workspace-muted)" }}>
                Ask about CV-101 in {provenance.mode} mode. MIRA explains recorded evidence and never sends machine commands.
              </p>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: "var(--fl-workspace-space-3)" }}>
            <button
              type="button"
              data-testid="cv101-quick-why"
              style={TAP_BTN_BASE}
              onClick={() => onSubmitQuestion("Why did you stop?")}
            >
              Why did you stop?
            </button>
            <button
              type="button"
              data-testid="cv101-quick-show"
              style={TAP_BTN_BASE}
              onClick={() => onSubmitQuestion("Show me")}
            >
              Show me
            </button>
            <button
              type="button"
              data-testid="cv101-quick-eye"
              style={TAP_BTN_BASE}
              onClick={() => onSubmitQuestion("Show me the eye")}
            >
              Show me the eye
            </button>
          </div>

          <form
            style={{ display: "flex", gap: 8, marginTop: "var(--fl-workspace-space-3)" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (draftQuestion.trim()) {
                onSubmitQuestion(draftQuestion);
                onDraftQuestionChange("");
              }
            }}
          >
            <input
              type="text"
              aria-label="Ask MIRA about CV-101"
              data-testid="cv101-question-input"
              value={draftQuestion}
              onChange={(e) => onDraftQuestionChange(e.target.value)}
              placeholder="Ask why CV-101 stopped…"
              style={{
                flex: "1 1 auto",
                minHeight: 48,
                padding: "8px 12px",
                borderRadius: "var(--fl-workspace-radius)",
                border: "1px solid var(--fl-workspace-line-strong)",
                background: "var(--fl-workspace-surface)",
                color: "var(--fl-workspace-ink)",
                font: "inherit",
              }}
            />
            <button type="submit" data-testid="cv101-question-submit" style={PRIMARY_BTN_STYLE}>
              Ask
            </button>
          </form>
        </section>
      </div>
    </section>
  );
}

export interface Cv101HmiReplayPanelProps {
  readonly enabled?: boolean;
  readonly notebookId: string;
  readonly userId: string | null;
  readonly tenantId: string | null;
  readonly trace?: Cv101ReplayTrace;
  readonly onSilenceAudio?: () => void;
}

function safeLocalStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function Cv101HmiReplayPanel({
  enabled: enabledProp,
  notebookId,
  userId,
  tenantId,
  trace: traceProp,
  onSilenceAudio,
}: Cv101HmiReplayPanelProps) {
  const enabled = isCv101HmiEnabled(
    enabledProp,
    process.env.NEXT_PUBLIC_CV101_HMI_ENABLED,
  );
  const trace = useMemo(() => traceProp ?? createCv101CaseAFixture(), [traceProp]);
  const [sessionState, setSessionState] = useState<Cv101HmiSessionState>(() =>
    createInitialHmiSessionState(),
  );
  const [draftQuestion, setDraftQuestion] = useState("");
  const epochRef = useRef(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const onSilenceAudioRef = useRef(onSilenceAudio);
  const sessionActiveRef = useRef(false);

  useEffect(() => {
    onSilenceAudioRef.current = onSilenceAudio;
  }, [onSilenceAudio]);

  useEffect(() => {
    sessionActiveRef.current =
      sessionState.phase !== "closed" && sessionState.phase !== "ended";
  }, [sessionState.phase]);

  const effectiveTenantId = tenantId ?? trace.tenantId;
  const effectiveJobId = `notebook:${notebookId}`;
  const scopeKey = useMemo(
    () => ({
      tenantId: effectiveTenantId,
      assetId: trace.assetId,
      jobId: effectiveJobId,
    }),
    [effectiveJobId, effectiveTenantId, trace.assetId],
  );

  const buildScope = useCallback((): HmiSessionScope => {
    epochRef.current += 1;
    return createCv101SessionScope({
      userId: userId ?? "anonymous-stage1-replay",
      tenantId: effectiveTenantId,
      jobId: effectiveJobId,
      assetId: trace.assetId,
      unsPath: trace.unsPath,
      sourceSystem: trace.sourceSystem,
      sessionEpoch: epochRef.current,
    });
  }, [effectiveJobId, effectiveTenantId, trace.assetId, trace.sourceSystem, trace.unsPath, userId]);

  const handleOpen = useCallback(() => {
    const durable = loadDurableHold(safeLocalStorage(), scopeKey);
    setSessionState((prev) => openHmiSession(prev, buildScope(), durable));
  }, [buildScope, scopeKey]);

  const { inMenu, focusMore } = useMenuItem(enabled ? CV101_HMI_ITEM : null, handleOpen);

  // Teardown silence on true unmount only when an HMI session was open (asset/notebook switch, sign-out / 401 — AC06).
  useEffect(() => {
    return () => {
      if (sessionActiveRef.current) {
        onSilenceAudioRef.current?.();
      }
    };
  }, []);

  if (!enabled) return null;

  const isOpen = sessionState.phase !== "closed" && sessionState.phase !== "ended";

  const handleClose = () => {
    onSilenceAudioRef.current?.();
    setSessionState((prev) => purgeSession(prev, "close"));
    if (inMenu) {
      focusMore();
    } else {
      triggerRef.current?.focus();
    }
  };

  const handleSubmitQuestion = (question: string) => {
    setSessionState((prev) => {
      const scope = prev.activeScope ?? buildScope();
      const base = prev.activeScope ? prev : openHmiSession(prev, scope);
      const { state: next, answer } = evaluateCv101Turn(base, trace, scope, question);
      if (answer.silenceAudio) {
        onSilenceAudioRef.current?.();
      }
      if (next.holdKind !== "none" && next.holdBanner) {
        saveDurableHold(safeLocalStorage(), scopeKey, {
          tenantId: scope.tenantId,
          assetId: scope.assetId,
          jobId: scope.jobId,
          holdKind: next.holdKind,
          banner: next.holdBanner,
        });
      }
      return next;
    });
  };

  const handleStopSilence = () => {
    handleSubmitQuestion("Stop");
  };

  const handleClearHold = (role: ClearanceRole) => {
    setSessionState((prev) => {
      const res = clearHold(prev, role);
      if (res.cleared) {
        saveDurableHold(safeLocalStorage(), scopeKey, null);
      }
      return res.state;
    });
  };

  return (
    <>
      {inMenu ? null : (
        <button
          ref={triggerRef}
          type="button"
          style={TAP_BTN_BASE}
          data-testid="cv101-ask-mira-trigger"
          onClick={handleOpen}
        >
          Ask MIRA
        </button>
      )}
      {isOpen ? (
        <Cv101HmiReplayView
          state={sessionState}
          trace={trace}
          draftQuestion={draftQuestion}
          onDraftQuestionChange={setDraftQuestion}
          onSubmitQuestion={handleSubmitQuestion}
          onStopSilence={handleStopSilence}
          onClearHold={handleClearHold}
          onSelectMarker={(markerId) =>
            setSessionState((prev) => ({ ...prev, selectedMarkerId: markerId }))
          }
          onClose={handleClose}
        />
      ) : null}
    </>
  );
}
