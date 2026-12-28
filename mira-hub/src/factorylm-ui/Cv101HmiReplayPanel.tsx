"use client";
/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Read-only CV-101 Ask MIRA shared-UI replica
 * and interactive Trends evidence panel (AC01–AC07, Cases A & B, D1–D6 locked).
 *
 * Canonical Hub adapter inside `mira-hub/src/factorylm-ui/` (zero guarded-legacy edits,
 * zero `public/` assets, --fl-* / --fl-workspace-* tokens ONLY, default-OFF server runtime
 * feature flag via `GET /api/cv101-hmi/config`, server-authoritative shared holds via
 * `GET/POST /api/cv101-hmi/holds`).
 *
 * Zero LLM calls, zero paid providers, zero PLC write paths, zero camera capture.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { API_BASE } from "@/lib/config";
import {
  COPY_EMERGENCY_BANNER,
  COPY_STOP_MIRA_SILENT,
  CURRENT_CLAIM_MAX_AGE_SECONDS,
  CV101_CANONICAL_ASSET_ID,
  CV101_CANONICAL_UNS_PATH,
  SYSTEM_HEALTH_MAX_AGE_SECONDS,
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
  isAuthorizedClearanceRecord,
  loadDurableHold,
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
  type DurableHoldStateRecord,
  type HmiEventMarker,
  type HmiSessionScope,
  type HoldScopeKey,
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
const HOLD_SERVER_SYNC_WARNING =
  "Hold active in this session, but server sync failed — clearance requires server connectivity.";
const CLEARANCE_STORAGE_ERROR =
  "Clearance could not be persisted to browser storage. Hold remains active.";
const CLEARANCE_CONFLICT_ERROR =
  "Hold changed before clearance was confirmed. Review the current hold and confirm again.";
const CLEARANCE_DENIED_ERROR =
  "Clearance denied: authorized supervisor or safety owner role required.";
const CLEARANCE_SERVER_ERROR =
  "Could not verify clearance with the server. Hold remains active.";

const DEFAULT_RUNTIME_POLL_INTERVAL_MS = 15_000;

export interface ClearanceTarget {
  readonly incidentId: string;
  readonly version: number;
}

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

/**
 * R3-F7: Computes the exact millisecond delay until the next live freshness boundary
 * (10.0 s current-claim expiry, then 60.0 s system-health expiry). Returns `null` for
 * deterministic replay traces or live traces already past both thresholds.
 */
export function computeNextLiveExpiryDelayMs(
  trace: Cv101ReplayTrace | null,
  currentEvalMs: number,
): number | null {
  if (!trace || trace.sourceMode !== "live" || !Number.isFinite(currentEvalMs)) {
    return null;
  }
  const prov = evaluateProvenanceState(
    trace.samples,
    "live",
    new Date(currentEvalMs).toISOString(),
    "vfd_frequency",
  );
  if (!prov.newestAcquisitionTime) return null;
  const newestMs = Date.parse(prov.newestAcquisitionTime);
  if (!Number.isFinite(newestMs)) return null;

  const currentClaimExpiryMs = newestMs + CURRENT_CLAIM_MAX_AGE_SECONDS * 1000 + 1;
  if (currentEvalMs < currentClaimExpiryMs) {
    return Math.max(1, currentClaimExpiryMs - currentEvalMs);
  }
  const healthExpiryMs = newestMs + SYSTEM_HEALTH_MAX_AGE_SECONDS * 1000 + 1;
  if (currentEvalMs < healthExpiryMs) {
    return Math.max(1, healthExpiryMs - currentEvalMs);
  }
  return null;
}

interface LiveClockSnapshot {
  readonly traceRevision: string;
  readonly offsetMs: number;
}

/**
 * R3-F7: Progressing evaluation clock for mounted `"live"` traces that schedules exact
 * expiry at 10 s (current claim) and 60 s (system health) while keeping `"replay"` fixed.
 */
function useLiveEvalClock(
  trace: Cv101ReplayTrace | null,
  traceRevision: string,
  disabled = false,
): {
  readonly effectiveEvalTimeIso: string | null;
  readonly getFreshEvalTimeIso: () => string | null;
} {
  const [clock, setClock] = useState<LiveClockSnapshot>(() => ({
    traceRevision,
    offsetMs: 0,
  }));
  const anchorRef = useRef<{ revision: string; wallMs: number }>({
    revision: "",
    wallMs: 0,
  });

  const activeOffsetMs =
    !disabled && trace?.sourceMode === "live" && clock.traceRevision === traceRevision
      ? clock.offsetMs
      : 0;

  useEffect(() => {
    if (disabled || !trace || trace.sourceMode !== "live") return;
    if (anchorRef.current.revision !== traceRevision) {
      anchorRef.current = { revision: traceRevision, wallMs: Date.now() };
    }
    const baseEvalMs = Date.parse(trace.evalTimeIso);
    if (!Number.isFinite(baseEvalMs)) return;

    const elapsedNow = Math.max(0, Date.now() - anchorRef.current.wallMs);
    const currentEvalMs = baseEvalMs + Math.max(activeOffsetMs, elapsedNow);
    const delayMs = computeNextLiveExpiryDelayMs(trace, currentEvalMs);
    if (delayMs === null) return;

    const timer = setTimeout(() => {
      const nextOffset = Math.max(0, Date.now() - anchorRef.current.wallMs);
      setClock({ traceRevision, offsetMs: nextOffset });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [activeOffsetMs, disabled, trace, traceRevision]);

  const effectiveEvalTimeIso = useMemo(() => {
    if (!trace) return null;
    if (disabled || trace.sourceMode !== "live" || activeOffsetMs === 0) {
      return trace.evalTimeIso;
    }
    const baseEvalMs = Date.parse(trace.evalTimeIso);
    if (!Number.isFinite(baseEvalMs)) return trace.evalTimeIso;
    return new Date(baseEvalMs + activeOffsetMs).toISOString();
  }, [activeOffsetMs, disabled, trace]);

  const getFreshEvalTimeIso = useCallback((): string | null => {
    if (!trace) return null;
    if (disabled || trace.sourceMode !== "live") return trace.evalTimeIso;
    const baseEvalMs = Date.parse(trace.evalTimeIso);
    if (!Number.isFinite(baseEvalMs)) return trace.evalTimeIso;
    const elapsed =
      anchorRef.current.revision === traceRevision
        ? Math.max(0, Date.now() - anchorRef.current.wallMs)
        : 0;
    return new Date(baseEvalMs + Math.max(activeOffsetMs, elapsed)).toISOString();
  }, [activeOffsetMs, disabled, trace, traceRevision]);

  return { effectiveEvalTimeIso, getFreshEvalTimeIso };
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
    const healthPrefix = provenance.systemHealthStale
      ? "System health stale (>60 s telemetry outage) · "
      : "";
    return trace.alarms.length > 0
      ? `${healthPrefix}Alarms (stale — current status unverified): ${trace.alarms.join(", ")}`
      : `${healthPrefix}Alarms: Status unverified (stale telemetry) · Read-only HMI replica (no machine commands)`;
  }
  return trace.alarms.length > 0
    ? `Alarms: ${trace.alarms.join(", ")}`
    : "Alarms: None active · Read-only HMI replica (no machine commands)";
}

export interface Cv101HmiReplayViewProps {
  readonly state: Cv101HmiSessionState;
  readonly trace: Cv101ReplayTrace | null;
  readonly clearanceRole?: ClearanceRole;
  readonly clearancePending?: boolean;
  readonly evalTimeIsoOverride?: string | null;
  readonly denyMessage?: string | null;
  readonly draftQuestion: string;
  readonly onDraftQuestionChange: (next: string) => void;
  readonly onSubmitQuestion: (question: string) => void;
  readonly onStopSilence: () => void;
  readonly onClearHold: (role: ClearanceRole, target?: ClearanceTarget) => void;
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
  clearancePending = false,
  evalTimeIsoOverride,
  denyMessage = null,
  draftQuestion,
  onDraftQuestionChange,
  onSubmitQuestion,
  onStopSilence,
  onClearHold,
  onSelectMarker,
  onClose,
}: Cv101HmiReplayViewProps) {
  // R3-F4: Bind clearance confirmation strictly to the presented hold's (incidentId, version).
  const [confirmingTarget, setConfirmingTarget] = useState<ClearanceTarget | null>(null);

  const viewTraceRevision = useMemo(() => computeTraceRevision(trace), [trace]);
  const { effectiveEvalTimeIso: ownLiveEvalIso } = useLiveEvalClock(
    trace,
    viewTraceRevision,
    typeof evalTimeIsoOverride === "string",
  );
  const evalTimeIso =
    typeof evalTimeIsoOverride === "string"
      ? evalTimeIsoOverride
      : (ownLiveEvalIso ?? trace?.evalTimeIso ?? "");

  const provenance: ProvenanceEvaluation | null = trace
    ? evaluateProvenanceState(
        trace.samples,
        trace.sourceMode,
        evalTimeIso,
        "vfd_frequency",
      )
    : null;
  const effectiveMode: SourceProvenanceMode = provenance?.mode ?? "unavailable";
  const effectiveBadgeLabel = provenance?.displayLabel ?? "Unavailable";
  const systemHealthStale = provenance?.systemHealthStale === true;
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
  // R2-F1 + R3-F1: Only authenticated supervisor / safety_owner sees shared emergency/supervisor clearance controls.
  const canClearSharedHold =
    isSharedHold &&
    state.holdIncidentId !== null &&
    (clearanceRole === "supervisor" || clearanceRole === "safety_owner");
  // R3-F4: Synchronously invalidate confirmation whenever a newer incident or version arrives.
  const confirmMatchesCurrentHold =
    confirmingTarget !== null &&
    state.holdIncidentId !== null &&
    confirmingTarget.incidentId === state.holdIncidentId &&
    confirmingTarget.version === state.holdVersion;
  const showConfirmBar = canClearSharedHold && confirmMatchesCurrentHold;
  const alarmStripText = formatAlarmStripText(state, trace, provenance, isHeld);

  return (
    <div
      className="cv101-hmi-panel"
      data-testid="cv101-hmi-panel"
      data-phase={state.phase}
      data-provenance-mode={effectiveMode}
      data-system-health-stale={systemHealthStale ? "true" : "false"}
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
            data-system-health-stale={systemHealthStale ? "true" : "false"}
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

      {/* Always-visible alarms / emergency / hold strip (AC01, AC07, AC09, F3, F10, R2-F1, R3-F1/F2/F4). */}
      <div
        className="cv101-alarms-strip"
        data-testid="cv101-alarms-strip"
        data-hold-incident-id={state.holdIncidentId ?? ""}
        data-hold-version={String(state.holdVersion)}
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
            disabled={clearancePending}
            onClick={() => {
              if (state.holdIncidentId) {
                setConfirmingTarget({
                  incidentId: state.holdIncidentId,
                  version: state.holdVersion,
                });
              }
            }}
          >
            {isEmergency
              ? "Clear Emergency Hold (Authorized)"
              : "Clear Supervisor Hold (Authorized)"}
          </button>
        ) : null}
        {showConfirmBar && confirmingTarget ? (
          <div
            data-testid="cv101-confirm-shared-clearance-bar"
            data-target-incident-id={confirmingTarget.incidentId}
            data-target-version={String(confirmingTarget.version)}
            style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}
          >
            <span style={{ fontSize: "var(--fl-workspace-fs-sm)", fontWeight: 600 }}>
              Confirm site safety clearance is complete before resuming MIRA.
            </span>
            <button
              type="button"
              data-testid="cv101-confirm-shared-clearance"
              style={PRIMARY_BTN_STYLE}
              disabled={clearancePending}
              onClick={() => {
                const capturedTarget = confirmingTarget;
                setConfirmingTarget(null);
                onClearHold(clearanceRole, capturedTarget);
              }}
            >
              {clearancePending ? "Verifying Clearance…" : "Confirm Clearance & Resume"}
            </button>
            <button
              type="button"
              data-testid="cv101-cancel-shared-clearance"
              style={TAP_BTN_BASE}
              disabled={clearancePending}
              onClick={() => setConfirmingTarget(null)}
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
  /** Bounded config revalidation interval in ms for mounted runtime kill-switch/revocation (R3-F5). */
  readonly runtimePollIntervalMs?: number;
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

function parseServerHoldEnvelope(
  raw: unknown,
  scopeKey: HoldScopeKey,
): DurableHoldStateRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<DurableHoldStateRecord>;
  if (
    candidate.authority !== "server" ||
    candidate.tenantId !== scopeKey.tenantId ||
    candidate.assetId !== scopeKey.assetId ||
    candidate.jobId !== scopeKey.jobId ||
    typeof candidate.version !== "number" ||
    candidate.version <= 0
  ) {
    return null;
  }
  if (
    candidate.holdKind === "emergency" ||
    candidate.holdKind === "supervisor"
  ) {
    if (
      typeof candidate.banner !== "string" ||
      typeof candidate.incidentId !== "string" ||
      !candidate.incidentId.trim()
    ) {
      return null;
    }
    return {
      tenantId: candidate.tenantId,
      assetId: candidate.assetId,
      jobId: candidate.jobId,
      holdKind: candidate.holdKind,
      banner: candidate.banner,
      incidentId: candidate.incidentId,
      ownerUserId: typeof candidate.ownerUserId === "string" ? candidate.ownerUserId : undefined,
      version: candidate.version,
      authority: "server",
      updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : undefined,
    };
  }
  if (
    candidate.holdKind === "none" &&
    (candidate.clearedByRole === "supervisor" || candidate.clearedByRole === "safety_owner") &&
    typeof candidate.clearedIncidentId === "string" &&
    candidate.clearedIncidentId.trim().length > 0
  ) {
    return {
      tenantId: candidate.tenantId,
      assetId: candidate.assetId,
      jobId: candidate.jobId,
      holdKind: "none",
      banner: "",
      clearedIncidentId: candidate.clearedIncidentId,
      clearedByRole: candidate.clearedByRole,
      clearedByUserId:
        typeof candidate.clearedByUserId === "string" ? candidate.clearedByUserId : undefined,
      version: candidate.version,
      authority: "server",
      updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : undefined,
    };
  }
  return null;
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
  runtimePollIntervalMs = DEFAULT_RUNTIME_POLL_INTERVAL_MS,
  onSilenceAudio,
}: Cv101HmiReplayPanelProps) {
  // R2-F6 + R3-F5: Runtime server-controlled feature flag via GET /api/cv101-hmi/config (default OFF),
  // revalidated on mount, open, focus/visibility, and bounded interval so mounted clients tear down
  // within the documented rollback window without page reload.
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfigPayload | null>(null);
  const [serverRoleOverride, setServerRoleOverride] = useState<ClearanceRole | null>(null);
  const configSeqRef = useRef(0);
  const configAbortRef = useRef<AbortController | null>(null);

  const revalidateConfig = useCallback(async () => {
    if (typeof enabledProp === "boolean") return;
    const seq = ++configSeqRef.current;
    configAbortRef.current?.abort();
    const controller = new AbortController();
    configAbortRef.current = controller;
    try {
      const res = await fetch(`${API_BASE}/api/cv101-hmi/config`, {
        credentials: "include",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (seq !== configSeqRef.current) return;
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
      if (seq !== configSeqRef.current) return;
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
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (seq !== configSeqRef.current) return;
      setRuntimeConfig({
        enabled: false,
        tenantAuthorized: false,
        clearanceRole: "technician",
      });
    }
  }, [enabledProp, tenantId]);

  useEffect(() => {
    if (typeof enabledProp === "boolean") return;
    let active = true;
    const triggerRevalidate = () => {
      if (active) void revalidateConfig();
    };
    const initialTimer = setTimeout(triggerRevalidate, 0);
    const intervalMs = Math.max(250, runtimePollIntervalMs);
    const timer = setInterval(triggerRevalidate, intervalMs);
    const onFocus = () => {
      triggerRevalidate();
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        triggerRevalidate();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      active = false;
      clearTimeout(initialTimer);
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      configAbortRef.current?.abort();
    };
  }, [enabledProp, revalidateConfig, runtimePollIntervalMs, userId]);

  const handleRuntimeDisabled = useCallback(() => {
    if (typeof enabledProp === "boolean") return;
    setRuntimeConfig({
      enabled: false,
      tenantAuthorized: false,
      clearanceRole: "technician",
    });
  }, [enabledProp]);

  const handleServerRoleSync = useCallback(
    (role: ClearanceRole) => {
      if (typeof enabledProp === "boolean") {
        setServerRoleOverride(role);
      } else {
        setRuntimeConfig((prev) => (prev ? { ...prev, clearanceRole: role } : prev));
      }
    },
    [enabledProp],
  );

  // R3-F5: Both feature disablement AND tenant revocation disable the mounted menu & panel immediately.
  const enabled =
    typeof enabledProp === "boolean"
      ? enabledProp
      : runtimeConfig?.enabled === true && runtimeConfig.tenantAuthorized === true;

  const allowedTenantIds = useMemo(
    () => allowedTenantIdsProp ?? [],
    [allowedTenantIdsProp],
  );

  // R2-F1 + R3-F1: Server-verified DB-fresh role takes precedence; always least-privilege.
  const effectiveClearanceRole: ClearanceRole =
    typeof enabledProp === "boolean"
      ? (serverRoleOverride ?? resolveClearanceRole(userRole))
      : runtimeConfig?.enabled === true
        ? runtimeConfig.clearanceRole
        : "technician";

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
      onRevalidateConfig={revalidateConfig}
      onRuntimeDisabled={handleRuntimeDisabled}
      onServerRoleSync={handleServerRoleSync}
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
  readonly onRevalidateConfig: () => Promise<void>;
  readonly onRuntimeDisabled: () => void;
  readonly onServerRoleSync: (role: ClearanceRole) => void;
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
  onRevalidateConfig,
  onRuntimeDisabled,
  onServerRoleSync,
  onSilenceAudio,
}: Cv101HmiReplayPanelInnerProps) {
  const [sessionState, setSessionState] = useState<Cv101HmiSessionState>(() =>
    createInitialHmiSessionState(),
  );
  const [draftQuestion, setDraftQuestion] = useState("");
  const [clearancePending, setClearancePending] = useState(false);

  const epochRef = useRef(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onSilenceAudioRef = useRef(onSilenceAudio);
  const sessionActiveRef = useRef(false);
  const sessionStateRef = useRef(sessionState);
  const clearancePendingRef = useRef(false);
  const holdsSyncSeqRef = useRef(0);
  const originatedIncidentsRef = useRef<Set<string>>(new Set());
  const pushedIncidentsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    onSilenceAudioRef.current = onSilenceAudio;
  }, [onSilenceAudio]);

  useEffect(() => {
    sessionStateRef.current = sessionState;
  }, [sessionState]);

  // R3-F7: Progressing evaluation clock for mounted live traces; deterministic fixed clock for replay.
  const { effectiveEvalTimeIso, getFreshEvalTimeIso } = useLiveEvalClock(
    authorizedTrace,
    traceRevision,
    false,
  );
  const effectiveTrace: Cv101ReplayTrace | null = useMemo(() => {
    if (!authorizedTrace) return null;
    if (
      authorizedTrace.sourceMode !== "live" ||
      !effectiveEvalTimeIso ||
      effectiveEvalTimeIso === authorizedTrace.evalTimeIso
    ) {
      return authorizedTrace;
    }
    return {
      ...authorizedTrace,
      evalTimeIso: effectiveEvalTimeIso,
    };
  }, [authorizedTrace, effectiveEvalTimeIso]);

  const effectiveProvenance = useMemo(
    () =>
      effectiveTrace
        ? evaluateProvenanceState(
            effectiveTrace.samples,
            effectiveTrace.sourceMode,
            effectiveTrace.evalTimeIso,
            "vfd_frequency",
          )
        : null,
    [effectiveTrace],
  );

  // R2-F3 + R3-F6 + R3-F7: Synchronously mask stale answers/markers whenever the trace revision
  // (including source/unit/label) OR live freshness state (live -> stale / health stale) changes.
  const effectiveEvidenceRevision = `${traceRevision}|${effectiveProvenance?.mode ?? "none"}|${effectiveProvenance?.systemHealthStale ? "1" : "0"}`;
  const renderedSessionState: Cv101HmiSessionState =
    sessionState.lastAnswer !== null && sessionState.evidenceRevision !== effectiveEvidenceRevision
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

  const pushSharedHoldToServer = useCallback(
    async (holdKind: "emergency" | "supervisor", incidentId: string) => {
      try {
        const res = await fetch(`${API_BASE}/api/cv101-hmi/holds`, {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            action: "raise",
            assetId: scopeKey.assetId,
            jobId: scopeKey.jobId,
            holdKind,
            incidentId,
          }),
        });
        if (res.status === 404) {
          onRuntimeDisabled();
          return;
        }
        const body = (await res.json().catch(() => null)) as {
          ok?: unknown;
          error?: unknown;
          hold?: unknown;
          clearanceRole?: unknown;
        } | null;
        if (typeof body?.clearanceRole === "string") {
          onServerRoleSync(resolveClearanceRole(body.clearanceRole));
        }
        if (res.status === 403 && body?.error === "tenant_not_authorized") {
          onRuntimeDisabled();
          return;
        }
        const serverHold = parseServerHoldEnvelope(body?.hold, scopeKey);
        if (!res.ok || body?.ok !== true || !serverHold) {
          setSessionState((prev) =>
            prev.holdKind === "emergency" || prev.holdKind === "supervisor"
              ? {
                  ...prev,
                  holdPersistenceWarning: prev.holdPersistenceWarning ?? HOLD_SERVER_SYNC_WARNING,
                }
              : prev,
          );
          return;
        }
        const store = safeLocalStorage();
        const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);
        if (serverHold.holdKind === "none") {
          setSessionState((prev) => {
            const scope = prev.activeScope ?? buildScope();
            return reconcileSessionWithHolds(prev, scope, serverHold, localHold);
          });
          return;
        }
        const existingCache = loadDurableHoldState(store, scopeKey);
        const alreadyCached =
          existingCache?.holdKind === serverHold.holdKind &&
          existingCache?.incidentId === serverHold.incidentId &&
          existingCache?.version === serverHold.version;
        const cacheWrite = alreadyCached
          ? { ok: true as const, version: serverHold.version, incidentId: serverHold.incidentId }
          : saveDurableHold(
              store,
              scopeKey,
              { ...serverHold, holdKind: serverHold.holdKind },
              { serverVersion: serverHold.version },
            );
        setSessionState((prev) => {
          const scope = prev.activeScope ?? buildScope();
          const reconciled = reconcileSessionWithHolds(prev, scope, serverHold, localHold);
          return {
            ...reconciled,
            holdPersistenceWarning:
              !cacheWrite.ok && cacheWrite.error !== "storage_unavailable"
                ? HOLD_PERSISTENCE_WARNING
                : null,
          };
        });
      } catch {
        setSessionState((prev) =>
          prev.holdKind === "emergency" || prev.holdKind === "supervisor"
            ? {
                ...prev,
                holdPersistenceWarning: prev.holdPersistenceWarning ?? HOLD_SERVER_SYNC_WARNING,
              }
            : prev,
        );
      }
    },
    [buildScope, effectiveUserId, onRuntimeDisabled, onServerRoleSync, scopeKey],
  );

  // R3-F1: Reconcile shared holds & clearances strictly from the authenticated server endpoint.
  const syncServerHold = useCallback(
    async (options?: { readonly pushLocalIfMissing?: boolean }) => {
      const seq = ++holdsSyncSeqRef.current;
      const query = `assetId=${encodeURIComponent(scopeKey.assetId)}&jobId=${encodeURIComponent(scopeKey.jobId)}`;
      try {
        const res = await fetch(`${API_BASE}/api/cv101-hmi/holds?${query}`, {
          credentials: "include",
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        if (seq !== holdsSyncSeqRef.current) return;
        if (res.status === 404) {
          onRuntimeDisabled();
          return;
        }
        const body = (await res.json().catch(() => null)) as {
          ok?: unknown;
          error?: unknown;
          hold?: unknown;
          clearanceRole?: unknown;
        } | null;
        if (seq !== holdsSyncSeqRef.current) return;
        if (typeof body?.clearanceRole === "string") {
          onServerRoleSync(resolveClearanceRole(body.clearanceRole));
        }
        if (res.status === 403 && body?.error === "tenant_not_authorized") {
          onRuntimeDisabled();
          return;
        }
        if (!res.ok || body?.ok !== true) return;

        const serverHold = parseServerHoldEnvelope(body.hold, scopeKey);
        const store = safeLocalStorage();
        const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);

        if (serverHold && serverHold.holdKind !== "none") {
          if (serverHold.incidentId) {
            pushedIncidentsRef.current.add(serverHold.incidentId);
          }
          const existingCache = loadDurableHoldState(store, scopeKey);
          const alreadyCached =
            existingCache?.holdKind === serverHold.holdKind &&
            existingCache?.incidentId === serverHold.incidentId &&
            existingCache?.version === serverHold.version;
          if (!alreadyCached) {
            saveDurableHold(
              store,
              scopeKey,
              { ...serverHold, holdKind: serverHold.holdKind },
              { serverVersion: serverHold.version },
            );
          }
        }

        setSessionState((prev) => {
          const scope = prev.activeScope ?? buildScope();
          const reconciled = reconcileSessionWithHolds(prev, scope, serverHold, localHold);
          if (
            (reconciled.holdKind !== prev.holdKind && reconciled.holdKind !== "none") ||
            (reconciled.holdIncidentId !== prev.holdIncidentId && reconciled.holdKind !== "none")
          ) {
            onSilenceAudioRef.current?.();
          }
          return reconciled;
        });

        const latestLocal = sessionStateRef.current;
        if (
          options?.pushLocalIfMissing &&
          (latestLocal.holdKind === "emergency" || latestLocal.holdKind === "supervisor") &&
          latestLocal.holdIncidentId &&
          originatedIncidentsRef.current.has(latestLocal.holdIncidentId) &&
          (!serverHold ||
            (serverHold.holdKind === "none" &&
              serverHold.clearedIncidentId !== latestLocal.holdIncidentId) ||
            (serverHold.holdKind !== "none" &&
              serverHold.incidentId !== latestLocal.holdIncidentId))
        ) {
          void pushSharedHoldToServer(latestLocal.holdKind, latestLocal.holdIncidentId);
        }
      } catch {
        // Offline / server unreachable: keep active in-memory & cached holds intact (fail closed).
      }
    },
    [
      buildScope,
      effectiveUserId,
      onRuntimeDisabled,
      onServerRoleSync,
      pushSharedHoldToServer,
      scopeKey,
    ],
  );

  // Push locally originated shared holds (emergency / supervisor) to the authoritative server
  // once React commits the state (safe under React 18/19 automatic batching).
  useEffect(() => {
    if (
      (sessionState.holdKind === "emergency" || sessionState.holdKind === "supervisor") &&
      sessionState.holdIncidentId &&
      originatedIncidentsRef.current.has(sessionState.holdIncidentId) &&
      !pushedIncidentsRef.current.has(sessionState.holdIncidentId)
    ) {
      pushedIncidentsRef.current.add(sessionState.holdIncidentId);
      void pushSharedHoldToServer(sessionState.holdKind, sessionState.holdIncidentId);
    }
  }, [pushSharedHoldToServer, sessionState.holdIncidentId, sessionState.holdKind]);

  const handleOpen = useCallback(() => {
    const store = safeLocalStorage();
    // Browser storage supplies active hold cache only; clearance NEVER comes from storage (R3-F1).
    const cachedActiveHold = loadDurableHold(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);
    setDraftQuestion("");
    setSessionState((prev) => openHmiSession(prev, buildScope(), cachedActiveHold, localHold));
    void onRevalidateConfig();
    void syncServerHold({ pushLocalIfMissing: true });
  }, [buildScope, effectiveUserId, onRevalidateConfig, scopeKey, syncServerHold]);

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

  // F4 + R3-F1: Cross-tab storage events immediately adopt stronger ACTIVE holds from cache
  // and trigger an authenticated server sync for clearance verification (never trusting storage clearance).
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
      const cachedState = loadDurableHoldState(store, scopeKey);
      const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);
      setSessionState((prev) => {
        const scope = prev.activeScope ?? buildScope();
        // Because parseHoldStateRecord always sets authority: "storage", any clearance record
        // in localStorage is ignored here; active emergency/supervisor holds apply immediately.
        const reconciled = reconcileSessionWithHolds(prev, scope, cachedState, localHold);
        if (
          (reconciled.holdKind !== prev.holdKind && reconciled.holdKind !== "none") ||
          (reconciled.holdIncidentId !== prev.holdIncidentId && reconciled.holdKind !== "none")
        ) {
          onSilenceAudioRef.current?.();
        }
        return reconciled;
      });
      if (event.key === null || event.key === sharedKey) {
        void syncServerHold();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [buildScope, effectiveUserId, scopeKey, syncServerHold]);

  // Teardown silence & dialog close on true unmount (user/tenant/notebook/asset/auth switch,
  // runtime kill switch, or tenant revocation — AC06, R2-F5, R3-F5).
  useEffect(() => {
    const dialogEl = dialogRef.current;
    return () => {
      if (dialogEl?.open) {
        dialogEl.close();
      }
      if (sessionActiveRef.current) {
        sessionActiveRef.current = false;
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
    prevHoldIncidentId: string | null,
  ): {
    readonly state: Cv101HmiSessionState;
    readonly sharedRaiseToSync: {
      readonly holdKind: "emergency" | "supervisor";
      readonly incidentId: string;
    } | null;
  } => {
    if (state.holdKind === "none" || !state.holdBanner) {
      return { state, sharedRaiseToSync: null };
    }
    if (state.holdKind === "local_stop") {
      const res = saveLocalStopHold(store, scopeKey, scope.userId, {
        tenantId: scope.tenantId,
        assetId: scope.assetId,
        jobId: scope.jobId,
        holdKind: "local_stop",
        banner: state.holdBanner,
        incidentId: state.holdIncidentId ?? undefined,
        ownerUserId: scope.userId,
      });
      return {
        state: res.ok
          ? { ...state, holdPersistenceWarning: null }
          : { ...state, holdPersistenceWarning: HOLD_PERSISTENCE_WARNING },
        sharedRaiseToSync: null,
      };
    }

    const shouldPushToServer =
      state.holdIncidentId !== null && state.holdIncidentId !== prevHoldIncidentId;
    if (shouldPushToServer && state.holdIncidentId) {
      originatedIncidentsRef.current.add(state.holdIncidentId);
    }
    const res = saveDurableHold(store, scopeKey, {
      tenantId: scope.tenantId,
      assetId: scope.assetId,
      jobId: scope.jobId,
      holdKind: state.holdKind,
      banner: state.holdBanner,
      incidentId: state.holdIncidentId ?? undefined,
      ownerUserId: scope.userId,
      version: state.holdVersion,
    });
    if (!res.ok && res.error !== "downgrade_rejected") {
      return {
        state: { ...state, holdPersistenceWarning: HOLD_PERSISTENCE_WARNING },
        sharedRaiseToSync: null,
      };
    }
    const finalIncidentId = res.incidentId ?? state.holdIncidentId;
    if (shouldPushToServer && finalIncidentId) {
      originatedIncidentsRef.current.add(finalIncidentId);
    }
    return {
      state: {
        ...state,
        holdIncidentId: finalIncidentId,
        holdVersion: Math.max(state.holdVersion, res.version ?? state.holdVersion),
        holdPersistenceWarning: null,
      },
      sharedRaiseToSync: null,
    };
  };

  const handleSubmitQuestion = (question: string) => {
    const store = safeLocalStorage();
    const cachedActiveHold = loadDurableHold(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);

    // R3-F7: Evaluate live traces against the exact progressed evaluation clock at submit time.
    const freshEvalIso = getFreshEvalTimeIso();
    const turnTrace: Cv101ReplayTrace | null =
      authorizedTrace &&
      authorizedTrace.sourceMode === "live" &&
      freshEvalIso &&
      freshEvalIso !== authorizedTrace.evalTimeIso
        ? { ...authorizedTrace, evalTimeIso: freshEvalIso }
        : authorizedTrace;
    const turnProvenance = turnTrace
      ? evaluateProvenanceState(
          turnTrace.samples,
          turnTrace.sourceMode,
          turnTrace.evalTimeIso,
          "vfd_frequency",
        )
      : null;
    const turnEvidenceRevision = `${traceRevision}|${turnProvenance?.mode ?? "none"}|${turnProvenance?.systemHealthStale ? "1" : "0"}`;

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
            cachedActiveHold,
            localHold,
          )
        : openHmiSession(prev, scope, cachedActiveHold, localHold);

      // F1: Local silence & emergency holds remain effective independently of replay evidence authorization.
      if (!turnTrace) {
        const intent = classifyCv101Intent(question);
        if (intent.kind === "emergency_hold") {
          onSilenceAudioRef.current?.();
          const held = applyHold(base, "emergency", COPY_EMERGENCY_BANNER, scope.userId);
          return persistActiveHold(held, scope, store, base.holdIncidentId).state;
        }
        if (intent.kind === "silence_hold") {
          onSilenceAudioRef.current?.();
          const held = applyHold(base, "local_stop", COPY_STOP_MIRA_SILENT, scope.userId);
          return persistActiveHold(held, scope, store, base.holdIncidentId).state;
        }
        return {
          ...base,
          scopeRejectionNotice:
            denyMessage ?? "Replay access is not authorized for this scope.",
        };
      }

      const { state: next, answer } = evaluateCv101Turn(base, turnTrace, scope, question);
      if (answer.silenceAudio) {
        onSilenceAudioRef.current?.();
      }
      if (answer.kind === "scope_rejected") {
        // F1: Never silently ignore a scope rejection — surface it visibly and allow Stop/emergency holds.
        const intent = classifyCv101Intent(question);
        if (intent.kind === "emergency_hold") {
          const held = applyHold(base, "emergency", COPY_EMERGENCY_BANNER, scope.userId);
          return persistActiveHold(held, scope, store, base.holdIncidentId).state;
        }
        if (intent.kind === "silence_hold") {
          const held = applyHold(base, "local_stop", COPY_STOP_MIRA_SILENT, scope.userId);
          return persistActiveHold(held, scope, store, base.holdIncidentId).state;
        }
        return {
          ...base,
          scopeRejectionNotice: `Turn rejected (${answer.rejectReason ?? "scope_mismatch"}). No machine command was sent.`,
        };
      }

      return persistActiveHold(
        { ...next, evidenceRevision: turnEvidenceRevision },
        scope,
        store,
        base.holdIncidentId,
      ).state;
    });
  };

  const handleStopSilence = () => {
    handleSubmitQuestion("Stop");
  };

  const handleClearHold = (requestedRole: ClearanceRole, target?: ClearanceTarget) => {
    const store = safeLocalStorage();
    const cachedActiveHold = loadDurableHold(store, scopeKey);
    const localHold = loadLocalStopHold(store, scopeKey, effectiveUserId);

    // R2-F1: Enforce authenticated role ceiling — a technician can never escalate via client callback.
    const roleRank = (r: ClearanceRole): number =>
      r === "safety_owner" ? 2 : r === "supervisor" ? 1 : 0;
    const effectiveRole: ClearanceRole =
      roleRank(requestedRole) <= roleRank(effectiveClearanceRole)
        ? requestedRole
        : effectiveClearanceRole;

    const currentSnapshot = sessionStateRef.current;
    const currentScope = currentSnapshot.activeScope ?? buildScope();
    const preReconciled = reconcileSessionWithHolds(
      currentSnapshot,
      currentScope,
      cachedActiveHold,
      localHold,
    );

    if (preReconciled.holdKind === "none") return;

    // Local silence hold branch (user-scoped, fail closed on storage write failure — R3-F2).
    if (preReconciled.holdKind === "local_stop") {
      setSessionState((prev) => {
        const scope = prev.activeScope ?? buildScope();
        const reconciled = reconcileSessionWithHolds(prev, scope, cachedActiveHold, localHold);
        if (reconciled.holdKind !== "local_stop") {
          if (reconciled.holdKind !== prev.holdKind) {
            onSilenceAudioRef.current?.();
          }
          return reconciled;
        }
        const res = clearHold(reconciled, effectiveRole, scope.userId);
        if (!res.cleared) return reconciled;
        const localWrite = saveLocalStopHold(store, scopeKey, scope.userId, null);
        if (!localWrite.ok && localWrite.error !== "storage_unavailable") {
          return {
            ...reconciled,
            holdPersistenceWarning: CLEARANCE_STORAGE_ERROR,
          };
        }
        return res.state;
      });
      return;
    }

    // Shared emergency/supervisor hold branch — strictly server-authoritative (R3-F1/F2/F4).
    if (clearancePendingRef.current) return;

    if (effectiveRole !== "supervisor" && effectiveRole !== "safety_owner") {
      setSessionState((prev) => ({
        ...prev,
        holdPersistenceWarning: CLEARANCE_DENIED_ERROR,
      }));
      return;
    }

    if (
      !target ||
      !target.incidentId.trim() ||
      target.version <= 0 ||
      preReconciled.holdIncidentId !== target.incidentId ||
      preReconciled.holdVersion !== target.version
    ) {
      setSessionState((prev) => {
        const scope = prev.activeScope ?? buildScope();
        const reconciled = reconcileSessionWithHolds(prev, scope, cachedActiveHold, localHold);
        return {
          ...reconciled,
          holdPersistenceWarning: CLEARANCE_CONFLICT_ERROR,
        };
      });
      void syncServerHold();
      return;
    }

    const cachedVersionAtConfirm = cachedActiveHold?.version;
    clearancePendingRef.current = true;
    setClearancePending(true);

    void (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/cv101-hmi/holds`, {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            action: "clear",
            assetId: scopeKey.assetId,
            jobId: scopeKey.jobId,
            expectedIncidentId: target.incidentId,
            expectedVersion: target.version,
          }),
        });

        if (res.status === 404) {
          onRuntimeDisabled();
          setSessionState((prev) => ({
            ...prev,
            holdPersistenceWarning: CLEARANCE_SERVER_ERROR,
          }));
          return;
        }

        const body = (await res.json().catch(() => null)) as {
          ok?: unknown;
          error?: unknown;
          hold?: unknown;
          clearanceRole?: unknown;
        } | null;

        if (typeof body?.clearanceRole === "string") {
          onServerRoleSync(resolveClearanceRole(body.clearanceRole));
        }

        if (res.status === 403) {
          if (body?.error === "tenant_not_authorized") {
            onRuntimeDisabled();
            return;
          }
          const latestHold = parseServerHoldEnvelope(body?.hold, scopeKey);
          setSessionState((prev) => {
            const scope = prev.activeScope ?? buildScope();
            const reconciled = reconcileSessionWithHolds(
              prev,
              scope,
              latestHold,
              loadLocalStopHold(store, scopeKey, effectiveUserId),
            );
            return {
              ...reconciled,
              holdPersistenceWarning: CLEARANCE_DENIED_ERROR,
            };
          });
          return;
        }

        if (res.status === 409) {
          const latestHold = parseServerHoldEnvelope(body?.hold, scopeKey);
          if (latestHold && latestHold.holdKind !== "none") {
            saveDurableHold(
              store,
              scopeKey,
              { ...latestHold, holdKind: latestHold.holdKind },
              { serverVersion: latestHold.version },
            );
          }
          setSessionState((prev) => {
            const scope = prev.activeScope ?? buildScope();
            const reconciled = reconcileSessionWithHolds(
              prev,
              scope,
              latestHold,
              loadLocalStopHold(store, scopeKey, effectiveUserId),
            );
            return {
              ...reconciled,
              holdPersistenceWarning: CLEARANCE_CONFLICT_ERROR,
            };
          });
          return;
        }

        const clearedHold = parseServerHoldEnvelope(body?.hold, scopeKey);
        const scopeForCheck = sessionStateRef.current.activeScope ?? currentScope;
        if (
          !res.ok ||
          body?.ok !== true ||
          !isAuthorizedClearanceRecord(clearedHold, scopeForCheck) ||
          clearedHold.clearedIncidentId !== target.incidentId
        ) {
          setSessionState((prev) => ({
            ...prev,
            holdPersistenceWarning: CLEARANCE_SERVER_ERROR,
          }));
          void syncServerHold();
          return;
        }

        // R3-F2: Persist non-authoritative sync notification & clear local cache; NEVER commit
        // `ready` if readable browser storage throws or conflicted between read and save.
        const clearWrite = saveDurableHold(store, scopeKey, null, {
          authority: "server",
          expectedIncidentId: target.incidentId,
          expectedVersion: cachedVersionAtConfirm,
          serverVersion: clearedHold.version,
          clearedByRole: clearedHold.clearedByRole,
          clearedByUserId: clearedHold.clearedByUserId,
        });
        const localWrite = saveLocalStopHold(store, scopeKey, scopeForCheck.userId, null);

        if (
          (!clearWrite.ok && clearWrite.error !== "storage_unavailable") ||
          (!localWrite.ok && localWrite.error !== "storage_unavailable")
        ) {
          const isConflict = clearWrite.error === "version_conflict";
          const latestCached = loadDurableHold(store, scopeKey);
          setSessionState((prev) => {
            const scope = prev.activeScope ?? buildScope();
            const reconciled = reconcileSessionWithHolds(
              prev,
              scope,
              latestCached,
              loadLocalStopHold(store, scopeKey, effectiveUserId),
            );
            return {
              ...reconciled,
              holdPersistenceWarning: isConflict
                ? CLEARANCE_CONFLICT_ERROR
                : CLEARANCE_STORAGE_ERROR,
            };
          });
          if (isConflict) {
            void syncServerHold();
          }
          return;
        }

        // Authoritative server clearance + cache update both succeeded: commit ready state.
        setSessionState((prev) => {
          const scope = prev.activeScope ?? buildScope();
          const reconciled = reconcileSessionWithHolds(prev, scope, clearedHold, null);
          return {
            ...reconciled,
            holdPersistenceWarning: null,
          };
        });
      } catch {
        setSessionState((prev) => ({
          ...prev,
          holdPersistenceWarning: CLEARANCE_SERVER_ERROR,
        }));
      } finally {
        clearancePendingRef.current = false;
        setClearancePending(false);
      }
    })();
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
            trace={effectiveTrace}
            clearanceRole={effectiveClearanceRole}
            clearancePending={clearancePending}
            evalTimeIsoOverride={effectiveTrace?.evalTimeIso ?? null}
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
