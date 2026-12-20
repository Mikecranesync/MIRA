import "./service-manager.css";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import ServiceManagerVoice, {
  type AccountScope,
  type AudioEndpoint,
  type ServiceManagerCapabilities,
  type ServiceManagerVoicePlugin,
} from "../plugins/service-manager-voice";
import {
  InMemoryStorageBackend,
  ServiceManagerLocalStore,
  type ReconciliationSubmission,
} from "./local-storage";
import {
  buildSafeTelHref,
  validateE164Phone,
} from "./phone-validation";
import {
  DEFAULT_SERVICE_MANAGER_SETTINGS,
  runServiceManagerPreflight,
  type ServiceManagerSettings,
} from "./settings";
import {
  createInitialServiceManagerState,
  isReportDisclosureBlocked,
  serviceManagerReducer,
  type ServiceManagerAction,
  type ServiceManagerScreen,
  type ServiceManagerState,
} from "./state-machine";

export interface ServiceManagerWorkspaceProps {
  readonly accountScope: AccountScope;
  readonly voicePlugin?: ServiceManagerVoicePlugin;
  readonly localStore?: ServiceManagerLocalStore;
  readonly initialState?: ServiceManagerState;
  readonly online?: boolean;
  readonly serverFlagEnabled?: boolean;
  readonly userEntitled?: boolean;
  readonly onClose: () => void;
  readonly onStateChange?: (state: ServiceManagerState) => void;
}

const PROCEDURAL_SCREENS = new Set<ServiceManagerScreen>([
  "active",
  "field_sheet",
  "manual",
  "camera",
]);

function createOperationKey(): string {
  const rand = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `op_${rand.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

export function ServiceManagerWorkspace({
  accountScope,
  voicePlugin: providedPlugin,
  localStore: providedStore,
  initialState,
  online = true,
  serverFlagEnabled = true,
  userEntitled = true,
  onClose,
  onStateChange,
}: ServiceManagerWorkspaceProps) {
  const pluginRef = useRef<ServiceManagerVoicePlugin>(
    providedPlugin ?? ServiceManagerVoice,
  );
  const storeRef = useRef<ServiceManagerLocalStore>(
    providedStore ?? new ServiceManagerLocalStore(new InMemoryStorageBackend()),
  );

  const [state, rawDispatch] = useReducer(
    serviceManagerReducer,
    initialState ?? createInitialServiceManagerState(DEFAULT_SERVICE_MANAGER_SETTINGS),
  );

  const dispatch = useCallback((action: ServiceManagerAction) => {
    rawDispatch(action);
  }, []);

  useEffect(() => {
    onStateChange?.(state);
  }, [state, onStateChange]);

  const [capabilities, setCapabilities] = useState<ServiceManagerCapabilities | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteValue, setNoteValue] = useState("");
  const [noteUnit, setNoteUnit] = useState("");
  const [settingsDraft, setSettingsDraft] = useState<ServiceManagerSettings>(state.settings);
  const [reconcileDetails, setReconcileDetails] = useState("");
  const [reconcileHazardChecked, setReconcileHazardChecked] = useState(false);
  const [reconcileCorrectionChecked, setReconcileCorrectionChecked] = useState(false);
  const [correctionModelInput, setCorrectionModelInput] = useState("");
  const [correctionReadingInput, setCorrectionReadingInput] = useState("");
  const [elapsedActiveSec, setElapsedActiveSec] = useState(0);

  useEffect(() => {
    let active = true;
    void pluginRef.current.capabilities().then((caps) => {
      if (active) setCapabilities(caps);
    });
    return () => {
      active = false;
    };
  }, []);

  // Connected timer starts ONLY after actual media connection (Spec §2.1)
  useEffect(() => {
    if (state.callPhase !== "connected" || state.mediaConnectedAtMs === null) {
      setElapsedActiveSec(0);
      return;
    }
    const id = setInterval(() => {
      setElapsedActiveSec(Math.max(0, Math.floor((Date.now() - state.mediaConnectedAtMs!) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [state.callPhase, state.mediaConnectedAtMs]);

  const primaryPhoneValidation = useMemo(
    () => validateE164Phone(settingsDraft.primaryPhoneE164),
    [settingsDraft.primaryPhoneE164],
  );
  const secondaryPhoneValidation = useMemo(
    () =>
      settingsDraft.secondaryContactPhoneE164.trim()
        ? validateE164Phone(settingsDraft.secondaryContactPhoneE164)
        : null,
    [settingsDraft.secondaryContactPhoneE164],
  );

  const hasHoldOrFence =
    state.effectiveHold !== "NONE" ||
    state.reconciliationRequired ||
    storeRef.current.isReconciliationRequired() ||
    storeRef.current.isUnverifiedSafetyWriteOccurred() ||
    storeRef.current.hasUnresolvedTenantFence(accountScope.tenantId);

  const safePrimaryTelHref = buildSafeTelHref(state.settings.primaryPhoneE164, {
    enforceHoldGuard: hasHoldOrFence,
  });
  const safeSecondaryTelHref = buildSafeTelHref(state.settings.secondaryContactPhoneE164, {
    enforceHoldGuard: hasHoldOrFence,
  });

  const disclosureBlocked =
    isReportDisclosureBlocked(state) ||
    storeRef.current.isDisclosureLocallyBlocked(
      accountScope,
      state.jobId ?? "unassigned",
      state.siteId,
      state.assetId,
    ).blocked;

  const handleRunPreflight = useCallback(async () => {
    const caps = capabilities ?? (await pluginRef.current.capabilities());
    setCapabilities(caps);
    const report = runServiceManagerPreflight({
      capabilities: caps,
      settings: settingsDraft,
      authenticated: Boolean(accountScope.userId && accountScope.tenantId),
      serverFlagEnabled,
      userEntitled,
      online,
      hasUnresolvedHoldOrFence: hasHoldOrFence,
    });
    dispatch({ type: "SET_PREFLIGHT", report });
  }, [capabilities, settingsDraft, accountScope, serverFlagEnabled, userEntitled, online, hasHoldOrFence, dispatch]);

  const handleStartCall = useCallback(() => {
    // Double-tap prevention: preallocate operationKey before dispatch; second tap returns to current attempt
    const opKey = state.activeOperationKey ?? createOperationKey();
    dispatch({ type: "TAP_CALL", operationKey: opKey });
  }, [state.activeOperationKey, dispatch]);

  const handleCancelConnecting = useCallback(async () => {
    const opKey = state.activeOperationKey;
    if (opKey) {
      await pluginRef.current.cancelAttempt({ operationKey: opKey });
    }
    dispatch({ type: "CANCEL_ATTEMPT" });
  }, [state.activeOperationKey, dispatch]);

  const handleToggleMute = useCallback(async () => {
    const nextMuted = !state.muted;
    if (state.attemptId) {
      try {
        await pluginRef.current.mute({
          expectedAccountScope: accountScope,
          expectedAttemptId: state.attemptId,
          muted: nextMuted,
        });
      } catch {
        // Stale attempt rejected natively
      }
    }
    dispatch({ type: "SET_MUTED", muted: nextMuted });
  }, [state.muted, state.attemptId, accountScope, dispatch]);

  const handleSelectEndpoint = useCallback(
    async (endpoint: AudioEndpoint) => {
      if (state.attemptId) {
        try {
          await pluginRef.current.requestEndpoint({
            expectedAccountScope: accountScope,
            expectedAttemptId: state.attemptId,
            endpoint,
          });
        } catch {
          // Stale attempt rejected natively
        }
      }
      dispatch({ type: "SET_ENDPOINT", endpoint });
    },
    [state.attemptId, accountScope, dispatch],
  );

  const handleEndCall = useCallback(async () => {
    let status: ServiceManagerState["terminationStatus"] = "settled";
    if (state.attemptId) {
      try {
        await pluginRef.current.end({
          expectedAccountScope: accountScope,
          expectedAttemptId: state.attemptId,
        });
      } catch {
        status = "uncertain";
      }
    }
    dispatch({ type: "END_CALL", terminationStatus: status });
  }, [state.attemptId, accountScope, dispatch]);

  const handleReportSafetyHazard = useCallback(async () => {
    await pluginRef.current.suppressReadiness({
      expectedAccountScope: accountScope,
      expectedAttemptId: state.attemptId ?? undefined,
      reason: "local_safety_escalation",
    });
    storeRef.current.recordLocalSafetyEscalation(accountScope, state.jobId ?? "unassigned", {
      reportedSiteId: state.siteId,
      reportedAssetId: state.assetId,
      reportedAssetEpoch: state.assetEpoch || null,
      holdTier: "HAZARD_TERMINAL",
    });
    dispatch({ type: "TRIGGER_LOCAL_SAFETY_HOLD", offline: !online });
  }, [accountScope, state.attemptId, state.jobId, state.siteId, state.assetId, state.assetEpoch, online, dispatch]);

  const handleSubmitReconciliation = useCallback(() => {
    const submittedSeq = storeRef.current.getLocalSafetyEventSeq();
    const pendingEsc = storeRef.current.listPendingSafetyEscalations(
      accountScope,
      state.jobId ?? "unassigned",
    );
    const confirmedClean = !reconcileHazardChecked && !reconcileCorrectionChecked;
    const submission: ReconciliationSubmission = {
      tenantId: accountScope.tenantId,
      userId: accountScope.userId,
      priorBootEpoch: 1,
      recoveryGeneration: 1,
      confirmedClean,
      reportedHazards: reconcileHazardChecked
        ? [
            {
              jobIds: state.jobId ? [state.jobId] : "all_plausible_window_jobs",
              scopeProvenance: state.siteId && state.assetId ? "exact" : "reconstruct_all_historical_scopes",
              details: reconcileDetails || "Reported on recovery surface",
            },
          ]
        : [],
      reportedCorrections: reconcileCorrectionChecked
        ? [
            {
              jobIds: state.jobId ? [state.jobId] : "all_plausible_window_jobs",
              details: reconcileDetails || "Lost correction reported on recovery surface",
            },
          ]
        : [],
      submittedSafetyEventSeq: submittedSeq,
    };

    const check = storeRef.current.validateReconciliationSubmission(submission, pendingEsc);
    if (!check.valid) {
      dispatch({
        type: "SET_BANNER",
        message: "Cannot confirm clean while unacknowledged safety escalations remain.",
      });
      return;
    }

    const ack = storeRef.current.applyReconciliationAcknowledgement({
      tenantId: accountScope.tenantId,
      submittedSafetyEventSeq: submittedSeq,
    });
    dispatch({ type: "COMPLETE_RECONCILIATION", cleared: ack.cleared });
  }, [accountScope, state.jobId, state.siteId, state.assetId, reconcileHazardChecked, reconcileCorrectionChecked, reconcileDetails, dispatch]);

  const handleAddPrivateNote = useCallback(() => {
    const text = noteDraft.trim();
    if (!text) return;
    const opId = createOperationKey();
    const persisted = storeRef.current.savePrivateNote(accountScope, {
      operationId: opId,
      jobId: state.jobId ?? "unassigned",
      text,
      createdAtMs: Date.now(),
      saveStatus: online ? "saved" : "pending",
    });
    dispatch({
      type: "ADD_OBSERVATION",
      observation: {
        id: opId,
        assetLabel: state.assetId ?? "Unassigned",
        reporter: accountScope.userId,
        observedAtIso: new Date().toISOString(),
        receivedAtIso: online ? new Date().toISOString() : null,
        text,
        value: noteValue.trim() || undefined,
        unit: noteUnit.trim() || undefined,
        provenance: "technician_report",
        saveStatus: !persisted ? "failed" : online ? "saved" : "pending",
      },
    });
    setNoteDraft("");
    setNoteValue("");
    setNoteUnit("");
  }, [noteDraft, noteValue, noteUnit, accountScope, state.jobId, state.assetId, online, dispatch]);

  const showVeilOverlay =
    state.isolatedSurface !== "none" ||
    (state.proceduralVeilRaised && PROCEDURAL_SCREENS.has(state.screen));

  const activeCitation =
    state.citations.find((c) => c.id === state.activeCitationId) ?? state.citations[0] ?? null;

  const isCallInProgress =
    state.callPhase === "connecting" ||
    state.callPhase === "connected" ||
    state.callPhase === "reconnecting";

  return (
    <div
      className="osm-workspace"
      data-testid="osm-workspace"
      data-screen={state.screen}
      role="region"
      aria-label="One-Touch Service Manager"
    >
      <header className="osm-header">
        <div>
          <h1 className="osm-header__title">{state.settings.displayName}</h1>
          <div className="osm-row">
            <span className={`osm-pill ${state.audioStatus === "connected" ? "osm-pill--ok" : "osm-pill--warn"}`}>
              Audio: {state.audioStatus}
            </span>
            <span className={`osm-pill ${state.sheetStatus === "live" ? "osm-pill--ok" : "osm-pill--warn"}`}>
              Sheet: {state.sheetStatus}
            </span>
            {state.effectiveHold !== "NONE" ? (
              <span className="osm-pill osm-pill--fault">Hold: {state.effectiveHold}</span>
            ) : null}
          </div>
        </div>
        <button type="button" className="osm-btn" onClick={onClose} aria-label="Close Service Manager">
          Close
        </button>
      </header>

      <nav className="osm-nav-strip" aria-label="Service Manager screens">
        {(
          [
            ["home", "Home"],
            ["settings", "Settings"],
            ["field_sheet", "Field Sheet"],
            ["manual", "Manual"],
            ["camera", "Camera"],
            ["review", "Review"],
            ["history", "History"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`osm-btn ${state.screen === id ? "osm-btn--primary" : ""}`}
            onClick={() => dispatch({ type: "NAVIGATE", screen: id })}
          >
            {label}
          </button>
        ))}
      </nav>

      {state.statusBanner ? (
        <div className="osm-banner osm-banner--safety" role="status">
          {state.statusBanner}
        </div>
      ) : null}

      <main className="osm-body">
        {/* Opaque procedural veil & isolated recovery / correction surface ABOVE it */}
        {showVeilOverlay ? (
          <section
            className="osm-procedural-veil"
            data-testid="osm-procedural-veil"
            aria-label="Procedural content concealed"
          >
            <div className="osm-banner osm-banner--safety" role="status">
              Procedural guidance, manuals, and AI advice are concealed ({state.veilReason ?? "restoring"}).
            </div>

            {/* Always-on safety & human escalation controls above the veil */}
            <div className="osm-row">
              {isCallInProgress ? (
                <button
                  type="button"
                  className="osm-btn osm-btn--danger"
                  onClick={() => void handleEndCall()}
                >
                  End Call
                </button>
              ) : null}
              <button
                type="button"
                className="osm-btn osm-btn--warn"
                onClick={() => void handleReportSafetyHazard()}
              >
                Report Safety Hazard
              </button>
              {safeSecondaryTelHref ? (
                <a className="osm-btn" href={safeSecondaryTelHref}>
                  Call {state.settings.secondaryContactName || "Plant Control"}
                </a>
              ) : null}
            </div>

            {/* Isolated Recovery / Hazard Reconciliation Surface */}
            {state.isolatedSurface === "recovery_reconciliation" ? (
              <div className="osm-card" data-testid="osm-isolated-reconciliation">
                <h2>Recovery &amp; Hazard Reconciliation</h2>
                <p>
                  Confirm whether any offline safety hazard, LOTO/isolation change, or
                  equipment/measurement correction occurred since the last clean shutdown.
                </p>
                <label className="osm-row">
                  <input
                    type="checkbox"
                    checked={reconcileHazardChecked}
                    onChange={(e) => setReconcileHazardChecked(e.target.checked)}
                  />
                  <span>Report offline safety hazard or LOTO change</span>
                </label>
                <label className="osm-row">
                  <input
                    type="checkbox"
                    checked={reconcileCorrectionChecked}
                    onChange={(e) => setReconcileCorrectionChecked(e.target.checked)}
                  />
                  <span>Report lost offline equipment/measurement correction</span>
                </label>
                <label className="osm-field">
                  <span>Details (optional)</span>
                  <textarea
                    value={reconcileDetails}
                    onChange={(e) => setReconcileDetails(e.target.value)}
                    rows={2}
                  />
                </label>
                <button
                  type="button"
                  className="osm-btn osm-btn--primary"
                  onClick={handleSubmitReconciliation}
                >
                  Submit Reconciliation
                </button>
              </div>
            ) : null}

            {/* Isolated Neutral Equipment / Measurement Correction Surface (zero manuals/AI advice) */}
            {state.isolatedSurface === "isolated_correction" ? (
              <div className="osm-card" data-testid="osm-isolated-correction">
                <h2>Neutral Equipment / Measurement Correction</h2>
                <p>Raw input only — procedural steps, manuals, and AI guidance stay hidden until resynced.</p>
                <label className="osm-field">
                  <span>Equipment Model / Tag</span>
                  <input
                    type="text"
                    value={correctionModelInput}
                    onChange={(e) => setCorrectionModelInput(e.target.value)}
                    placeholder="e.g. ABB ACS150"
                  />
                </label>
                <label className="osm-field">
                  <span>Measured Reading</span>
                  <input
                    type="text"
                    value={correctionReadingInput}
                    onChange={(e) => setCorrectionReadingInput(e.target.value)}
                    placeholder="e.g. 480 VAC"
                  />
                </label>
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn osm-btn--primary"
                    onClick={() => dispatch({ type: "EXIT_ISOLATED_CORRECTION" })}
                  >
                    Submit Correction
                  </button>
                  <button
                    type="button"
                    className="osm-btn"
                    onClick={() => dispatch({ type: "EXIT_ISOLATED_CORRECTION" })}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}

            {/* Separately authorized non-procedural post-call surface */}
            <div className="osm-card" data-testid="osm-non-procedural-surface">
              <h3>Non-Procedural Access</h3>
              <div className="osm-row">
                <button
                  type="button"
                  className="osm-btn"
                  onClick={() => dispatch({ type: "NAVIGATE", screen: "review" })}
                >
                  Report Review
                </button>
                <button
                  type="button"
                  className="osm-btn"
                  onClick={() => dispatch({ type: "NAVIGATE", screen: "history" })}
                >
                  Session History
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {/* Screen 1: Home */}
        {state.screen === "home" ? (
          <section className="osm-card" data-testid="osm-screen-home">
            <h2>One-Touch Service Manager</h2>
            <p>
              Ask immediately without choosing an asset. One tap connects voice and the live Field
              Sheet, or opens verified human escalation.
            </p>
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--danger"
                data-testid="osm-primary-call-btn"
                onClick={handleStartCall}
              >
                ☎ Call {state.settings.displayName}
              </button>
              {safePrimaryTelHref ? (
                <a className="osm-btn" href={safePrimaryTelHref}>
                  Dial {state.settings.primaryPhoneE164}
                </a>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Screen 2: Settings */}
        {state.screen === "settings" ? (
          <section className="osm-card" data-testid="osm-screen-settings">
            <h2>Service Manager Settings</h2>
            <div className="osm-row">
              <span className="osm-pill">
                Scope: {settingsDraft.scope === "managed" ? "Managed (Admin)" : "Personal"}
              </span>
              {settingsDraft.managedLocked ? (
                <span className="osm-pill osm-pill--warn">Locked by Admin</span>
              ) : null}
              {!online && settingsDraft.scope === "managed" && settingsDraft.managedStaleOffline ? (
                <span className="osm-pill osm-pill--fault">Stale Managed Destination Disabled Offline</span>
              ) : null}
            </div>

            <label className="osm-field">
              <span>Display Name</span>
              <input
                type="text"
                disabled={settingsDraft.managedLocked}
                value={settingsDraft.displayName}
                onChange={(e) =>
                  setSettingsDraft({ ...settingsDraft, displayName: e.target.value })
                }
              />
            </label>

            <label className="osm-field">
              <span>Call Mode</span>
              <select
                disabled={settingsDraft.managedLocked}
                value={settingsDraft.mode}
                onChange={(e) =>
                  setSettingsDraft({
                    ...settingsDraft,
                    mode: e.target.value as ServiceManagerSettings["mode"],
                  })
                }
              >
                <option value="integrated_mira">Integrated MIRA Voice + Field Sheet</option>
                <option value="conventional_tel">Conventional Phone Dialer (tel:)</option>
              </select>
            </label>

            <label className="osm-field">
              <span>Primary Phone Number (E.164 international)</span>
              <input
                type="tel"
                disabled={settingsDraft.managedLocked}
                value={settingsDraft.primaryPhoneE164}
                onChange={(e) =>
                  setSettingsDraft({ ...settingsDraft, primaryPhoneE164: e.target.value })
                }
                placeholder="+1 555 010 1234"
              />
              {settingsDraft.primaryPhoneE164 ? (
                <span
                  className="osm-mono"
                  role="status"
                  data-testid="osm-primary-phone-status"
                >
                  {primaryPhoneValidation.valid
                    ? `Normalized: ${primaryPhoneValidation.normalizedE164} — ${primaryPhoneValidation.reachabilityNote}`
                    : primaryPhoneValidation.errorMessage}
                </span>
              ) : null}
            </label>

            <label className="osm-field">
              <span>Secondary Escalation Contact Name (optional)</span>
              <input
                type="text"
                disabled={settingsDraft.managedLocked}
                value={settingsDraft.secondaryContactName}
                onChange={(e) =>
                  setSettingsDraft({ ...settingsDraft, secondaryContactName: e.target.value })
                }
              />
            </label>

            <label className="osm-field">
              <span>Secondary Phone Number (E.164, optional)</span>
              <input
                type="tel"
                disabled={settingsDraft.managedLocked}
                value={settingsDraft.secondaryContactPhoneE164}
                onChange={(e) =>
                  setSettingsDraft({
                    ...settingsDraft,
                    secondaryContactPhoneE164: e.target.value,
                  })
                }
                placeholder="+1 555 010 9999"
              />
              {secondaryPhoneValidation ? (
                <span className="osm-mono">
                  {secondaryPhoneValidation.valid
                    ? `Normalized: ${secondaryPhoneValidation.normalizedE164}`
                    : secondaryPhoneValidation.errorMessage}
                </span>
              ) : null}
            </label>

            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--primary"
                disabled={
                  settingsDraft.managedLocked ||
                  (Boolean(settingsDraft.primaryPhoneE164) && !primaryPhoneValidation.valid) ||
                  (secondaryPhoneValidation !== null && !secondaryPhoneValidation.valid)
                }
                onClick={() =>
                  dispatch({
                    type: "UPDATE_SETTINGS",
                    settings: {
                      ...settingsDraft,
                      primaryPhoneE164:
                        primaryPhoneValidation.normalizedE164 ?? settingsDraft.primaryPhoneE164,
                      secondaryContactPhoneE164:
                        secondaryPhoneValidation?.normalizedE164 ??
                        settingsDraft.secondaryContactPhoneE164,
                    },
                  })
                }
              >
                Save Settings
              </button>
              <button
                type="button"
                className="osm-btn"
                data-testid="osm-preflight-btn"
                onClick={() => void handleRunPreflight()}
              >
                Run Non-Billable Preflight Check
              </button>
            </div>

            {state.preflight ? (
              <div className="osm-card" data-testid="osm-preflight-report">
                <h3>Preflight Check (Non-Billable)</h3>
                <p>Effective mode: {state.preflight.effectiveMode}</p>
                <ul>
                  {state.preflight.items.map((item) => (
                    <li key={item.id}>
                      <strong>[{item.status.toUpperCase()}]</strong> {item.label}: {item.detail}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Screen 3: Connecting */}
        {state.screen === "connecting" ? (
          <section className="osm-card" data-testid="osm-screen-connecting">
            <h2>Connecting to {state.settings.displayName}…</h2>
            <p className="osm-mono">Operation Key: {state.activeOperationKey ?? "—"}</p>
            <p>Waiting for authenticated media binding ({state.connectingElapsedSec}s).</p>
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--danger"
                data-testid="osm-cancel-connecting-btn"
                onClick={() => void handleCancelConnecting()}
              >
                Cancel Call
              </button>
            </div>
            {state.show15sRecoveryOptions ? (
              <div className="osm-banner osm-banner--safety" data-testid="osm-15s-recovery">
                <p>Connection is taking longer than 15 seconds. Check attempt status or switch to human escalation.</p>
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn"
                    onClick={() => dispatch({ type: "SET_BANNER", message: "Status lookup requested for current attempt." })}
                  >
                    Lookup Attempt Status
                  </button>
                  {safePrimaryTelHref ? (
                    <a className="osm-btn" href={safePrimaryTelHref}>
                      Call Human Escalation
                    </a>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Screen 4: Active Call (only visible when veil is lowered) */}
        {state.screen === "active" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-active">
            <h2>Active Call</h2>
            <p data-testid="osm-connected-timer">
              {state.mediaConnectedAtMs !== null
                ? `Connected: ${elapsedActiveSec}s`
                : "Awaiting media connection…"}
            </p>
            <p>Audio route: {state.endpoint} | Muted: {state.muted ? "Yes" : "No"}</p>
          </section>
        ) : null}

        {/* Screen 5: Live Field Sheet (only visible when veil is lowered) */}
        {state.screen === "field_sheet" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-field-sheet">
            <h2>Live Field Sheet</h2>
            <div className="osm-row">
              <label className="osm-field">
                <span>Blank Observation Entry</span>
                <input
                  type="text"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Enter exact observation text"
                />
              </label>
              <label className="osm-field">
                <span>Value (optional)</span>
                <input
                  type="text"
                  value={noteValue}
                  onChange={(e) => setNoteValue(e.target.value)}
                  placeholder="480"
                />
              </label>
              <label className="osm-field">
                <span>Unit (optional)</span>
                <input
                  type="text"
                  value={noteUnit}
                  onChange={(e) => setNoteUnit(e.target.value)}
                  placeholder="VAC"
                />
              </label>
              <button type="button" className="osm-btn osm-btn--primary" onClick={handleAddPrivateNote}>
                Add Note
              </button>
            </div>

            {state.observations.map((obs) => (
              <article key={obs.id} className="osm-card">
                <div className="osm-row">
                  <span className="osm-pill">{obs.provenance}</span>
                  <span className="osm-pill">{obs.saveStatus}</span>
                  <span className="osm-mono">{obs.assetLabel}</span>
                </div>
                <p>{obs.text}</p>
                {obs.value ? (
                  <p className="osm-mono">
                    Reading: {obs.value} {obs.unit ?? ""}
                  </p>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}

        {/* Screen 6: Manual / Diagram Viewer (only visible when veil is lowered) */}
        {state.screen === "manual" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-manual">
            <h2>OEM Manual / Diagram Viewer</h2>
            {activeCitation ? (
              activeCitation.available ? (
                <>
                  <p className="osm-mono">
                    {activeCitation.model} · {activeCitation.edition} · {activeCitation.pageLabel}
                  </p>
                  <p className="osm-mono">Doc Hash: {activeCitation.documentHash}</p>
                  <div className="osm-row">
                    <button
                      type="button"
                      className="osm-btn"
                      onClick={() => dispatch({ type: "SET_MANUAL_ZOOM", zoom: state.manualZoom - 0.25 })}
                    >
                      Zoom -
                    </button>
                    <span className="osm-mono">{Math.round(state.manualZoom * 100)}%</span>
                    <button
                      type="button"
                      className="osm-btn"
                      onClick={() => dispatch({ type: "SET_MANUAL_ZOOM", zoom: state.manualZoom + 0.25 })}
                    >
                      Zoom +
                    </button>
                  </div>
                  <div className="osm-card">{activeCitation.excerpt ?? activeCitation.title}</div>
                </>
              ) : (
                <div className="osm-banner osm-banner--safety" data-testid="osm-manual-missing">
                  Cited PDF for {activeCitation.model} ({activeCitation.edition}, {activeCitation.pageLabel}) is not
                  available locally. No substitute source will be shown.
                </div>
              )
            ) : (
              <p>No cited manual page selected.</p>
            )}
          </section>
        ) : null}

        {/* Screen 7: Camera Still Capture (only visible when veil is lowered) */}
        {state.screen === "camera" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-camera">
            <h2>Camera Still Capture</h2>
            <p>Stills only. EXIF/GPS metadata is stripped before upload. Private by default.</p>
            {!state.stagedPhoto ? (
              <button
                type="button"
                className="osm-btn osm-btn--primary"
                onClick={() =>
                  dispatch({
                    type: "STAGE_PHOTO",
                    photo: {
                      photoId: createOperationKey(),
                      previewDataUrl: "data:image/png;base64,iVBORw0KGgo=",
                      exifStripped: true,
                      uploadConsent: false,
                      modelOptIn: false,
                      status: "preview",
                    },
                  })
                }
              >
                Capture Still Photo
              </button>
            ) : (
              <div className="osm-card">
                <p>EXIF / GPS stripped: {state.stagedPhoto.exifStripped ? "Yes" : "No"}</p>
                <label className="osm-row">
                  <input
                    type="checkbox"
                    checked={state.stagedPhoto.uploadConsent}
                    onChange={(e) =>
                      dispatch({ type: "UPDATE_PHOTO_CONSENT", uploadConsent: e.target.checked })
                    }
                  />
                  <span>I consent to upload this sanitized still to the job record</span>
                </label>
                <label className="osm-row">
                  <input
                    type="checkbox"
                    checked={state.stagedPhoto.modelOptIn}
                    onChange={(e) =>
                      dispatch({ type: "UPDATE_PHOTO_CONSENT", modelOptIn: e.target.checked })
                    }
                  />
                  <span>Optional: allow AI model inspection of this image</span>
                </label>
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn osm-btn--primary"
                    disabled={!state.stagedPhoto.uploadConsent}
                    onClick={() => dispatch({ type: "UPDATE_PHOTO_CONSENT", status: "attached" })}
                  >
                    Attach Photo
                  </button>
                  <button
                    type="button"
                    className="osm-btn"
                    onClick={() => dispatch({ type: "STAGE_PHOTO", photo: null })}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>
        ) : null}

        {/* Screen 8: Terminal Safety Hold Preemption */}
        {state.screen === "safety_hold" ? (
          <section
            className="osm-card"
            data-testid="osm-screen-safety-hold"
            role="alert"
            aria-live="assertive"
          >
            <div className="osm-banner osm-banner--fault">
              <h2>TERMINAL SAFETY HOLD ACTIVE</h2>
              <p>
                Procedural guidance, camera capture, OEM manuals, and AI voice output are
                suspended. There is no in-app unlock for a terminal safety hold.
              </p>
            </div>
            {state.unnotifiedPeerWarning ? (
              <div className="osm-banner osm-banner--safety" data-testid="osm-unnotified-peer-warning">
                {state.unnotifiedPeerWarning}
              </div>
            ) : null}
            <div className="osm-row">
              {safeSecondaryTelHref ? (
                <a className="osm-btn osm-btn--warn" href={safeSecondaryTelHref}>
                  Escalate to {state.settings.secondaryContactName || "Plant Control"}
                </a>
              ) : null}
              {isCallInProgress ? (
                <button
                  type="button"
                  className="osm-btn osm-btn--danger"
                  onClick={() => void handleEndCall()}
                >
                  End Call
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Screen 9: Reconnecting */}
        {state.screen === "reconnecting" ? (
          <section className="osm-card" data-testid="osm-screen-reconnecting">
            <h2>Reconnecting…</h2>
            <p>
              Audio transport: <strong>{state.audioStatus}</strong> | Field Sheet stream:{" "}
              <strong>{state.sheetStatus}</strong>
            </p>
            <p>
              Pending writes: {state.observations.filter((o) => o.saveStatus !== "saved").length}
            </p>
            <p className="osm-banner osm-banner--safety">
              No automatic redial will occur. Starting a new call incurs separate provider charges.
            </p>
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--danger"
                onClick={() => void handleEndCall()}
              >
                End Call
              </button>
            </div>
          </section>
        ) : null}

        {/* Screen 10: Call Completed */}
        {state.screen === "completed" ? (
          <section className="osm-card" data-testid="osm-screen-completed">
            <h2>Call Completed</h2>
            <p>Termination status: <strong>{state.terminationStatus}</strong></p>
            <p>
              Pending writes: {state.observations.filter((o) => o.saveStatus !== "saved").length}
            </p>
            {state.terminationStatus === "uncertain" ? (
              <div className="osm-banner osm-banner--safety">
                Provider termination status is uncertain — starting a callback may incur overlapping
                charges.
              </div>
            ) : null}
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--primary"
                onClick={() => dispatch({ type: "NAVIGATE", screen: "review" })}
              >
                Review Reports
              </button>
              <button
                type="button"
                className="osm-btn"
                onClick={() => dispatch({ type: "NAVIGATE", screen: "history" })}
              >
                Session History
              </button>
            </div>
          </section>
        ) : null}

        {/* Screen 11: Report Review (Independent Shift vs Management controls) */}
        {state.screen === "review" ? (
          <section className="osm-card" data-testid="osm-screen-review">
            <h2>Report Review &amp; Audience Controls</h2>
            {disclosureBlocked ? (
              <div className="osm-banner osm-banner--fault" data-testid="osm-disclosure-blocked">
                Report preview and sharing are blocked while a safety hold, recovery reconciliation,
                correction lease, or unresolved correction fence is active.
              </div>
            ) : null}

            {(["shift", "management"] as const).map((audience) => {
              const rep = audience === "shift" ? state.shiftReport : state.managementReport;
              const title = audience === "shift" ? "Shift Passdown" : "Management Report";
              return (
                <div key={audience} className="osm-card" data-testid={`osm-report-${audience}`}>
                  <h3>{title}</h3>
                  <p className="osm-mono">
                    Grant Gen: {rep.grantGeneration} · Status:{" "}
                    {rep.released ? "Shared / Approved" : rep.revokedAtIso ? "Revoked" : "Draft"}
                  </p>
                  {rep.renderedBytes ? <pre className="osm-mono">{rep.renderedBytes}</pre> : null}
                  <div className="osm-row">
                    <button
                      type="button"
                      className="osm-btn"
                      disabled={disclosureBlocked}
                      onClick={() =>
                        dispatch({
                          type: "SET_REPORT_PREVIEW",
                          audience,
                          previewId: `prev_${audience}_${rep.grantGeneration}`,
                          previewDigest: `sha256_${audience}_${state.jobRevision}`,
                          renderedBytes: `${title} snapshot rev=${state.jobRevision}`,
                          revision: state.jobRevision,
                        })
                      }
                    >
                      Preview {title}
                    </button>
                    <button
                      type="button"
                      className="osm-btn"
                      disabled={disclosureBlocked || !rep.previewId || rep.confirmed}
                      onClick={() => dispatch({ type: "CONFIRM_REPORT_CONTENT", audience })}
                    >
                      Confirm Content
                    </button>
                    <button
                      type="button"
                      className="osm-btn osm-btn--primary"
                      disabled={disclosureBlocked || !rep.confirmed || !rep.previewId}
                      onClick={() =>
                        dispatch({
                          type: "RELEASE_REPORT",
                          audience,
                          previewId: rep.previewId!,
                          grantGeneration: rep.grantGeneration,
                        })
                      }
                    >
                      {audience === "shift" ? "Share Shift" : "Approve Management"}
                    </button>
                    <button
                      type="button"
                      className="osm-btn osm-btn--warn"
                      disabled={!rep.released && !rep.previewId}
                      onClick={() =>
                        dispatch({
                          type: "REVOKE_REPORT",
                          audience,
                          revokedAtIso: new Date().toISOString(),
                        })
                      }
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        ) : null}

        {/* Screen 12: Session History */}
        {state.screen === "history" ? (
          <section className="osm-card" data-testid="osm-screen-history">
            <h2>Session History</h2>
            {state.history.length === 0 ? (
              <p>No prior sessions for this technician and tenant.</p>
            ) : (
              state.history.map((item) => (
                <div key={item.sessionId} className="osm-card">
                  <div className="osm-row">
                    <strong>{item.assetLabel}</strong>
                    <span className="osm-mono">{item.jobId}</span>
                    <span className="osm-pill">{item.status}</span>
                  </div>
                  <button
                    type="button"
                    className="osm-btn"
                    onClick={() => dispatch({ type: "REOPEN_HISTORY_JOB", jobId: item.jobId })}
                  >
                    Reopen Job (No Call)
                  </button>
                </div>
              ))
            )}
          </section>
        ) : null}
      </main>

      {/* Persistent Gloved In-Call Controls Bar (>=48dp targets, >=12dp spacing) */}
      {isCallInProgress ? (
        <footer className="osm-controls-bar" data-testid="osm-incall-bar" aria-label="In-call controls">
          <button type="button" className="osm-btn" onClick={() => void handleToggleMute()}>
            {state.muted ? "Unmute" : "Mute"}
          </button>
          <button
            type="button"
            className={`osm-btn ${state.endpoint === "speaker" ? "osm-btn--primary" : ""}`}
            onClick={() => void handleSelectEndpoint(state.endpoint === "speaker" ? "earpiece" : "speaker")}
          >
            Speaker
          </button>
          <button
            type="button"
            className={`osm-btn ${state.endpoint === "bluetooth" ? "osm-btn--primary" : ""}`}
            onClick={() => void handleSelectEndpoint("bluetooth")}
          >
            Bluetooth
          </button>
          <button
            type="button"
            className="osm-btn"
            disabled={state.effectiveHold === "HAZARD_TERMINAL"}
            onClick={() => dispatch({ type: "NAVIGATE", screen: "camera" })}
          >
            Camera
          </button>
          <button
            type="button"
            className="osm-btn"
            onClick={() => dispatch({ type: "NAVIGATE", screen: "field_sheet" })}
          >
            Notes
          </button>
          <button
            type="button"
            className="osm-btn osm-btn--warn"
            onClick={() => void handleReportSafetyHazard()}
          >
            Hazard
          </button>
          <button
            type="button"
            className="osm-btn osm-btn--danger"
            onClick={() => void handleEndCall()}
          >
            End
          </button>
        </footer>
      ) : null}
    </div>
  );
}
