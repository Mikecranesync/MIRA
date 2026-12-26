"use client";
/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Read-only CV-101 Ask MIRA shared-UI replica
 * and interactive Trends evidence panel (AC01–AC07, Cases A & B, D1–D6 locked).
 *
 * Canonical Hub adapter inside `mira-hub/src/factorylm-ui/` (zero guarded-legacy edits,
 * zero `public/` assets, --fl-* / --fl-workspace-* tokens ONLY, default-OFF server runtime
 * feature flag via `GET /api/cv101-hmi/config`).
 *
 * Zero LLM calls, zero paid providers, zero PLC write paths, zero camera capture.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { API_BASE } from "@/lib/config";
import {
  COPY_EMERGENCY_BANNER,
  COPY_STOP_MIRA_SILENT,
  CV101_CANONICAL_ASSET_ID,
  CV101_CANONICAL_UNS_PATH,
  applyHold,
  classifyCv101Intent,
  clearHold,
  computeTraceRevision,
  createCv101SessionScope,
  createInitialHmiSessionState,
  durableHoldStorageKey,
  evaluateCv101Turn,
  evaluateProvenanceState,
  formatTelemetryCell,
  loadDurableHoldState,
  loadLocalStopHold,
  localStopHoldStorageKey,
  openHmiSession,
  purgeSession,
  reconcileSessionWithHolds,
  resolveAuthorizedCv101Replay,
  resolveClearanceRole,
  saveDurableHold,
  saveLocalStopHold,
  type ClearanceRole,
  type Cv101HmiSessionState,
  type Cv101ReplayTrace,
  type HmiEventMarker,
  type HmiSessionScope,
  type ProvenanceEvaluation,
  type SimpleKeyValueStore,
  type SourceProvenanceMode,
} from "@/capabilities/cv101-hmi";
import { useMenuItem } from "./notebook-actions-menu";

const CV101_HMI_ITEM = {
  id: "cv101-hmi",
  label: "Ask MIRA (CV-101 HMI)",
  description: "Read-only CV-101 conveyor replay & stop evidence",
} as const;

const HOLD_PERSISTENCE_WARNING =
  "Hold active in this session, but browser storage failed — hold may not persist across a full page reload.";

export const CV101_HMI_RESPONSIVE_CSS = `
.cv101-hmi-dialog {
  margin: 0;
  padding: 0;
  border: 0;
  width: 100vw;
  max-width: 100vw;
  height: 100dvh;
  max-height: 100dvh;
  background: var(--fl-workspace-bg);
  color: var(--fl-workspace-ink);
  font-family: var(--fl-workspace-font);
  overflow: hidden;
}
.cv101-hmi-dialog[open] {
  display: flex;
  flex-direction: column;
}
.cv101-hmi-dialog::backdrop {
  background: var(--fl-workspace-bg);
}
.cv101-hmi-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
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

function formatAlarmStripText(
  state: Cv101HmiSessionState,
  trace: Cv101ReplayTrace | null,
  provenance: ProvenanceEvaluation | null,
  isHeld: boolean,
): string {
  if (isHeld && state.holdBanner) {
    return state.holdBanner;
  }
  if (!trace || !provenance || provenance.mode === "unavailable" || trace.alarms === null) {
    return "Alarms: Unavailable (live alarm status unknown) · Read-only HMI replica (no machine commands)";
  }
  if (provenance.mode === "stale") {
    return trace.alarms.length > 0
      ? `Alarms (stale — current status unverified): ${trace.alarms.join(", ")}`
      : "Alarms: Status unverified (stale telemetry) · Read-only HMI replica (no machine commands)";
  }
  return trace.alarms.length > 0
    ? `Alarms: ${trace.alarms.join(", ")}`
    : "Alarms: None active · Read-only HMI replica (no machine commands)";
}

export interface Cv101HmiReplayViewProps {
  readonly state: Cv101HmiSessionState;
  readonly trace: Cv101ReplayTrace | null;
  readonly clearanceRole?: ClearanceRole;
  readonly denyMessage?: string | null;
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
  clearanceRole = "technician",
  denyMessage = null,
  draftQuestion,
  onDraftQuestionChange,
  onSubmitQuestion,
  onStopSilence,
  onClearHold,
  onSelectMarker,
  onClose,
}: Cv101HmiReplayViewProps) {
  const [confirmingSharedClear, setConfirmingSharedClear] = useState(false);

  const provenance: ProvenanceEvaluation | null = trace
    ? evaluateProvenanceState(
        trace.samples,
        trace.sourceMode,
        trace.evalTimeIso,
        "vfd_frequency",
      )
    : null;
  const effectiveMode: SourceProvenanceMode = provenance?.mode ?? "unavailable";
  const effectiveBadgeLabel = provenance?.displayLabel ?? "Unavailable";
  const answer = state.lastAnswer;
  // F5: Always render the exact per-signal validated sample returned by evaluateProvenanceState.
  const latestFreq = provenance?.displaySample ?? null;
  const freqDisplay = formatTelemetryCell(
    latestFreq?.value ?? null,
    latestFreq?.unit ?? "Hz",
    effectiveMode,
  );
  const selectedMarker: HmiEventMarker | null =
    answer && state.selectedMarkerId
      ? answer.markers.find((m) => m.eventId === state.selectedMarkerId) ?? null
      : null;

  const isPe01Highlighted = answer?.highlightComponent === "PE-01";
  const isEmergency = state.holdKind === "emergency";
  const isSharedHold = state.holdKind === "emergency" || state.holdKind === "supervisor";
  const isHeld = state.phase === "held" || state.holdKind !== "none";
  const canClearOwnLocalHold =
    state.holdKind === "local_stop" &&
    (!state.holdOwnerUserId ||
      !state.activeScope ||
      state.holdOwnerUserId === state.activeScope.userId);
  // R2-F1: Only authenticated supervisor / safety_owner sees shared emergency/supervisor clearance controls.
  const canClearSharedHold =
    isSharedHold && (clearanceRole === "supervisor" || clearanceRole === "safety_owner");
  const showConfirmBar = canClearSharedHold && confirmingSharedClear;
  const alarmStripText = formatAlarmStripText(state, trace, provenance, isHeld);

  return (
    <div
      className="cv101-hmi-panel"
      data-testid="cv101-hmi-panel"
      data-phase={state.phase}
      data-provenance-mode={effectiveMode}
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
            data-mode={effectiveMode}
            style={badgeStyleFor(effectiveMode)}
          >
            {effectiveBadgeLabel}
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

      {/* Always-visible alarms / emergency / hold strip (AC01, AC07, AC09, F3, F10, R2-F1). */}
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
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span data-testid="cv101-alarms-text">{alarmStripText}</span>
          {isSharedHold && !canClearSharedHold ? (
            <span
              data-testid="cv101-clearance-required-notice"
              style={{ fontSize: "var(--fl-workspace-fs-sm)", fontWeight: 600 }}
            >
              Authorized supervisor or safety owner clearance required to resume MIRA.
            </span>
          ) : null}
          {state.holdPersistenceWarning ? (
            <span
              data-testid="cv101-hold-persistence-warning"
              style={{ fontSize: "var(--fl-workspace-fs-sm)", fontWeight: 600 }}
            >
              {state.holdPersistenceWarning}
            </span>
          ) : null}
        </div>
        {canClearOwnLocalHold ? (
          <button
            type="button"
            data-testid="cv101-clear-local-hold"
            style={TAP_BTN_BASE}
            onClick={() => onClearHold("technician")}
          >
            Resume MIRA
          </button>
        ) : null}
        {canClearSharedHold && !showConfirmBar ? (
          <button
            type="button"
            data-testid="cv101-request-shared-clearance"
            style={TAP_BTN_BASE}
            onClick={() => setConfirmingSharedClear(true)}
          >
            {isEmergency
              ? "Clear Emergency Hold (Authorized)"
              : "Clear Supervisor Hold (Authorized)"}
          </button>
        ) : null}
        {showConfirmBar ? (
          <div
            data-testid="cv101-confirm-shared-clearance-bar"
            style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}
          >
            <span style={{ fontSize: "var(--fl-workspace-fs-sm)", fontWeight: 600 }}>
              Confirm site safety clearance is complete before resuming MIRA.
            </span>
            <button
              type="button"
              data-testid="cv101-confirm-shared-clearance"
              style={PRIMARY_BTN_STYLE}
              onClick={() => {
                setConfirmingSharedClear(false);
                onClearHold(clearanceRole);
              }}
            >
              Confirm Clearance &amp; Resume
            </button>
            <button
              type="button"
              data-testid="cv101-cancel-shared-clearance"
              style={TAP_BTN_BASE}
              onClick={() => setConfirmingSharedClear(false)}
            >
              Cancel
            </button>
          </div>
        ) : null}
      </div>

      {!trace ? (
        /* F1 + R2-F2: Explicit unauthorized/unavailable replay scope denial — NEVER renders garage fixture. */
        <div className="cv101-hmi-body">
          <section
            style={CARD_STYLE}
            aria-label="Replay Access Unavailable"
            data-testid="cv101-scope-denied"
          >
            <h2 style={{ margin: 0, fontSize: "var(--fl-workspace-fs-title)" }}>
              CV-101 Replay Unavailable for This Scope
            </h2>
            <p data-testid="cv101-scope-denied-reason" style={{ marginTop: "var(--fl-workspace-space-3)" }}>
              {denyMessage ??
                "CV-101 Stage 1 replay is not authorized for this notebook or tenant. No fixture telemetry was displayed and no machine command was sent."}
            </p>
            <p style={{ color: "var(--fl-workspace-muted)", fontSize: "var(--fl-workspace-fs-sm)" }}>
              Local silence (&ldquo;Stop&rdquo;) and emergency reporting remain active independently of replay access.
            </p>
          </section>
        </div>
      ) : (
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
                <span data-testid="cv101-trends-mode" style={badgeStyleFor(effectiveMode)}>
                  {effectiveBadgeLabel}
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

            {state.scopeRejectionNotice ? (
              <div
                role="alert"
                data-testid="cv101-scope-rejected-notice"
                style={{
                  marginTop: "var(--fl-workspace-space-3)",
                  padding: "var(--fl-workspace-space-2) var(--fl-workspace-space-3)",
                  borderRadius: "var(--fl-workspace-radius)",
                  border: "1px solid var(--fl-workspace-fault-line)",
                  background: "var(--fl-workspace-fault-tint)",
                  color: "var(--fl-workspace-fault-ink)",
                  fontSize: "var(--fl-workspace-fs-sm)",
                }}
              >
                {state.scopeRejectionNotice}
              </div>
            ) : null}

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
                  Ask about CV-101 in {effectiveMode} mode. MIRA explains recorded evidence and never sends machine commands.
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
      )}
    </div>
  );
}

export interface Cv101HmiReplayPanelProps {
  readonly enabled?: boolean;
  readonly notebookId: string;
  readonly userId: string | null;
  readonly tenantId: string | null;
  /** Authenticated Hub session role (`hub_users.role`); defaults to least-privilege `"technician"`. */
  readonly userRole?: string | null;
  readonly assetTag?: string | null;
  readonly assetId?: string | null;
  readonly allowedTenantIds?: readonly string[];
  readonly trace?: Cv101ReplayTrace;
  readonly onSilenceAudio?: () => void;
}

interface RuntimeConfigPayload {
  readonly enabled: boolean;
  readonly tenantAuthorized: boolean;
  readonly clearanceRole: ClearanceRole;
}

function safeLocalStorage(): SimpleKeyValueStore | null {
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
  userRole,
  assetTag,
  assetId,
  allowedTenantIds: allowedTenantIdsProp,
  trace: traceProp,
  onSilenceAudio,
}: Cv101HmiReplayPanelProps) {
  // R2-F6: Runtime server-controlled feature flag via GET /api/cv101-hmi/config (default OFF).
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfigPayload | null>(null);

  useEffect(() => {
    if (typeof enabledProp === "boolean") return;
    const controller = new AbortController();
    let active = true;
    void fetch(`${API_BASE}/api/cv101-hmi/config`, {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          setRuntimeConfig({
            enabled: false,
            tenantAuthorized: false,
            clearanceRole: "technician",
          });
          return;
        }
        const body = (await res.json().catch(() => null)) as {
          enabled?: unknown;
          tenantId?: unknown;
          tenantAuthorized?: unknown;
          clearanceRole?: unknown;
        } | null;
        if (!active) return;
        const tenantMatchesSession =
          !tenantId ||
          typeof body?.tenantId !== "string" ||
          body.tenantId === tenantId;
        setRuntimeConfig({
          enabled: body?.enabled === true,
          tenantAuthorized: body?.tenantAuthorized !== false && tenantMatchesSession,
          clearanceRole: resolveClearanceRole(
            typeof body?.clearanceRole === "string" ? body.clearanceRole : null,
          ),
        });
      })
      .catch(() => {
        if (active) {
          setRuntimeConfig({
            enabled: false,
            tenantAuthorized: false,
            clearanceRole: "technician",
          });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabledProp, tenantId, userId]);

  const enabled =
    typeof enabledProp === "boolean" ? enabledProp : runtimeConfig?.enabled === true;

  const allowedTenantIds = useMemo(
    () => allowedTenantIdsProp ?? [],
    [allowedTenantIdsProp],
  );

  // R2-F1: Server-verified role takes precedence when runtime config is active; always least-privilege.
  const effectiveClearanceRole: ClearanceRole =
    runtimeConfig?.enabled === true
      ? runtimeConfig.clearanceRole
      : resolveClearanceRole(userRole);

  // F1 + R2-F2: Validate authorized replay boundary independently of supplied trace BEFORE rendering.
  const authorization = useMemo(() => {
    if (runtimeConfig?.enabled === true && runtimeConfig.tenantAuthorized === false) {
      return {
        authorized: false as const,
        trace: null,
        denyReason: "tenant_not_authorized" as const,
        denyMessage:
          "CV-101 Stage 1 replay is not authorized for this tenant. No fixture data was loaded.",
      };
    }
    return resolveAuthorizedCv101Replay({
      userId,
      tenantId,
      assetTag,
      assetId,
      explicitTrace: traceProp,
      allowedTenantIds,
    });
  }, [allowedTenantIds, assetId, assetTag, runtimeConfig, tenantId, traceProp, userId]);

  const authorizedTrace = authorization.authorized ? authorization.trace : null;
  const traceRevision = useMemo(
    () => computeTraceRevision(authorizedTrace),
    [authorizedTrace],
  );

  // Derive active identity independently from the authorized CV-101 binding (never from unvalidated trace).
  const effectiveUserId = userId?.trim() || "unauthenticated-user";
  const effectiveTenantId = tenantId?.trim() || "unauthenticated-tenant";
  const effectiveAssetId = authorization.authorized
    ? CV101_CANONICAL_ASSET_ID
    : "unauthorized-asset";
  const effectiveUnsPath = authorization.authorized
    ? CV101_CANONICAL_UNS_PATH
    : "unauthorized.scope";
  const effectiveSourceSystem = authorizedTrace?.sourceSystem ?? "unauthorized";
  const effectiveJobId = `notebook:${notebookId}`;

  const authIdentityKey = `${effectiveTenantId}|${effectiveAssetId}|${effectiveJobId}|${effectiveUserId}|${authorization.authorized ? "1" : "0"}`;
  const openTriggerRef = useRef<() => void>(() => {});
  const handleMenuOpen = useCallback(() => {
    openTriggerRef.current();
  }, []);

  const { inMenu, focusMore } = useMenuItem(enabled ? CV101_HMI_ITEM : null, handleMenuOpen);

  if (!enabled) return null;

  return (
    <Cv101HmiReplayPanelInner
      key={authIdentityKey}
      effectiveUserId={effectiveUserId}
      effectiveTenantId={effectiveTenantId}
      effectiveAssetId={effectiveAssetId}
      effectiveUnsPath={effectiveUnsPath}
      effectiveSourceSystem={effectiveSourceSystem}
      effectiveJobId={effectiveJobId}
      effectiveClearanceRole={effectiveClearanceRole}
      authorizedTrace={authorizedTrace}
      traceRevision={traceRevision}
      denyMessage={authorization.denyMessage}
      inMenu={inMenu}
      focusMore={focusMore}
      openTriggerRef={openTriggerRef}
      onSilenceAudio={onSilenceAudio}
    />
  );
}

interface Cv101HmiReplayPanelInnerProps {
  readonly effectiveUserId: string;
  readonly effectiveTenantId: string;
  readonly effectiveAssetId: string;
  readonly effectiveUnsPath: string;
  readonly effectiveSourceSystem: string;
  readonly effectiveJobId: string;
  readonly effectiveClearanceRole: ClearanceRole;
  readonly authorizedTrace: Cv101ReplayTrace | null;
  readonly traceRevision: string;
  readonly denyMessage: string | null;
  readonly inMenu: boolean;
  readonly focusMore: () => void;
  readonly openTriggerRef: { current: () => void };
  readonly onSilenceAudio?: () => void;
}

function Cv101HmiReplayPanelInner({
  effectiveUserId,
  effectiveTenantId,
  effectiveAssetId,
  effectiveUnsPath,
  effectiveSourceSystem,
  effectiveJobId,
  effectiveClearanceRole,
  authorizedTrace,
  traceRevision,
  denyMessage,
  inMenu,
  focusMore,
  openTriggerRef,
  onSilenceAudio,
}: Cv101HmiReplayPanelInnerProps) {
  const [sessionState, setSessionState] = useState<Cv101HmiSessionState>(() =>
    createInitialHmiSessionState(),
  );
  const [draftQuestion, setDraftQuestion] = useState("");

  const epochRef = useRef(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onSilenceAudioRef = useRef(onSilenceAudio);
  const sessionActiveRef = useRef(false);

  useEffect(() => {
    onSilenceAudioRef.current = onSilenceAudio;
  }, [onSilenceAudio]);

  // R2-F3: Synchronously mask stale answers/markers whenever the trace revision changes in place.
  const renderedSessionState: Cv101HmiSessionState =
    sessionState.lastAnswer !== null && sessionState.evidenceRevision !== traceRevision
      ? { ...sessionState, lastAnswer: null, selectedMarkerId: null }
      : sessionState;

  const isOpen =
    renderedSessionState.phase !== "closed" && renderedSessionState.phase !== "ended";

  useEffect(() => {
    sessionActiveRef.current = isOpen;
  }, [isOpen]);

  const scopeKey = useMemo(
    () => ({
      tenantId: effectiveTenantId,
      assetId: effectiveAssetId,
      jobId: effectiveJobId,
    }),
    [effectiveAssetId, effectiveJobId, effectiveTenantId],
  );

  const buildScope = useCallback((): HmiSessionScope => {
    epochRef.current += 1;
    return createCv101SessionScope({
      userId: effectiveUserId,
      tenantId: effectiveTenantId,
      jobId: effectiveJobId,
      assetId: effectiveAssetId,
      unsPath: effectiveUnsPath,
      sourceSystem: effectiveSourceSystem,
      sessionEpoch: epochRef.current,
    });
  }, [
    effectiveAssetId,
    effectiveJobId,
    effectiveSourceSystem,
    effectiveTenantId,
    effectiveUnsPath,
    effectiveUserId,
  ]);

  const handleOpen = useCallback(() => {
    const store = safeLocalStorage();
    const sharedState = loadDurableHoldState(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);
    setDraftQuestion("");
    setSessionState((prev) => openHmiSession(prev, buildScope(), sharedState, localHold));
  }, [buildScope, effectiveUserId, scopeKey]);

  useEffect(() => {
    openTriggerRef.current = handleOpen;
  }, [handleOpen, openTriggerRef]);

  // F9: Native modal <dialog> synced with open state so FactoryLMShell Back/Escape and Tab focus trap apply.
  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (isOpen && !d.open) {
      d.showModal();
      const focusTarget = d.querySelector<HTMLElement>(
        '[data-testid="cv101-close-btn"], [data-testid="cv101-stop-btn"]',
      );
      focusTarget?.focus();
    } else if (!isOpen && d.open) {
      d.close();
    }
  }, [isOpen]);

  // F4 + R2-F1: Live cross-tab hold & authorized-clearance synchronization via window storage events.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sharedKey = durableHoldStorageKey(
      scopeKey.tenantId,
      scopeKey.assetId,
      scopeKey.jobId,
    );
    const localKey = localStopHoldStorageKey(
      scopeKey.tenantId,
      scopeKey.assetId,
      scopeKey.jobId,
      effectiveUserId,
    );
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== sharedKey && event.key !== localKey) {
        return;
      }
      const store = safeLocalStorage();
      const sharedState = loadDurableHoldState(store, scopeKey);
      const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);
      setSessionState((prev) => {
        const scope = prev.activeScope ?? buildScope();
        const reconciled = reconcileSessionWithHolds(prev, scope, sharedState, localHold);
        if (reconciled.holdKind !== prev.holdKind && reconciled.holdKind !== "none") {
          onSilenceAudioRef.current?.();
        }
        return reconciled;
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [buildScope, effectiveUserId, scopeKey]);

  // Teardown silence on true unmount (user/tenant/notebook/asset/auth switch or sign-out — AC06, R2-F5).
  useEffect(() => {
    return () => {
      if (sessionActiveRef.current) {
        onSilenceAudioRef.current?.();
      }
    };
  }, []);

  const finalizeClose = () => {
    if (!sessionActiveRef.current) return;
    sessionActiveRef.current = false;
    onSilenceAudioRef.current?.();
    // R2-F5: Always wipe unsent draft text on close so reopening starts clean.
    setDraftQuestion("");
    setSessionState((prev) => purgeSession(prev, "close"));
    if (inMenu) {
      focusMore();
    } else {
      triggerRef.current?.focus();
    }
  };

  const requestClose = () => {
    const d = dialogRef.current;
    if (d?.open) {
      d.close();
    } else {
      finalizeClose();
    }
  };

  const persistActiveHold = (
    state: Cv101HmiSessionState,
    scope: HmiSessionScope,
    store: SimpleKeyValueStore | null,
  ): Cv101HmiSessionState => {
    if (state.holdKind === "none" || !state.holdBanner) return state;
    if (state.holdKind === "local_stop") {
      const res = saveLocalStopHold(store, scopeKey, scope.userId, {
        tenantId: scope.tenantId,
        assetId: scope.assetId,
        jobId: scope.jobId,
        holdKind: "local_stop",
        banner: state.holdBanner,
        ownerUserId: scope.userId,
      });
      return res.ok
        ? { ...state, holdPersistenceWarning: null }
        : { ...state, holdPersistenceWarning: HOLD_PERSISTENCE_WARNING };
    }
    const res = saveDurableHold(store, scopeKey, {
      tenantId: scope.tenantId,
      assetId: scope.assetId,
      jobId: scope.jobId,
      holdKind: state.holdKind,
      banner: state.holdBanner,
      ownerUserId: scope.userId,
    });
    if (!res.ok && res.error !== "downgrade_rejected") {
      return { ...state, holdPersistenceWarning: HOLD_PERSISTENCE_WARNING };
    }
    return {
      ...state,
      holdVersion: Math.max(state.holdVersion, res.version ?? state.holdVersion),
      holdPersistenceWarning: null,
    };
  };

  const handleSubmitQuestion = (question: string) => {
    const store = safeLocalStorage();
    const sharedState = loadDurableHoldState(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);

    setSessionState((prev) => {
      // R2-F3: Mint a new session epoch when sourceSystem or unsPath changes for a replacement trace.
      const scope =
        prev.activeScope &&
        prev.activeScope.sourceSystem === effectiveSourceSystem &&
        prev.activeScope.unsPath === effectiveUnsPath
          ? prev.activeScope
          : buildScope();
      const base = prev.activeScope
        ? reconcileSessionWithHolds(
            { ...prev, activeScope: scope },
            scope,
            sharedState,
            localHold,
          )
        : openHmiSession(prev, scope, sharedState, localHold);

      // F1: Local silence & emergency holds remain effective independently of replay evidence authorization.
      if (!authorizedTrace) {
        const intent = classifyCv101Intent(question);
        if (intent.kind === "emergency_hold") {
          onSilenceAudioRef.current?.();
          const held = applyHold(base, "emergency", COPY_EMERGENCY_BANNER, scope.userId);
          return persistActiveHold(held, scope, store);
        }
        if (intent.kind === "silence_hold") {
          onSilenceAudioRef.current?.();
          const held = applyHold(base, "local_stop", COPY_STOP_MIRA_SILENT, scope.userId);
          return persistActiveHold(held, scope, store);
        }
        return {
          ...base,
          scopeRejectionNotice:
            denyMessage ?? "Replay access is not authorized for this scope.",
        };
      }

      const { state: next, answer } = evaluateCv101Turn(base, authorizedTrace, scope, question);
      if (answer.silenceAudio) {
        onSilenceAudioRef.current?.();
      }
      if (answer.kind === "scope_rejected") {
        // F1: Never silently ignore a scope rejection — surface it visibly and allow Stop/emergency holds.
        const intent = classifyCv101Intent(question);
        if (intent.kind === "emergency_hold") {
          const held = applyHold(base, "emergency", COPY_EMERGENCY_BANNER, scope.userId);
          return persistActiveHold(held, scope, store);
        }
        if (intent.kind === "silence_hold") {
          const held = applyHold(base, "local_stop", COPY_STOP_MIRA_SILENT, scope.userId);
          return persistActiveHold(held, scope, store);
        }
        return {
          ...base,
          scopeRejectionNotice: `Turn rejected (${answer.rejectReason ?? "scope_mismatch"}). No machine command was sent.`,
        };
      }

      return persistActiveHold(
        { ...next, evidenceRevision: traceRevision },
        scope,
        store,
      );
    });
  };

  const handleStopSilence = () => {
    handleSubmitQuestion("Stop");
  };

  const handleClearHold = (requestedRole: ClearanceRole) => {
    const store = safeLocalStorage();
    const sharedState = loadDurableHoldState(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);

    // R2-F1: Enforce authenticated role ceiling — a technician can never escalate via client callback.
    const roleRank = (r: ClearanceRole): number =>
      r === "safety_owner" ? 2 : r === "supervisor" ? 1 : 0;
    const effectiveRole: ClearanceRole =
      roleRank(requestedRole) <= roleRank(effectiveClearanceRole)
        ? requestedRole
        : effectiveClearanceRole;

    setSessionState((prev) => {
      const scope = prev.activeScope ?? buildScope();
      // F4 + R2-F1: Always reconcile against current durable holds BEFORE attempting clearance.
      const reconciled = reconcileSessionWithHolds(prev, scope, sharedState, localHold);
      const res = clearHold(reconciled, effectiveRole, scope.userId);
      if (!res.cleared) {
        if (reconciled.holdKind !== prev.holdKind) {
          onSilenceAudioRef.current?.();
        }
        return reconciled;
      }
      if (reconciled.holdKind === "local_stop") {
        // F4 + F8: Clearing a local silence hold removes ONLY the user's local hold key, NEVER shared emergency holds.
        saveLocalStopHold(store, scopeKey, scope.userId, null);
        return res.state;
      }
      if (reconciled.holdKind === "supervisor" || reconciled.holdKind === "emergency") {
        const clearWrite = saveDurableHold(store, scopeKey, null, {
          expectedVersion: sharedState?.version,
          clearedByRole: effectiveRole,
          clearedByUserId: scope.userId,
        });
        saveLocalStopHold(store, scopeKey, scope.userId, null);
        return {
          ...res.state,
          holdVersion: Math.max(res.state.holdVersion, clearWrite.version ?? res.state.holdVersion),
        };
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
      <dialog
        ref={dialogRef}
        className="cv101-hmi-dialog"
        aria-label="Ask MIRA — CV-101 HMI"
        data-testid="cv101-hmi-dialog"
        onClose={finalizeClose}
        onKeyDown={(e) => {
          if (e.key !== "Tab") return;
          const d = dialogRef.current;
          if (!d) return;
          const focusable = Array.from(
            d.querySelectorAll<HTMLElement>(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
            ),
          );
          if (focusable.length === 0) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          const active = document.activeElement as HTMLElement | null;
          if (e.shiftKey) {
            if (!active || !d.contains(active) || active === first) {
              e.preventDefault();
              last.focus();
            }
          } else if (!active || !d.contains(active) || active === last) {
            e.preventDefault();
            first.focus();
          }
        }}
      >
        {isOpen ? (
          <Cv101HmiReplayView
            state={renderedSessionState}
            trace={authorizedTrace}
            clearanceRole={effectiveClearanceRole}
            denyMessage={denyMessage}
            draftQuestion={draftQuestion}
            onDraftQuestionChange={setDraftQuestion}
            onSubmitQuestion={handleSubmitQuestion}
            onStopSilence={handleStopSilence}
            onClearHold={handleClearHold}
            onSelectMarker={(markerId) =>
              setSessionState((prev) => ({ ...prev, selectedMarkerId: markerId }))
            }
            onClose={requestClose}
          />
        ) : null}
      </dialog>
    </>
  );
}
