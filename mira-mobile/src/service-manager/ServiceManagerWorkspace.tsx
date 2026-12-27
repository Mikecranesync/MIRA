import "./service-manager.css";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { App as CapacitorApp } from "@capacitor/app";
import { Camera, CameraResultType, CameraSource } from "@capacitor/camera";
import { resolveApiBase } from "../plugins/build-config";
import { fileToDataUrl, reencodeStripExifToJpeg } from "./camera-exif";
import {
  InAppCameraController,
  type CanvasEncoderLike,
  type MediaDevicesLike,
} from "./in-app-camera";
import {
  LiveKitTransport,
  createDefaultLiveKitRoom,
  type LiveKitRoomFactory,
  type VisionRequestEvent,
} from "./livekit-transport";
import { OemManualViewer } from "./OemManualViewer";
import { OfflineCitedOemPage } from "./OfflineCitedOemPage";
import ServiceManagerVoice, {
  ServiceManagerBridgeError,
  type AccountScope,
  type AudioEndpoint,
  type ServiceManagerCapabilities,
  type ServiceManagerVoicePlugin,
} from "../plugins/service-manager-voice";
import {
  HttpIntegratedServiceManagerClient,
  loadLocalFixtureBaseUrl,
  normalizeFieldSnapshotFrame,
  normalizeLoopbackFixtureBaseUrl,
  saveLocalFixtureBaseUrl,
  type FieldSocketHandle,
  type IntegratedServiceManagerClient,
} from "./integrated-client";
import {
  PersistentStorageBackend,
  ServiceManagerLocalStore,
  type ReconciliationSubmission,
  type StorageBackend,
} from "./local-storage";
import {
  buildSafeTelHref,
  validateE164Phone,
} from "./phone-validation";
import {
  DEFAULT_SERVICE_MANAGER_SETTINGS,
  loadScopedServiceManagerSettings,
  runServiceManagerPreflight,
  saveScopedServiceManagerSettings,
  type ServiceManagerSettings,
} from "./settings";
import {
  createInitialServiceManagerState,
  isBlockingSafetyHold,
  isReportDisclosureBlocked,
  serviceManagerReducer,
  type FieldSnapshotFrame,
  type ServiceManagerAction,
  type ServiceManagerScreen,
  type ServiceManagerState,
} from "./state-machine";
import {
  type ClipControlRpc,
  type ClipFreezeLandmarkRpc,
  type ClipPlayRpc,
  type ProcedureStepUpdateRpc,
} from "./clip-protocol";
import {
  OfflineClipCache,
  type TelemetryFreshnessStatus,
} from "./clip-cache";
import {
  EquipmentClipStage,
  type DiscrepancyReport,
  type PassdownSubmissionPayload,
} from "./EquipmentClipStage";

export interface ServiceManagerWorkspaceProps {
  readonly accountScope: AccountScope;
  readonly voicePlugin?: ServiceManagerVoicePlugin;
  readonly localStore?: ServiceManagerLocalStore;
  readonly storageBackend?: StorageBackend;
  readonly integratedClient?: IntegratedServiceManagerClient | null;
  readonly liveKitRoomFactory?: LiveKitRoomFactory;
  readonly mediaDevices?: MediaDevicesLike | null;
  readonly inAppCameraEncoder?: CanvasEncoderLike;
  readonly allowLocalFixture?: boolean;
  readonly initialState?: ServiceManagerState;
  readonly online?: boolean;
  readonly serverFlagEnabled?: boolean;
  readonly userEntitled?: boolean;
  readonly clipCache?: OfflineClipCache;
  readonly initialClip?: ClipPlayRpc | null;
  readonly initialProcedureStep?: ProcedureStepUpdateRpc | null;
  readonly agentSpeaking?: boolean;
  readonly onRequestPauseAgent?: () => void;
  readonly onClipDiscrepancy?: (report: DiscrepancyReport) => void;
  readonly onClipPassdownSubmit?: (payload: PassdownSubmissionPayload) => void;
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

function matchesBridgeErrorCode(err: unknown, expectedCode: string): boolean {
  if (err instanceof ServiceManagerBridgeError) {
    return err.code === expectedCode;
  }
  const code = String((err as { code?: unknown })?.code ?? "");
  const message = String((err as { message?: unknown })?.message ?? "");
  return code === expectedCode || code.includes(expectedCode) || message.includes(expectedCode);
}

function describeBridgeError(err: unknown): string {
  if (err instanceof ServiceManagerBridgeError) return err.code;
  const code = String((err as { code?: unknown })?.code ?? "").trim();
  const message = String((err as { message?: unknown })?.message ?? "").trim();
  if (code && message && code !== message) return `${code}: ${message}`;
  return code || message || "CONNECT_FAILED";
}

export function ServiceManagerWorkspace({
  accountScope,
  voicePlugin: providedPlugin,
  localStore: providedStore,
  storageBackend: providedBackend,
  integratedClient: providedClient,
  liveKitRoomFactory,
  mediaDevices: providedMediaDevices,
  inAppCameraEncoder,
  allowLocalFixture,
  initialState,
  online = true,
  serverFlagEnabled = true,
  userEntitled = true,
  clipCache: providedClipCache,
  initialClip = null,
  initialProcedureStep = null,
  agentSpeaking = false,
  onRequestPauseAgent,
  onClipDiscrepancy,
  onClipPassdownSubmit,
  onClose,
  onStateChange,
}: ServiceManagerWorkspaceProps) {
  const pluginRef = useRef<ServiceManagerVoicePlugin>(
    providedPlugin ?? ServiceManagerVoice,
  );
  const backendRef = useRef<StorageBackend>(
    providedBackend ?? new PersistentStorageBackend(),
  );
  const storeRef = useRef<ServiceManagerLocalStore>(
    providedStore ?? new ServiceManagerLocalStore(backendRef.current),
  );

  const [capabilities, setCapabilities] = useState<ServiceManagerCapabilities | null>(null);
  const localFixtureEnabled = Boolean(
    allowLocalFixture ?? capabilities?.localFixtureAllowed ?? false,
  );
  const [fixtureBaseUrl, setFixtureBaseUrl] = useState<string | null>(() =>
    allowLocalFixture ? loadLocalFixtureBaseUrl(backendRef.current) : null,
  );
  const [fixtureUrlDraft, setFixtureUrlDraft] = useState<string>(() =>
    allowLocalFixture ? (loadLocalFixtureBaseUrl(backendRef.current) ?? "") : "",
  );
  const [fixtureUrlMessage, setFixtureUrlMessage] = useState<string | null>(null);
  const [hubBaseUrl, setHubBaseUrl] = useState<string | null>(null);

  // Resolve configured Hub origin (e.g. https://app-staging.factorylm.com in staging)
  // so unplugged cloud staging works with zero USB tunnel when no loopback fixture URL is set.
  useEffect(() => {
    if (providedClient !== undefined) return;
    let active = true;
    void resolveApiBase()
      .then((base) => {
        if (active) setHubBaseUrl(base);
      })
      .catch(() => {
        if (active) setHubBaseUrl(null);
      });
    return () => {
      active = false;
    };
  }, [providedClient]);

  // Load persisted loopback fixture URL ONLY when explicitly enabled in stagingDebug builds
  useEffect(() => {
    if (!localFixtureEnabled) {
      setFixtureBaseUrl(null);
      setFixtureUrlDraft("");
      return;
    }
    const saved = loadLocalFixtureBaseUrl(backendRef.current);
    setFixtureBaseUrl(saved);
    setFixtureUrlDraft(saved ?? "");
  }, [localFixtureEnabled]);

  const activeClient = useMemo<IntegratedServiceManagerClient | null>(() => {
    if (providedClient !== undefined) return providedClient;
    if (localFixtureEnabled && fixtureBaseUrl) {
      return new HttpIntegratedServiceManagerClient({
        baseUrl: fixtureBaseUrl,
        accountScope,
        storageBackend: backendRef.current,
      });
    }
    if (hubBaseUrl) {
      return new HttpIntegratedServiceManagerClient({
        baseUrl: hubBaseUrl,
        accountScope,
        storageBackend: backendRef.current,
      });
    }
    return null;
  }, [providedClient, localFixtureEnabled, fixtureBaseUrl, hubBaseUrl, accountScope]);

  const [state, rawDispatch] = useReducer(
    serviceManagerReducer,
    undefined,
    () => {
      if (initialState) return initialState;
      const savedSettings = loadScopedServiceManagerSettings(backendRef.current, accountScope);
      return createInitialServiceManagerState(savedSettings);
    },
  );

  const stateRef = useRef(state);
  stateRef.current = state;

  const activeClientRef = useRef(activeClient);
  activeClientRef.current = activeClient;

  const terminationTrackerRef = useRef<{
    attemptId: string | null;
    sessionId: string | null;
    nativeEnded: boolean;
    serverSettlement: "pending" | "settled" | "uncertain";
    requiresServerSettlement: boolean;
  }>({
    attemptId: null,
    sessionId: null,
    nativeEnded: false,
    serverSettlement: "pending",
    requiresServerSettlement: false,
  });

  const dispatch = useCallback((action: ServiceManagerAction) => {
    rawDispatch(action);
  }, []);

  useEffect(() => {
    onStateChange?.(state);
  }, [state, onStateChange]);

  const [noteDraft, setNoteDraft] = useState("");
  const [noteValue, setNoteValue] = useState("");
  const [noteUnit, setNoteUnit] = useState("");
  const [settingsDraft, setSettingsDraft] = useState<ServiceManagerSettings>(state.settings);
  const [reconcileDetails, setReconcileDetails] = useState("");
  const [reconcileHazardChecked, setReconcileHazardChecked] = useState(false);
  const [reconcileCorrectionChecked, setReconcileCorrectionChecked] = useState(false);
  const [correctionModelInput, setCorrectionModelInput] = useState("");
  const [correctionReadingInput, setCorrectionReadingInput] = useState("");
  const [correctionBusy, setCorrectionBusy] = useState(false);
  const [reopeningJobId, setReopeningJobId] = useState<string | null>(null);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [elapsedActiveSec, setElapsedActiveSec] = useState(0);
  const [liveKitActive, setLiveKitActive] = useState(false);
  const [liveVisionEnabled, setLiveVisionEnabled] = useState(false);
  const [liveVisionBusy, setLiveVisionBusy] = useState(false);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [saveInspectToLedger, setSaveInspectToLedger] = useState(false);
  const [visionRequest, setVisionRequest] = useState<VisionRequestEvent | null>(null);
  const fileFallbackInputRef = useRef<HTMLInputElement | null>(null);
  const inAppVideoRef = useRef<HTMLVideoElement | null>(null);
  const liveKitRef = useRef<LiveKitTransport | null>(null);
  const inAppCameraRef = useRef<InAppCameraController | null>(null);

  const wsRef = useRef<FieldSocketHandle | null>(null);
  const renewalSeqRef = useRef(0);
  const readinessGenRef = useRef(1);
  const staleGenRetryCountRef = useRef(0);
  const startInFlightRef = useRef(false);
  const offlineSyntheticGrantActiveRef = useRef(false);
  const latestCleanSnapshotRef = useRef<FieldSnapshotFrame | null>(null);
  const ackHeartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const gateTtlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerImmediateAckRef = useRef<(() => void) | null>(null);
  const handleEndCallRef = useRef<() => Promise<void>>(async () => {});
  const handleSelectEndpointRef = useRef<(endpoint: AudioEndpoint) => Promise<void>>(async () => {});
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);

  // Issue #6673: Synchronized equipment clip stage & offline pack cache state (additive)
  const clipCacheRef = useRef<OfflineClipCache>(
    providedClipCache ?? new OfflineClipCache(),
  );
  const clipRequestSeqRef = useRef(0);
  const clipSeekSeqRef = useRef(0);
  const playResolutionChainRef = useRef<Promise<void>>(Promise.resolve());
  const queuedClipsRef = useRef<Array<{ readonly clip: ClipPlayRpc; readonly resolvedUrl: string }>>([]);
  const [queuedClips, setQueuedClips] = useState<
    readonly { readonly clip: ClipPlayRpc; readonly resolvedUrl: string }[]
  >([]);
  const [activeClip, setActiveClip] = useState<ClipPlayRpc | null>(initialClip);
  const activeClipRef = useRef<ClipPlayRpc | null>(initialClip);
  activeClipRef.current = activeClip;
  const [resolvedClipUrl, setResolvedClipUrl] = useState<string | null>(
    initialClip?.url ?? null,
  );
  const [clipRevokedReason, setClipRevokedReason] = useState<string | null>(null);
  const [landmarkFreeze, setLandmarkFreeze] = useState<ClipFreezeLandmarkRpc | null>(null);
  const [activeProcedureStep, setActiveProcedureStep] =
    useState<ProcedureStepUpdateRpc | null>(initialProcedureStep);
  const [clipSeekCommand, setClipSeekCommand] = useState<{
    readonly seq: number;
    readonly deltaMs: number;
    readonly mediaId: string;
    readonly version: string;
    readonly sha256: string;
  } | null>(null);
  const [clipPauseCommandSeq, setClipPauseCommandSeq] = useState(0);

  const advanceQueuedClip = useCallback(() => {
    const next = queuedClipsRef.current.shift();
    setQueuedClips([...queuedClipsRef.current]);
    if (!next) return;
    activeClipRef.current = next.clip;
    setClipRevokedReason(null);
    setLandmarkFreeze(null);
    setResolvedClipUrl(next.resolvedUrl);
    setActiveClip(next.clip);
  }, []);

  const handleClipControlRpc = useCallback(
    (rpc: ClipControlRpc) => {
      switch (rpc.type) {
        case "clip.play": {
          const expectedAssetId = stateRef.current.assetId;
          if (
            expectedAssetId &&
            expectedAssetId !== "unassigned" &&
            rpc.assetId !== expectedAssetId
          ) {
            dispatch({
              type: "SET_BANNER",
              message: `Rejected clip ${rpc.mediaId}: asset mismatch (${rpc.assetId} !== ${expectedAssetId}).`,
            });
            return;
          }

          const authoritativeTenantId = accountScope.tenantId.trim();
          const authoritativeSiteId = (stateRef.current.siteId ?? "").trim();
          const allowSharedOem = Boolean(
            rpc.sharedOem && rpc.sourceType === "OEM_MANUAL_SCHEMATIC",
          );
          if (!allowSharedOem) {
            if (rpc.tenantId && rpc.tenantId !== authoritativeTenantId) {
              dispatch({
                type: "SET_BANNER",
                message: `Rejected clip ${rpc.mediaId}: tenant scope mismatch.`,
              });
              return;
            }
            if (rpc.siteId && authoritativeSiteId && rpc.siteId !== authoritativeSiteId) {
              dispatch({
                type: "SET_BANNER",
                message: `Rejected clip ${rpc.mediaId}: site scope mismatch.`,
              });
              return;
            }
          }

          const isEnqueue = rpc.queueMode === "enqueue";
          const reqGen = isEnqueue
            ? clipRequestSeqRef.current
            : ++clipRequestSeqRef.current;

          if (!isEnqueue) {
            queuedClipsRef.current = [];
            setQueuedClips([]);
          }

          const resolveStep = async () => {
            if (reqGen !== clipRequestSeqRef.current) return;
            const cache = clipCacheRef.current;
            const revocation = await cache.getRevocationRecord(rpc.mediaId, rpc.version);
            if (reqGen !== clipRequestSeqRef.current) return;
            if (revocation) {
              if (!isEnqueue) {
                activeClipRef.current = null;
                queuedClipsRef.current = [];
                setQueuedClips([]);
                setActiveClip(null);
                setResolvedClipUrl(null);
                setLandmarkFreeze(null);
                setClipRevokedReason(revocation.reason);
              }
              dispatch({
                type: "SET_BANNER",
                message: `Clip ${rpc.mediaId} blocked (${revocation.status}): ${revocation.reason}`,
              });
              return;
            }

            const cached = await cache.getPlayableClip(
              rpc.mediaId,
              rpc.assetId,
              rpc.componentId,
              Date.now(),
              {
                expectedVersion: rpc.version,
                expectedSha256: rpc.sha256,
                expectedTenantId: authoritativeTenantId,
                expectedSiteId: authoritativeSiteId,
                allowSharedOem,
              },
            );
            if (reqGen !== clipRequestSeqRef.current) return;

            let chosenUrl: string | null = null;
            if (cached) {
              chosenUrl = cached.localUri;
            } else if (!online) {
              if (!isEnqueue) {
                activeClipRef.current = null;
                queuedClipsRef.current = [];
                setQueuedClips([]);
                setActiveClip(null);
                setResolvedClipUrl(null);
                setClipRevokedReason(
                  `Offline clip ${rpc.mediaId} is unavailable, expired, or does not match ${rpc.assetId}/${rpc.componentId}.`,
                );
              }
              dispatch({
                type: "SET_BANNER",
                message: `Offline clip ${rpc.mediaId} is not available in local verified cache.`,
              });
              return;
            } else {
              chosenUrl = rpc.url;
            }

            if (isEnqueue && activeClipRef.current !== null) {
              queuedClipsRef.current = [
                ...queuedClipsRef.current,
                { clip: rpc, resolvedUrl: chosenUrl },
              ];
              setQueuedClips([...queuedClipsRef.current]);
              return;
            }

            activeClipRef.current = rpc;
            setClipRevokedReason(null);
            setLandmarkFreeze(null);
            setResolvedClipUrl(chosenUrl);
            setActiveClip(rpc);
          };

          if (isEnqueue) {
            playResolutionChainRef.current = playResolutionChainRef.current
              .catch(() => {})
              .then(resolveStep);
          } else {
            playResolutionChainRef.current = resolveStep();
          }
          break;
        }

        case "clip.seek_relative": {
          const current = activeClipRef.current;
          if (
            !current ||
            current.mediaId !== rpc.mediaId ||
            current.version !== rpc.version ||
            current.sha256.toLowerCase() !== rpc.sha256.toLowerCase()
          ) {
            break;
          }
          const seq = ++clipSeekSeqRef.current;
          setClipSeekCommand({
            seq,
            deltaMs: rpc.deltaMs,
            mediaId: rpc.mediaId,
            version: rpc.version,
            sha256: rpc.sha256,
          });
          break;
        }

        case "clip.pause": {
          // Stop/pause cancels any pending queued shots and pauses the active video
          clipRequestSeqRef.current += 1;
          queuedClipsRef.current = [];
          setQueuedClips([]);
          setClipPauseCommandSeq((n) => n + 1);
          break;
        }

        case "clip.freeze_landmark": {
          const current = activeClipRef.current;
          if (
            !current ||
            current.mediaId !== rpc.mediaId ||
            current.version !== rpc.version ||
            current.sha256.toLowerCase() !== rpc.sha256.toLowerCase()
          ) {
            break;
          }
          queuedClipsRef.current = [];
          setQueuedClips([]);
          setLandmarkFreeze(rpc);
          break;
        }

        case "clip.revoke": {
          clipRequestSeqRef.current += 1;
          queuedClipsRef.current = queuedClipsRef.current.filter(
            (item) => item.clip.mediaId !== rpc.mediaId,
          );
          setQueuedClips([...queuedClipsRef.current]);
          void clipCacheRef.current.revokeClip(rpc.mediaId, rpc.version, rpc.reason);
          if (activeClipRef.current && activeClipRef.current.mediaId === rpc.mediaId) {
            activeClipRef.current = null;
            queuedClipsRef.current = [];
            setQueuedClips([]);
            setActiveClip(null);
            setResolvedClipUrl(null);
            setLandmarkFreeze(null);
          }
          setClipRevokedReason(rpc.reason);
          dispatch({
            type: "SET_BANNER",
            message: `Clip ${rpc.mediaId} (${rpc.version}) revoked: ${rpc.reason}`,
          });
          break;
        }

        case "procedure.step_update": {
          setActiveProcedureStep(rpc);
          break;
        }
      }
    },
    [accountScope.tenantId, dispatch, online],
  );

  const fallbackCapturePhotoDataUrl = useCallback(async (): Promise<string | null> => {
    const shot = await Camera.getPhoto({
      source: CameraSource.Camera,
      resultType: CameraResultType.DataUrl,
      quality: 90,
      correctOrientation: true,
      saveToGallery: false,
    });
    let rawDataUrl = shot.dataUrl ?? "";
    if (!rawDataUrl && shot.webPath) {
      const blob = await (await fetch(shot.webPath)).blob();
      rawDataUrl = await fileToDataUrl(blob);
    }
    return rawDataUrl || null;
  }, []);

  const getInAppCameraController = useCallback((): InAppCameraController => {
    if (!inAppCameraRef.current) {
      inAppCameraRef.current = new InAppCameraController({
        ...(providedMediaDevices !== undefined ? { mediaDevices: providedMediaDevices } : {}),
        canvasEncoder: inAppCameraEncoder,
        fallbackCapture: fallbackCapturePhotoDataUrl,
      });
    }
    return inAppCameraRef.current;
  }, [providedMediaDevices, inAppCameraEncoder, fallbackCapturePhotoDataUrl]);

  const clearGateTtlTimer = useCallback(() => {
    if (gateTtlTimerRef.current !== null) {
      clearTimeout(gateTtlTimerRef.current);
      gateTtlTimerRef.current = null;
    }
  }, []);

  const closeLiveKitPlaybackGate = useCallback(() => {
    clearGateTtlTimer();
    liveKitRef.current?.setPlaybackGate("closed");
  }, [clearGateTtlTimer]);

  const stopInAppCamera = useCallback(() => {
    inAppCameraRef.current?.stop();
    if (inAppVideoRef.current) {
      try {
        inAppVideoRef.current.srcObject = null;
      } catch {
        // Ignore jsdom media element assignment restrictions
      }
    }
    setLiveVisionEnabled(false);
  }, []);

  const releaseAllCameraResources = useCallback(() => {
    void liveKitRef.current?.setLiveVisionEnabled(false).catch(() => {});
    stopInAppCamera();
  }, [stopInAppCamera]);

  const disconnectLiveKit = useCallback(async (): Promise<{ ok: boolean; error?: unknown }> => {
    closeLiveKitPlaybackGate();
    releaseAllCameraResources();
    setVisionRequest(null);
    const current = liveKitRef.current;
    if (!current) {
      setLiveKitActive(false);
      return { ok: true };
    }
    try {
      await current.disconnect();
      liveKitRef.current = null;
      setLiveKitActive(false);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err };
    }
  }, [closeLiveKitPlaybackGate, releaseAllCameraResources]);

  const clearAckHeartbeat = useCallback(() => {
    latestCleanSnapshotRef.current = null;
    if (ackHeartbeatTimerRef.current !== null) {
      clearInterval(ackHeartbeatTimerRef.current);
      ackHeartbeatTimerRef.current = null;
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const closeFieldSocket = useCallback(() => {
    triggerImmediateAckRef.current = null;
    clearAckHeartbeat();
    clearReconnectTimer();
    closeLiveKitPlaybackGate();
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
  }, [clearAckHeartbeat, clearReconnectTimer, closeLiveKitPlaybackGate]);

  // Cleanup WebSocket, LiveKit room, gate watchdog, and in-app camera on unmount
  useEffect(() => {
    return () => {
      closeFieldSocket();
      void disconnectLiveKit();
    };
  }, [closeFieldSocket, disconnectLiveKit]);

  // Release all rear-camera resources whenever navigating off Screen 7 (Camera) or veil raises
  useEffect(() => {
    if (state.screen !== "camera" || state.proceduralVeilRaised || state.isolatedSurface !== "none") {
      releaseAllCameraResources();
    }
  }, [state.screen, state.proceduralVeilRaised, state.isolatedSurface, releaseAllCameraResources]);

  // Android 14-16 WebView safeguard: immediately release rear-camera hardware & unpublish
  // LiveKit video on app backgrounding while keeping microphone alive via ServiceManagerCallService FGS.
  useEffect(() => {
    let active = true;
    let appListener: { remove: () => Promise<void> } | null = null;

    const handleState = (isActive: boolean) => {
      if (!active) return;
      if (!isActive) {
        releaseAllCameraResources();
      }
      void liveKitRef.current?.handleAppStateChange(isActive).then(() => {
        if (active && liveKitRef.current) {
          setLiveVisionEnabled(liveKitRef.current.isLiveVisionEnabled);
        }
      });
    };

    try {
      void Promise.resolve(
        CapacitorApp.addListener("appStateChange", ({ isActive }) => {
          handleState(isActive);
        }),
      )
        .then((handle) => {
          if (active) {
            appListener = handle;
          } else {
            void handle.remove();
          }
        })
        .catch(() => {});
    } catch {
      // Capacitor App plugin unavailable in test/web environments
    }

    const onVisibilityChange = () => {
      if (typeof document !== "undefined") {
        handleState(document.visibilityState !== "hidden");
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      active = false;
      if (appListener) {
        void appListener.remove();
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [releaseAllCameraResources]);

  // Query capabilities + subscribe to real native voiceEvent stream
  useEffect(() => {
    let active = true;
    void pluginRef.current
      .capabilities()
      .then((caps) => {
        if (active) setCapabilities(caps);
      })
      .catch(() => {
        // Fail closed if plugin capabilities reject
      });

    if (pluginRef.current.checkMicrophonePermission) {
      void pluginRef.current
        .checkMicrophonePermission()
        .then((res) => {
          if (active) dispatch({ type: "SET_MIC_PERMISSION", state: res.state });
        })
        .catch(() => {});
    }

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    void pluginRef.current
      .addListener("voiceEvent", (evt) => {
        if (!active) return;
        readinessGenRef.current = evt.readinessGeneration;
        switch (evt.type) {
          case "call_ringing":
            dispatch({ type: "CALL_RINGING" });
            break;
          case "call_connected":
            dispatch({ type: "MEDIA_CONNECTED", connectedAtMs: Date.now() });
            break;
          case "call_reconnecting":
            closeLiveKitPlaybackGate();
            dispatch({ type: "AUDIO_STATUS", status: "reconnecting" });
            break;
          case "call_ended": {
            const cur = stateRef.current;
            if (evt.attemptId && cur.attemptId && evt.attemptId !== cur.attemptId) {
              break;
            }
            closeLiveKitPlaybackGate();
            releaseAllCameraResources();
            const tracker = terminationTrackerRef.current;
            tracker.nativeEnded = true;
            const localAudioDisconnected = liveKitRef.current === null;
            const requiresServer =
              tracker.requiresServerSettlement ||
              Boolean(activeClientRef.current && cur.sessionId);
            const serverSettled = tracker.serverSettlement === "settled";
            const serverUncertain =
              tracker.serverSettlement === "uncertain" || cur.terminationStatus === "uncertain";
            dispatch({
              type: "NATIVE_CALL_ENDED",
              requiresServerSettlement: requiresServer,
              serverSettled,
              serverUncertain,
              localAudioDisconnected,
            });
            break;
          }
          case "headset_lost_media_suspended":
            closeLiveKitPlaybackGate();
            dispatch({ type: "HEADSET_LOST" });
            break;
          case "readiness_suppressed":
            closeLiveKitPlaybackGate();
            dispatch({ type: "SHEET_STATUS", status: "stale" });
            staleGenRetryCountRef.current = 0;
            triggerImmediateAckRef.current?.();
            break;
          case "endpoint_changed": {
            const ep = evt.detail?.endpoint;
            if (ep === "earpiece" || ep === "speaker" || ep === "bluetooth") {
              dispatch({ type: "SET_ENDPOINT", endpoint: ep });
            }
            break;
          }
          case "veil_state_changed":
            if (evt.detail?.veilRaised === false) {
              dispatch({ type: "FRAME_CONFIRMED_LIFT_VEIL" });
            }
            break;
          default:
            break;
        }
      })
      .then((handle) => {
        if (active) {
          listenerHandle = handle;
        } else {
          void handle.remove();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (listenerHandle) {
        void listenerHandle.remove();
      }
    };
  }, [dispatch, closeLiveKitPlaybackGate, releaseAllCameraResources]);

  // Connecting elapsed timer: ticks every second while connecting so 15s recovery triggers automatically
  useEffect(() => {
    if (state.callPhase !== "connecting") return;
    const startedAt = Date.now() - state.connectingElapsedSec * 1000;
    const id = setInterval(() => {
      const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      dispatch({ type: "CONNECTING_TICK", elapsedSec: elapsed });
    }, 1000);
    return () => clearInterval(id);
  }, [state.callPhase, dispatch]);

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

  // Load real session history when entering History screen with an active backend client
  useEffect(() => {
    if (state.screen !== "history" || !activeClient || !online) return;
    let live = true;
    void activeClient
      .listJobs()
      .then((jobs) => {
        if (live) dispatch({ type: "SET_HISTORY", history: jobs });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [state.screen, activeClient, online, dispatch]);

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

  const staleManagedBlocked =
    !online && state.settings.scope === "managed" && state.settings.managedStaleOffline;

  const safePrimaryTelHref = staleManagedBlocked
    ? null
    : buildSafeTelHref(state.settings.primaryPhoneE164, {
        enforceHoldGuard: hasHoldOrFence,
      });
  const safeSecondaryTelHref = staleManagedBlocked
    ? null
    : buildSafeTelHref(state.settings.secondaryContactPhoneE164, {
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

  const openLiveFieldSocket = useCallback(
    (
      client: IntegratedServiceManagerClient,
      wsTicket: string,
      sessionInfo: {
        readonly sessionId: string;
        readonly attemptId: string;
        readonly jobId: string;
        readonly siteId: string;
        readonly assetId: string;
      },
    ) => {
      closeFieldSocket();
      const sendCleanSheetAck = (targetHandle: FieldSocketHandle, frame: FieldSnapshotFrame) => {
        renewalSeqRef.current += 1;
        const renewalSeq = renewalSeqRef.current;
        targetHandle.sendSheetAck({
          session_id: sessionInfo.sessionId,
          attempt_id: sessionInfo.attemptId,
          job_id: frame.job || sessionInfo.jobId,
          tenant_id: frame.tenant || accountScope.tenantId,
          site_id: frame.site || sessionInfo.siteId,
          asset_id: frame.asset_id || sessionInfo.assetId,
          readiness_generation: readinessGenRef.current,
          renewal_seq: renewalSeq,
          job_revision: frame.job_revision,
          safety_version: frame.safety_version,
          site_hold_version: frame.site_hold_version,
          asset_hold_version: frame.asset_hold_version,
          external_latch_version: frame.external_latch_version,
          effective_hold: frame.effective_hold,
          correction_fence_version: frame.correction_fence_version,
          unresolved_correction_fence: false,
          lease_epoch: frame.lease_epoch,
          lease_state: frame.lease_state,
          asset_epoch: frame.asset_epoch,
          fact_epoch: frame.fact_epoch,
          applied_at_ms: Date.now(),
          ack_ttl_ms: 5000,
        });
      };

      const isActiveSocketForSession = (
        frameJobId?: string | null,
        frameSessionId?: string | null,
      ): boolean => {
        if (wsRef.current !== handle) return false;
        const cur = stateRef.current;
        if (cur.sessionId !== sessionInfo.sessionId) return false;
        if (cur.jobId !== sessionInfo.jobId) return false;
        if (frameJobId && frameJobId !== sessionInfo.jobId) return false;
        if (frameSessionId && frameSessionId !== sessionInfo.sessionId) return false;
        return true;
      };

      const handle = client.openFieldSocket(wsTicket, {
        onOpen: () => {
          if (wsRef.current !== handle) return;
          reconnectAttemptRef.current = 0;
        },
        onSnapshot: (frame) => {
          if (!isActiveSocketForSession(frame.job, frame.session)) return;
          if (frame.playback_stopped === true) {
            clearGateTtlTimer();
            liveKitRef.current?.stopPlayback();
          }
          dispatch({ type: "APPLY_FIELD_FRAME", frame });
          if (
            frame.effective_hold === "NONE" &&
            frame.lease_state === "none" &&
            frame.unresolved_correction_fence === false &&
            (frame.open_correction_candidate_ids?.length ?? 0) === 0
          ) {
            latestCleanSnapshotRef.current = frame;
            sendCleanSheetAck(handle, frame);
            if (ackHeartbeatTimerRef.current === null) {
              ackHeartbeatTimerRef.current = setInterval(() => {
                const cleanFrame = latestCleanSnapshotRef.current;
                const cur = stateRef.current;
                if (
                  wsRef.current !== handle ||
                  !cleanFrame ||
                  cur.sessionId !== sessionInfo.sessionId ||
                  cur.jobId !== sessionInfo.jobId ||
                  cur.effectiveHold !== "NONE" ||
                  cur.leaseState !== "none" ||
                  cur.unresolvedCorrectionFence ||
                  cur.openCorrectionCandidateIds.length > 0 ||
                  cur.reconciliationRequired
                ) {
                  clearAckHeartbeat();
                  return;
                }
                sendCleanSheetAck(handle, cleanFrame);
              }, 2000);
            }
          } else {
            clearAckHeartbeat();
            closeLiveKitPlaybackGate();
            releaseAllCameraResources();
            void pluginRef.current
              .suppressReadiness({
                expectedAccountScope: accountScope,
                expectedAttemptId: sessionInfo.attemptId,
                reason:
                  frame.effective_hold !== "NONE"
                    ? "safety_hold_active"
                    : "snapshot_suppression",
              })
              .then((res) => {
                readinessGenRef.current = res.readinessGeneration;
              })
              .catch(() => {});
          }
        },
        onSheetAckGranted: (ack) => {
          if (!isActiveSocketForSession()) return;
          const cur = stateRef.current;
          if (
            ack.grantedAudioTtlMs <= 0 ||
            cur.effectiveHold !== "NONE" ||
            cur.leaseState !== "none" ||
            cur.unresolvedCorrectionFence ||
            cur.openCorrectionCandidateIds.length > 0 ||
            cur.reconciliationRequired
          ) {
            closeLiveKitPlaybackGate();
            return;
          }
          if (cur.playbackStopped || liveKitRef.current?.isPlaybackStopped) {
            clearGateTtlTimer();
            liveKitRef.current?.stopPlayback();
            if (cur.proceduralVeilRaised) {
              dispatch({ type: "FRAME_CONFIRMED_LIFT_VEIL" });
            }
            return;
          }
          const nowMono = Date.now();
          const liftVeilAndRestoreLive = () => {
            staleGenRetryCountRef.current = 0;
            if (stateRef.current.sheetStatus === "stale") {
              dispatch({ type: "SHEET_STATUS", status: "live" });
            }
            dispatch({ type: "FRAME_CONFIRMED_LIFT_VEIL" });
          };
          void pluginRef.current
            .setPlaybackGate({
              expectedAccountScope: accountScope,
              expectedAttemptId: sessionInfo.attemptId,
              expectedReadinessGeneration: ack.readinessGeneration,
              state: "open",
              renewalSeq: ack.renewalSeq,
              audioDeadlineMonoMs: nowMono + ack.grantedAudioTtlMs,
              displayDeadlineMonoMs: nowMono + ack.grantedDisplayTtlMs,
              audioGateDurationMs: ack.grantedAudioTtlMs,
              displayGateDurationMs: ack.grantedDisplayTtlMs,
              gateDurationMs: ack.grantedAudioTtlMs,
              gateUntilEpochMs: nowMono + ack.grantedAudioTtlMs,
              tenantId: accountScope.tenantId,
              siteId: cur.siteId ?? sessionInfo.siteId,
              assetId: cur.assetId ?? sessionInfo.assetId,
              jobRevision: cur.jobRevision,
              safetyVersion: cur.safetyVersion,
              siteHoldVersion: cur.siteHoldVersion,
              assetHoldVersion: cur.assetHoldVersion,
              externalLatchVersion: cur.externalLatchVersion,
              effectiveHold: cur.effectiveHold,
              correctionFenceVersion: cur.correctionFenceVersion,
              unresolvedCorrectionFence: cur.unresolvedCorrectionFence,
              leaseEpoch: cur.leaseEpoch,
              leaseState: cur.leaseState,
              assetEpoch: cur.assetEpoch,
              factEpoch: cur.factEpoch,
              mediaBoundaryProof: ack.mediaBoundaryProof,
            })
            .then(async (gateRes) => {
              // Wait one animation frame (if available) so the clean WebView frame is committed
              // before asking native Android to lift the opaque #FF101317 veil & FLAG_SECURE.
              await new Promise<void>((resolve) => {
                if (typeof globalThis.requestAnimationFrame === "function") {
                  globalThis.requestAnimationFrame(() => resolve());
                } else {
                  queueMicrotask(resolve);
                }
              });

              const latest = stateRef.current;
              if (
                gateRes.playbackGate !== "open" ||
                wsRef.current !== handle ||
                latest.sessionId !== sessionInfo.sessionId ||
                latest.jobId !== sessionInfo.jobId ||
                ack.readinessGeneration !== readinessGenRef.current ||
                (latest.sheetStatus !== "live" && latest.sheetStatus !== "stale") ||
                latest.effectiveHold !== "NONE" ||
                latest.leaseState !== "none" ||
                latest.unresolvedCorrectionFence ||
                latest.openCorrectionCandidateIds.length > 0 ||
                latest.reconciliationRequired
              ) {
                closeLiveKitPlaybackGate();
                return;
              }

              // Open LiveKit remote audio playback gate ONLY when user has NOT tapped Stop.
              if (latest.playbackStopped || liveKitRef.current?.isPlaybackStopped) {
                clearGateTtlTimer();
                liveKitRef.current?.stopPlayback();
              } else {
                liveKitRef.current?.setPlaybackGate("open");
                clearGateTtlTimer();
                gateTtlTimerRef.current = setTimeout(() => {
                  gateTtlTimerRef.current = null;
                  liveKitRef.current?.setPlaybackGate("closed");
                }, ack.grantedAudioTtlMs);
              }

              // L3: Call native confirmRenderedFrame() whenever the native or React veil is still raised
              // so Android executes showNativeVeilOverlay(false) and reveals the live Active Call UI.
              if (
                (gateRes.veilRaised || latest.proceduralVeilRaised) &&
                typeof pluginRef.current.confirmRenderedFrame === "function"
              ) {
                const confirmed = await pluginRef.current.confirmRenderedFrame({
                  expectedAccountScope: accountScope,
                  expectedAttemptId: sessionInfo.attemptId,
                  expectedReadinessGeneration: ack.readinessGeneration,
                  webViewInstanceId: "wv-1",
                  jobId: latest.jobId ?? sessionInfo.jobId,
                  assetId: latest.assetId ?? sessionInfo.assetId,
                  jobRevision: latest.jobRevision,
                  safetyVersion: latest.safetyVersion,
                  siteHoldVersion: latest.siteHoldVersion,
                  assetHoldVersion: latest.assetHoldVersion,
                  externalLatchVersion: latest.externalLatchVersion,
                  effectiveHold: latest.effectiveHold,
                  correctionFenceVersion: latest.correctionFenceVersion,
                  unresolvedCorrectionFence: latest.unresolvedCorrectionFence,
                  leaseEpoch: latest.leaseEpoch,
                  leaseState: latest.leaseState,
                  assetEpoch: latest.assetEpoch,
                  factEpoch: latest.factEpoch,
                });
                if (confirmed.confirmed) {
                  liftVeilAndRestoreLive();
                }
                return;
              }

              liftVeilAndRestoreLive();
            })
            .catch((err) => {
              if (!isActiveSocketForSession()) return;
              closeLiveKitPlaybackGate();
              // If native bumped readinessGeneration while a sheet_ack was in flight, sync
              // readinessGenRef from native currentCall() and immediately retry sheet_ack
              // instead of silently swallowing the rejection and leaving the veil deadlocked.
              if (
                matchesBridgeErrorCode(err, "STALE_READINESS_GENERATION") &&
                staleGenRetryCountRef.current < 3
              ) {
                staleGenRetryCountRef.current += 1;
                void pluginRef.current
                  .currentCall({ expectedAccountScope: accountScope })
                  .then((curCall) => {
                    readinessGenRef.current = curCall.readinessGeneration;
                    triggerImmediateAckRef.current?.();
                  })
                  .catch(() => {
                    triggerImmediateAckRef.current?.();
                  });
                return;
              }
              // Only lift WebView veil when no native call leg exists (local fixture no-SDK mode or
              // $0 staging offline synthetic grant mode); NEVER lift veil on safety/watermark/proof rejections.
              if (
                (client.isLocalFixture || offlineSyntheticGrantActiveRef.current) &&
                (matchesBridgeErrorCode(err, "STALE_ATTEMPT_ID") ||
                  matchesBridgeErrorCode(err, "UNSUPPORTED_ON_PLATFORM") ||
                  matchesBridgeErrorCode(err, "OFFLINE_SYNTHETIC_GRANT"))
              ) {
                liftVeilAndRestoreLive();
              }
            });
        },
        onSheetAckRejected: (code) => {
          if (!isActiveSocketForSession()) return;
          closeLiveKitPlaybackGate();
          dispatch({
            type: "SET_BANNER",
            message: `Field Sheet readiness gate held (${code}).`,
          });
        },
        onExternalScopeHold: (externalLatchVersion) => {
          if (!isActiveSocketForSession()) return;
          clearAckHeartbeat();
          closeLiveKitPlaybackGate();
          releaseAllCameraResources();
          void pluginRef.current
            .suppressReadiness({
              expectedAccountScope: accountScope,
              expectedAttemptId: sessionInfo.attemptId,
              reason: "external_scope_hold",
              watermarks: { externalLatchVersion },
            })
            .then((res) => {
              readinessGenRef.current = res.readinessGeneration;
            })
            .catch(() => {});
          dispatch({ type: "EXTERNAL_SCOPE_HOLD", externalLatchVersion });
        },
        onSpokenCorrectionDetected: (candidateId, correctionFenceVersion) => {
          if (!isActiveSocketForSession()) return;
          clearAckHeartbeat();
          closeLiveKitPlaybackGate();
          releaseAllCameraResources();
          void pluginRef.current
            .suppressReadiness({
              expectedAccountScope: accountScope,
              expectedAttemptId: sessionInfo.attemptId,
              reason: "spoken_correction_detected",
              watermarks: { correctionFenceVersion },
            })
            .then((res) => {
              readinessGenRef.current = res.readinessGeneration;
            })
            .catch(() => {});
          dispatch({
            type: "SPOKEN_CORRECTION_DETECTED",
            candidateId,
            correctionFenceVersion,
          });
        },
        onGreetingReady: (evt) => {
          if (!isActiveSocketForSession()) return;
          const cur = stateRef.current;
          if (
            (evt.jobId && cur.jobId && evt.jobId !== cur.jobId) ||
            (evt.sessionId && cur.sessionId && evt.sessionId !== cur.sessionId) ||
            (typeof evt.assetEpoch === "number" &&
              cur.assetEpoch > 0 &&
              evt.assetEpoch !== cur.assetEpoch)
          ) {
            return;
          }
          if (typeof pluginRef.current.stopRingback === "function") {
            void pluginRef.current.stopRingback().catch(() => {});
          }
          dispatch({
            type: "RECEIVE_GREETING_READY",
            text: evt.text,
            sessionId: evt.sessionId || sessionInfo.sessionId,
            jobId: evt.jobId || sessionInfo.jobId,
            assetEpoch: evt.assetEpoch,
            ts: evt.ts,
          });
        },
        onTranscript: (turn) => {
          if (!isActiveSocketForSession()) return;
          const cur = stateRef.current;
          if (
            (turn.jobId && cur.jobId && turn.jobId !== cur.jobId) ||
            (turn.sessionId && cur.sessionId && turn.sessionId !== cur.sessionId) ||
            (typeof turn.assetEpoch === "number" &&
              cur.assetEpoch > 0 &&
              turn.assetEpoch !== cur.assetEpoch)
          ) {
            return;
          }
          dispatch({
            type: "APPEND_TRANSCRIPT_TURN",
            turn: {
              ...turn,
              jobId: turn.jobId || sessionInfo.jobId,
              sessionId: turn.sessionId || sessionInfo.sessionId,
            },
          });
        },
        onPhotoAnalysis: (analysis) => {
          if (!isActiveSocketForSession()) return;
          const cur = stateRef.current;
          if (
            (analysis.jobId && cur.jobId && analysis.jobId !== cur.jobId) ||
            (analysis.sessionId && cur.sessionId && analysis.sessionId !== cur.sessionId) ||
            (typeof analysis.assetEpoch === "number" &&
              cur.assetEpoch > 0 &&
              analysis.assetEpoch !== cur.assetEpoch)
          ) {
            return;
          }
          dispatch({
            type: "RECEIVE_PHOTO_ANALYSIS",
            analysis: {
              ...analysis,
              jobId: analysis.jobId || sessionInfo.jobId,
              sessionId: analysis.sessionId || sessionInfo.sessionId,
            },
          });
        },
        onVoiceCommand: (notice) => {
          if (!isActiveSocketForSession()) return;
          const cur = stateRef.current;
          if (
            (notice.jobId && cur.jobId && notice.jobId !== cur.jobId) ||
            (notice.sessionId && cur.sessionId && notice.sessionId !== cur.sessionId) ||
            (typeof notice.assetEpoch === "number" &&
              cur.assetEpoch > 0 &&
              notice.assetEpoch !== cur.assetEpoch)
          ) {
            return;
          }
          dispatch({
            type: "RECEIVE_VOICE_COMMAND",
            notice: {
              ...notice,
              jobId: notice.jobId || sessionInfo.jobId,
              sessionId: notice.sessionId || sessionInfo.sessionId,
            },
          });
          if (notice.command === "end_call") {
            void handleEndCallRef.current();
          } else if (notice.command === "set_audio_route" && notice.route) {
            void handleSelectEndpointRef.current(notice.route);
          } else if (notice.command === "email_manual") {
            dispatch({ type: "SET_BANNER", message: notice.message });
          }
        },
        onClose: () => {
          if (wsRef.current !== handle) return;
          clearAckHeartbeat();
          closeLiveKitPlaybackGate();
          wsRef.current = null;
          const cur = stateRef.current;
          if (
            cur.sessionId === sessionInfo.sessionId &&
            cur.jobId === sessionInfo.jobId &&
            (cur.callPhase === "connected" || cur.sheetStatus === "live") &&
            cur.terminationStatus !== "settled"
          ) {
            void pluginRef.current
              .suppressReadiness({
                expectedAccountScope: accountScope,
                expectedAttemptId: sessionInfo.attemptId,
                reason: "field_socket_closed",
              })
              .then((res) => {
                readinessGenRef.current = res.readinessGeneration;
              })
              .catch(() => {});
            dispatch({ type: "SHEET_STATUS", status: "reconnecting" });
            const attempt = reconnectAttemptRef.current;
            if (attempt < 4 && online) {
              reconnectAttemptRef.current = attempt + 1;
              const backoffMs = Math.min(8000, 1000 * 2 ** attempt);
              clearReconnectTimer();
              reconnectTimerRef.current = setTimeout(() => {
                void client
                  .issueTicket(sessionInfo.sessionId)
                  .then((tk) => {
                    if (tk.wsTicket && stateRef.current.sessionId === sessionInfo.sessionId) {
                      openLiveFieldSocket(client, tk.wsTicket, sessionInfo);
                    }
                  })
                  .catch(() => {
                    closeLiveKitPlaybackGate();
                    dispatch({ type: "SHEET_STATUS", status: "stale" });
                  });
              }, backoffMs);
            }
          }
        },
        onError: (reason) => {
          closeLiveKitPlaybackGate();
          dispatch({ type: "SHEET_STATUS", status: "stale" });
          dispatch({ type: "SET_BANNER", message: reason });
        },
      });
      wsRef.current = handle;
      triggerImmediateAckRef.current = () => {
        const cleanFrame = latestCleanSnapshotRef.current;
        const cur = stateRef.current;
        if (
          wsRef.current === handle &&
          cleanFrame &&
          cur.effectiveHold === "NONE" &&
          cur.leaseState === "none" &&
          !cur.unresolvedCorrectionFence &&
          cur.openCorrectionCandidateIds.length === 0 &&
          !cur.reconciliationRequired
        ) {
          sendCleanSheetAck(handle, cleanFrame);
        }
      };
    },
    [
      accountScope,
      clearAckHeartbeat,
      clearGateTtlTimer,
      closeFieldSocket,
      closeLiveKitPlaybackGate,
      clearReconnectTimer,
      dispatch,
      online,
      releaseAllCameraResources,
    ],
  );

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

  const handleRetryMicPermission = useCallback(async () => {
    if (!pluginRef.current.requestMicrophonePermission) return;
    try {
      const res = await pluginRef.current.requestMicrophonePermission();
      if (res.state === "granted") {
        dispatch({ type: "SET_MIC_PERMISSION", state: "granted" });
        dispatch({
          type: "SET_BANNER",
          message: "Microphone permission granted. Tap Call to start.",
        });
      } else {
        dispatch({ type: "SET_MIC_PERMISSION", state: "denied" });
        dispatch({
          type: "SET_BANNER",
          message: "Microphone permission is still denied. Enable Microphone in Android App Settings or use human escalation.",
        });
      }
    } catch {
      dispatch({ type: "SET_MIC_PERMISSION", state: "denied" });
      dispatch({
        type: "SET_BANNER",
        message:
          "Microphone permission check failed — tap Retry Microphone Permission or use verified human escalation.",
      });
    }
  }, [dispatch]);

  const handleStartCall = useCallback(async () => {
    const cur = stateRef.current;

    // Double-tap / duplicate-session fence: if an attempt is already connecting or active, return to it.
    if (
      cur.activeOperationKey !== null &&
      (cur.callPhase === "connecting" ||
        cur.callPhase === "connected" ||
        cur.callPhase === "reconnecting")
    ) {
      dispatch({ type: "TAP_CALL", operationKey: cur.activeOperationKey });
      return;
    }
    if (startInFlightRef.current) return;

    // Safety hold / reconciliation guard: never route around active safety hold
    if (hasHoldOrFence) {
      dispatch({
        type: "CONNECT_FAILED",
        reason:
          "Safety hold or recovery fence active — integrated voice call is blocked. Use verified human escalation only.",
      });
      return;
    }

    // Mode A: Conventional tel: dialer only — never hit Twilio or integrated voice backend
    if (cur.settings.mode === "conventional_tel") {
      if (staleManagedBlocked) {
        dispatch({
          type: "SET_BANNER",
          message: "Managed phone destination is stale while offline and has been disabled.",
        });
        return;
      }
      if (!safePrimaryTelHref) {
        dispatch({
          type: "SET_BANNER",
          message:
            "Conventional dialer mode selected, but no valid allowed E.164 phone number is configured in Settings.",
        });
        dispatch({ type: "NAVIGATE", screen: "settings" });
        return;
      }
      dispatch({
        type: "SET_BANNER",
        message: `Conventional dialer ready — tap Dial ${cur.settings.primaryPhoneE164} to confirm in system dialer.`,
      });
      return;
    }

    // Mode B: Integrated MIRA — check/request microphone permission first.
    // Block call admission UNLESS permission state === "granted" (covers Android 16
    // first-denial PROMPT_WITH_RATIONALE / "prompt" / "denied" after explicit request).
    if (pluginRef.current.checkMicrophonePermission) {
      try {
        let perm = await pluginRef.current.checkMicrophonePermission();
        if (perm.state === "prompt" && pluginRef.current.requestMicrophonePermission) {
          perm = await pluginRef.current.requestMicrophonePermission();
        }
        if (perm.state !== "granted") {
          dispatch({ type: "SET_MIC_PERMISSION", state: "denied" });
          dispatch({
            type: "CONNECT_FAILED",
            reason:
              "Microphone permission denied — tap Retry Microphone Permission or use verified human escalation.",
          });
          return;
        }
        dispatch({ type: "SET_MIC_PERMISSION", state: "granted" });
      } catch {
        dispatch({ type: "SET_MIC_PERMISSION", state: "denied" });
        dispatch({
          type: "CONNECT_FAILED",
          reason:
            "Microphone permission check failed — tap Retry Microphone Permission or use verified human escalation.",
        });
        return;
      }
    }

    const opKey = cur.activeOperationKey ?? createOperationKey();
    startInFlightRef.current = true;
    dispatch({ type: "TAP_CALL", operationKey: opKey });

    try {
      const caps = capabilities ?? (await pluginRef.current.capabilities());
      setCapabilities(caps);
      const { accountGeneration } = await pluginRef.current.currentAccountGeneration();

      if (activeClient) {
        // Fail closed before creating a cloud session if Twilio Voice SDK is not packaged
        if (!activeClient.isLocalFixture && !caps.integratedVoiceSupported) {
          dispatch({
            type: "CONNECT_FAILED",
            reason:
              "Integrated VoIP is unavailable on this build (Twilio Voice SDK not packaged). Run Preflight or use verified human escalation.",
          });
          return;
        }
        offlineSyntheticGrantActiveRef.current = false;

        // Real app-to-backend path (POST /api/voice/sessions + /integrated/field WS + native bridge connect)
        const sess = await activeClient.createSession({
          operationKey: opKey,
          jobId: cur.jobId,
          siteId: cur.siteId,
          assetId: cur.assetId,
          capabilityVersion: caps.protocolVersion,
        });

        // If user canceled while createSession was in flight, cancel on server too and abort connect
        if (stateRef.current.activeOperationKey !== opKey) {
          void activeClient.cancelAttempt(opKey, "canceled_during_create").catch(() => {});
          return;
        }

        const sessionInfo = {
          sessionId: sess.sessionId,
          attemptId: sess.attemptId,
          jobId: sess.jobId,
          siteId: sess.siteId,
          assetId: sess.assetId,
        };
        terminationTrackerRef.current = {
          attemptId: sessionInfo.attemptId,
          sessionId: sessionInfo.sessionId,
          nativeEnded: false,
          serverSettlement: "pending",
          requiresServerSettlement: Boolean(activeClient && sessionInfo.sessionId),
        };
        dispatch({ type: "RESERVATION_BOUND", ...sessionInfo });

        if (sess.wsTicket) {
          openLiveFieldSocket(activeClient, sess.wsTicket, sessionInfo);
        }

        const grant = sess.grant ?? {
          token: "ephemeral-no-grant",
          identity: accountScope.userId,
          expiresAtMonoMs: Date.now() + 120_000,
        };

        const isLiveKitGrant = grant.transport === "livekit" && Boolean(grant.url);
        let nativeConnected = false;
        const preferredEndpoint: AudioEndpoint = cur.endpoint || cur.settings.preferredAudioRoute || "speaker";
        try {
          // Call native ServiceManagerVoice.connect() FIRST so Android enforces operationKey /
          // accountGeneration / OFFLINE_SYNTHETIC_GRANT fences and starts ServiceManagerCallService
          // microphone FGS BEFORE LiveKit WebRTC media initializes (never invoking Twilio Voice.connect).
          const conn = await pluginRef.current.connect({
            operationKey: opKey,
            accountScope,
            expectedAccountGeneration: accountGeneration,
            attempt: sessionInfo,
            grant,
            preferredEndpoint,
          });
          nativeConnected = true;
          readinessGenRef.current = conn.readinessGeneration;
          if (conn.endpoint) {
            dispatch({ type: "SET_ENDPOINT", endpoint: conn.endpoint });
          }

          if (isLiveKitGrant && grant.url) {
            await disconnectLiveKit();
            const lk = new LiveKitTransport({
              roomFactory: liveKitRoomFactory ?? createDefaultLiveKitRoom,
              initialPlaybackGate: "closed",
              callbacks: {
                onReconnecting: () => {
                  closeLiveKitPlaybackGate();
                  void pluginRef.current
                    .suppressReadiness({
                      expectedAccountScope: accountScope,
                      expectedAttemptId: sessionInfo.attemptId,
                      reason: "livekit_reconnecting",
                    })
                    .then((res) => {
                      readinessGenRef.current = res.readinessGeneration;
                    })
                    .catch(() => {});
                  dispatch({ type: "AUDIO_STATUS", status: "reconnecting" });
                },
                onReconnected: () => {
                  // Keep playback gate CLOSED after LiveKit reconnect until a fresh
                  // /integrated/field snapshot + sheet_ack explicitly re-opens it.
                  closeLiveKitPlaybackGate();
                  dispatch({ type: "AUDIO_STATUS", status: "connected" });
                  wsRef.current?.requestSnapshot();
                },
                onDisconnected: () => {
                  closeLiveKitPlaybackGate();
                  releaseAllCameraResources();
                  setLiveKitActive(false);
                },
                onVisionRequest: (req) => {
                  setVisionRequest(req);
                  dispatch({
                    type: "SET_BANNER",
                    message: `Visual inspection requested: ${req.reason}`,
                  });
                },
                onClipControlRpc: handleClipControlRpc,
                onError: (err) => {
                  dispatch({
                    type: "SET_BANNER",
                    message: `LiveKit media notice: ${err.message}`,
                  });
                },
              },
            });
            liveKitRef.current = lk;
            await lk.connect({
              url: grant.url,
              token: grant.token,
              roomName: grant.roomName,
            });
            setLiveKitActive(true);
          }
          // L3b: Immediately re-ack with connect()'s bumped readinessGeneration if a clean
          // snapshot already arrived so setPlaybackGate + confirmRenderedFrame lift the veil immediately.
          triggerImmediateAckRef.current?.();
          if (conn.state === "connected" || (isLiveKitGrant && liveKitRef.current?.isConnected)) {
            dispatch({ type: "MEDIA_CONNECTED", connectedAtMs: Date.now() });
          }
        } catch (err) {
          const detail = describeBridgeError(err);
          if (nativeConnected) {
            await pluginRef.current.cancelAttempt({ operationKey: opKey }).catch(() => {});
          }
          if (matchesBridgeErrorCode(err, "OFFLINE_SYNTHETIC_GRANT") && sess.wsTicket) {
            await disconnectLiveKit();
            offlineSyntheticGrantActiveRef.current = true;
            // Honest $0 staging status: Twilio SDK is packaged & ready, server is in $0 offline mode,
            // and live /integrated/field WebSocket stays open over Wi-Fi/cell (NEVER fake connected audio!).
            dispatch({
              type: "CONNECT_FAILED",
              keepSheetLive: true,
              reason:
                "Twilio Voice SDK packaged & ready · Staging server in $0 offline mode · Live Field Sheet synced over Wi-Fi/cell",
            });
            return;
          }
          if (
            matchesBridgeErrorCode(err, "UNSUPPORTED_ON_PLATFORM") &&
            activeClient.isLocalFixture &&
            sess.wsTicket
          ) {
            await disconnectLiveKit();
            // Honest transport labeling: real local $0 fixture Field Sheet WS is live,
            // while native Twilio Voice SDK audio is NOT packaged (NEVER fake "Connected" audio!).
            dispatch({
              type: "CONNECT_FAILED",
              keepSheetLive: true,
              reason:
                "Local fixture session — Field Sheet live over /integrated/field WebSocket; Twilio Voice SDK audio is not packaged in this build.",
            });
            return;
          }
          await disconnectLiveKit();
          closeFieldSocket();
          void activeClient.cancelAttempt(opKey, detail).catch(() => {});
          dispatch({
            type: "CONNECT_FAILED",
            reason: `Could not connect voice leg (${detail}).`,
          });
        }
        return;
      }

      // No backend client configured:
      // Fail honestly when native integrated VoIP is unsupported (real Android without SDK or web preview).
      if (!caps.integratedVoiceSupported) {
        dispatch({
          type: "CONNECT_FAILED",
          reason:
            "Integrated VoIP is unavailable on this build (Twilio Voice SDK not packaged and no integrated voice backend configured). Run Preflight or use verified human escalation.",
        });
        return;
      }

      // Native/injected bridge supports integrated voice (e.g. FakeServiceManagerVoicePlugin in simulator/tests)
      const attempt = {
        attemptId: `att_${opKey}`,
        sessionId: `sess_${opKey}`,
        jobId: cur.jobId ?? `job_${opKey}`,
        siteId: cur.siteId ?? "site-default",
        assetId: cur.assetId ?? "unassigned",
      };
      dispatch({ type: "RESERVATION_BOUND", ...attempt });
      const preferredEndpoint: AudioEndpoint = cur.endpoint || cur.settings.preferredAudioRoute || "speaker";
      const conn = await pluginRef.current.connect({
        operationKey: opKey,
        accountScope,
        expectedAccountGeneration: accountGeneration,
        attempt,
        grant: {
          token: `sim_grant_${opKey}`,
          identity: accountScope.userId,
          expiresAtMonoMs: Date.now() + 120_000,
        },
        preferredEndpoint,
      });
      readinessGenRef.current = conn.readinessGeneration;
      if (conn.endpoint) {
        dispatch({ type: "SET_ENDPOINT", endpoint: conn.endpoint });
      }
      if (conn.state === "connected") {
        dispatch({ type: "MEDIA_CONNECTED", connectedAtMs: Date.now() });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to start Service Manager session.";
      dispatch({ type: "CONNECT_FAILED", reason: msg });
    } finally {
      startInFlightRef.current = false;
    }
  }, [
    accountScope,
    activeClient,
    capabilities,
    closeFieldSocket,
    closeLiveKitPlaybackGate,
    disconnectLiveKit,
    dispatch,
    handleClipControlRpc,
    hasHoldOrFence,
    liveKitRoomFactory,
    openLiveFieldSocket,
    releaseAllCameraResources,
    safePrimaryTelHref,
    staleManagedBlocked,
  ]);

  const handleCancelConnecting = useCallback(async () => {
    const opKey = stateRef.current.activeOperationKey;
    closeFieldSocket();
    await disconnectLiveKit();
    if (opKey) {
      try {
        await pluginRef.current.cancelAttempt({ operationKey: opKey });
      } catch {
        // Native cancel is best-effort if shell lacks native plugin
      }
      if (activeClient) {
        try {
          await activeClient.cancelAttempt(opKey, "user_canceled");
        } catch {
          // Server reconciliation handles lost cancel requests
        }
      }
    }
    dispatch({ type: "CANCEL_ATTEMPT" });
  }, [activeClient, closeFieldSocket, disconnectLiveKit, dispatch]);

  const handleLookupAttemptStatus = useCallback(async () => {
    const sid = stateRef.current.sessionId;
    if (!activeClient || !sid) {
      dispatch({
        type: "SET_BANNER",
        message: "No server session bound yet — tap Cancel Call or use human escalation.",
      });
      return;
    }
    try {
      const status = await activeClient.getSession(sid);
      dispatch({
        type: "SET_BANNER",
        message: `Server status: ${status.status} (media: ${status.mediaStatus}, binding: ${status.bindingStatus}, settlement: ${status.settlementState}).`,
      });
    } catch (err) {
      dispatch({
        type: "SET_BANNER",
        message: `Status lookup failed: ${err instanceof Error ? err.message : "network error"}.`,
      });
    }
  }, [activeClient, dispatch]);

  const handleToggleMute = useCallback(async () => {
    const nextMuted = !state.muted;
    if (liveKitRef.current?.isConnected) {
      try {
        await liveKitRef.current.setMuted(nextMuted);
      } catch {
        // Best-effort LiveKit mute sync
      }
    }
    if (state.attemptId) {
      try {
        await pluginRef.current.mute({
          expectedAccountScope: accountScope,
          expectedAttemptId: state.attemptId,
          muted: nextMuted,
        });
      } catch {
        // Stale attempt or no active native call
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
          // Stale attempt or no active native call
        }
      }
      dispatch({ type: "SET_ENDPOINT", endpoint });
    },
    [state.attemptId, accountScope, dispatch],
  );
  handleSelectEndpointRef.current = handleSelectEndpoint;

  const handleEndCall = useCallback(async () => {
    let status: ServiceManagerState["terminationStatus"] = "settled";
    let localAudioDisconnected = true;
    const tracker = terminationTrackerRef.current;
    tracker.requiresServerSettlement = Boolean(activeClient && state.sessionId);
    closeFieldSocket();
    const lkRes = await disconnectLiveKit();
    if (!lkRes.ok) {
      status = "uncertain";
      localAudioDisconnected = false;
    }
    if (state.attemptId && state.callPhase !== "idle") {
      try {
        await pluginRef.current.end({
          expectedAccountScope: accountScope,
          expectedAttemptId: state.attemptId,
        });
        tracker.nativeEnded = true;
      } catch (err) {
        // In local-fixture sheet-only mode no native media leg was bound
        if (state.audioStatus === "connected" || state.audioStatus === "reconnecting") {
          status = "uncertain";
          if (
            !matchesBridgeErrorCode(err, "UNSUPPORTED_ON_PLATFORM") &&
            !matchesBridgeErrorCode(err, "STALE_ATTEMPT_ID")
          ) {
            localAudioDisconnected = false;
          }
        }
      }
    }
    if (activeClient && state.sessionId) {
      try {
        const res = await activeClient.endSession(state.sessionId);
        if (res.status === "uncertain") {
          status = "uncertain";
          tracker.serverSettlement = "uncertain";
        } else {
          tracker.serverSettlement = "settled";
        }
      } catch {
        status = "uncertain";
        tracker.serverSettlement = "uncertain";
      }
    }
    dispatch({
      type: "END_CALL",
      terminationStatus: status,
      audioDisconnected: localAudioDisconnected,
    });
    if (!localAudioDisconnected) {
      dispatch({
        type: "SET_BANNER",
        message: "Local microphone shutdown could not be confirmed — retry ending the call.",
      });
    }
  }, [activeClient, accountScope, closeFieldSocket, disconnectLiveKit, dispatch, state.attemptId, state.audioStatus, state.callPhase, state.sessionId]);
  handleEndCallRef.current = handleEndCall;

  const handleStopPlayback = useCallback(async () => {
    const targetJobId = stateRef.current.jobId;
    clearGateTtlTimer();
    liveKitRef.current?.stopPlayback();
    dispatch({
      type: "STOP_PLAYBACK",
      reason: "user_stop_button",
      jobId: targetJobId ?? undefined,
    });
    if (stateRef.current.attemptId) {
      try {
        const sup = await pluginRef.current.suppressReadiness({
          expectedAccountScope: accountScope,
          expectedAttemptId: stateRef.current.attemptId,
          reason: "user_stop_playback",
        });
        readinessGenRef.current = sup.readinessGeneration;
      } catch {
        // Local latched Stop still holds
      }
    }
    if (activeClient?.stopPlayback && targetJobId && online) {
      try {
        const res = await activeClient.stopPlayback(targetJobId, "user_stop_button");
        if (stateRef.current.jobId !== targetJobId) {
          return;
        }
        if (res.snapshot) {
          dispatch({ type: "APPLY_FIELD_FRAME", frame: res.snapshot });
        }
      } catch {
        // Local latched Stop still holds across reconnect
      }
    }
  }, [accountScope, activeClient, clearGateTtlTimer, dispatch, online]);

  const handleConfirmPassdownDraft = useCallback(async () => {
    const cur = stateRef.current;
    const draft = cur.passdownDraft;
    const targetJobId = cur.jobId;
    if (!draft || draft.saved || draft.status === "saving") return;
    if (!activeClient?.confirmPassdownDraft || !targetJobId) {
      dispatch({
        type: "PASSDOWN_DRAFT_SAVE_ERROR",
        jobId: targetJobId ?? undefined,
        message: "Cannot confirm passdown draft without an active server job connection.",
      });
      return;
    }
    dispatch({ type: "SET_PASSDOWN_DRAFT_SAVING", jobId: targetJobId });
    try {
      const res = await activeClient.confirmPassdownDraft(targetJobId, {
        draftId: draft.draftId,
        draftRevision: draft.draftRevision,
        draftDigest: draft.draftDigest,
        operationId: createOperationKey(),
      });
      if (stateRef.current.jobId !== targetJobId) {
        return;
      }
      if (res.snapshot) {
        dispatch({ type: "APPLY_FIELD_FRAME", frame: res.snapshot });
      }
      dispatch({
        type: "PASSDOWN_DRAFT_SAVED",
        jobId: targetJobId,
        obsId: res.obsId,
        draftRevision: draft.draftRevision,
        draftDigest: draft.draftDigest,
      });
    } catch (err) {
      if (stateRef.current.jobId !== targetJobId) {
        return;
      }
      const status = (err as { status?: number })?.status;
      const code = String((err as { code?: unknown })?.code ?? "");
      const msg =
        status === 409 || code === "STALE_DRAFT_APPROVAL"
          ? "Draft changed or prior approval was invalidated — review the latest draft on screen before saving."
          : `Could not save passdown draft: ${err instanceof Error ? err.message : "server error"}`;
      dispatch({ type: "PASSDOWN_DRAFT_SAVE_ERROR", jobId: targetJobId, message: msg });
    }
  }, [activeClient, dispatch]);

  const handleReportSafetyHazard = useCallback(async () => {
    closeLiveKitPlaybackGate();
    releaseAllCameraResources();
    try {
      const sup = await pluginRef.current.suppressReadiness({
        expectedAccountScope: accountScope,
        expectedAttemptId: state.attemptId ?? undefined,
        reason: "local_safety_escalation",
      });
      readinessGenRef.current = sup.readinessGeneration;
    } catch {
      // Unconditional local hold still applies
    }
    const localRec = storeRef.current.recordLocalSafetyEscalation(
      accountScope,
      state.jobId ?? "unassigned",
      {
        reportedSiteId: state.siteId,
        reportedAssetId: state.assetId,
        reportedAssetEpoch: state.assetEpoch || null,
        holdTier: "HAZARD_TERMINAL",
      },
    );
    dispatch({ type: "TRIGGER_LOCAL_SAFETY_HOLD", offline: !online });
    if (activeClient && state.jobId && online) {
      try {
        await activeClient.escalateHold(state.jobId, {
          escalationSeq: localRec.escalationSeq,
          holdTier: "HAZARD_TERMINAL",
          reportedSiteId: state.siteId,
          reportedAssetId: state.assetId,
          reportedAssetEpoch: state.assetEpoch || null,
        });
        storeRef.current.acknowledgeSafetyEscalation(
          accountScope,
          state.jobId,
          localRec.escalationSeq,
        );
      } catch {
        // Local pending_safety_escalation stays persisted until reconciled
      }
    }
  }, [
    accountScope,
    activeClient,
    closeLiveKitPlaybackGate,
    state.attemptId,
    state.jobId,
    state.siteId,
    state.assetId,
    state.assetEpoch,
    online,
    dispatch,
    releaseAllCameraResources,
  ]);

  const handleSubmitReconciliation = useCallback(async () => {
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

    if (activeClient && online) {
      try {
        await activeClient.reconcileRecovery({
          priorBootEpoch: submission.priorBootEpoch,
          recoveryGeneration: submission.recoveryGeneration,
          confirmedClean: submission.confirmedClean,
          reportedHazards: submission.reportedHazards as readonly Record<string, unknown>[],
          reportedCorrections: submission.reportedCorrections as readonly Record<string, unknown>[],
          pendingEscalationsPresent: pendingEsc.length > 0,
        });
      } catch (err) {
        dispatch({
          type: "SET_BANNER",
          message: `Reconciliation rejected by server: ${err instanceof Error ? err.message : "retry required"}.`,
        });
        return;
      }
    }

    const ack = storeRef.current.applyReconciliationAcknowledgement({
      tenantId: accountScope.tenantId,
      submittedSafetyEventSeq: submittedSeq,
      callerScope: accountScope,
    });
    dispatch({ type: "COMPLETE_RECONCILIATION", cleared: ack.cleared });
  }, [
    accountScope,
    activeClient,
    online,
    state.jobId,
    state.siteId,
    state.assetId,
    reconcileHazardChecked,
    reconcileCorrectionChecked,
    reconcileDetails,
    dispatch,
  ]);

  const handleAddPrivateNote = useCallback(async () => {
    const text = noteDraft.trim();
    if (!text) return;
    const opId = createOperationKey();
    const val = noteValue.trim() || undefined;
    const unit = noteUnit.trim() || undefined;
    const persisted = storeRef.current.savePrivateNote(accountScope, {
      operationId: opId,
      jobId: state.jobId ?? "unassigned",
      text,
      createdAtMs: Date.now(),
      saveStatus: activeClient && state.jobId && online ? "saving" : online ? "saved" : "pending",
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
        value: val,
        unit,
        provenance: "technician_report",
        saveStatus: !persisted
          ? "failed"
          : activeClient && state.jobId && online
            ? "saving"
            : online
              ? "saved"
              : "pending",
      },
    });
    setNoteDraft("");
    setNoteValue("");
    setNoteUnit("");

    if (activeClient && state.jobId && online) {
      try {
        await activeClient.submitObservation(state.jobId, {
          operationId: opId,
          expectedRevision: state.jobRevision,
          submittedAssetId: state.assetId ?? "unassigned",
          submittedAssetEpoch: state.assetEpoch,
          submittedFactEpoch: state.factEpoch,
          text,
          value: val,
          unit,
        });
        dispatch({ type: "UPDATE_OBSERVATION_STATUS", id: opId, saveStatus: "saved" });
      } catch (err) {
        const status = (err as { status?: number })?.status;
        dispatch({
          type: "UPDATE_OBSERVATION_STATUS",
          id: opId,
          saveStatus: status === 409 ? "conflict_409" : "failed",
        });
      }
    }
  }, [
    noteDraft,
    noteValue,
    noteUnit,
    accountScope,
    activeClient,
    state.jobId,
    state.assetId,
    state.jobRevision,
    state.assetEpoch,
    state.factEpoch,
    online,
    dispatch,
  ]);

  const handleReopenHistoryJob = useCallback(
    async (jobId: string) => {
      if (reopeningJobId) return;
      const prior = stateRef.current;
      const hadActiveCallOrSession =
        prior.callPhase !== "idle" ||
        prior.audioStatus === "connected" ||
        prior.audioStatus === "connecting" ||
        prior.audioStatus === "reconnecting" ||
        liveKitRef.current !== null ||
        Boolean(prior.sessionId);

      const teardownPriorActiveCall = async (): Promise<{
        canSwitch: boolean;
        terminationStatus: ServiceManagerState["terminationStatus"];
      }> => {
        const tracker = terminationTrackerRef.current;
        tracker.requiresServerSettlement = Boolean(activeClient && prior.sessionId);

        if (!hadActiveCallOrSession) {
          closeFieldSocket();
          return {
            canSwitch: true,
            terminationStatus: prior.terminationStatus === "uncertain" ? "uncertain" : "settled",
          };
        }

        // 1. LiveKit microphone + room shutdown MUST be confirmed before switching jobs.
        const lkRes = await disconnectLiveKit();
        if (!lkRes.ok) {
          dispatch({
            type: "MARK_TERMINATION_UNCERTAIN",
            audioDisconnected: false,
            message: `Cannot reopen job ${jobId}: local microphone shutdown could not be confirmed (${lkRes.error instanceof Error ? lkRes.error.message : "teardown failed"}).`,
          });
          return { canSwitch: false, terminationStatus: "uncertain" };
        }

        // 2. Native voice plugin call teardown MUST be confirmed when an active leg exists.
        if (prior.attemptId && prior.callPhase !== "idle") {
          try {
            await pluginRef.current.end({
              expectedAccountScope: accountScope,
              expectedAttemptId: prior.attemptId,
            });
            tracker.nativeEnded = true;
          } catch (err) {
            const isNoNativeLeg =
              matchesBridgeErrorCode(err, "UNSUPPORTED_ON_PLATFORM") ||
              matchesBridgeErrorCode(err, "STALE_ATTEMPT_ID");
            if (
              !isNoNativeLeg ||
              prior.audioStatus === "connected" ||
              prior.audioStatus === "reconnecting"
            ) {
              dispatch({
                type: "MARK_TERMINATION_UNCERTAIN",
                audioDisconnected: false,
                message: `Cannot reopen job ${jobId}: native voice session teardown could not be confirmed (${err instanceof Error ? err.message : "plugin end failed"}).`,
              });
              return { canSwitch: false, terminationStatus: "uncertain" };
            }
          }
        }

        // Local audio/mic/plugin is confirmed stopped; detach prior Field Sheet socket.
        closeFieldSocket();

        // 3. Server session termination MUST be confirmed before reporting settled or opening Job B.
        if (activeClient && prior.sessionId) {
          try {
            const endRes = await activeClient.endSession(prior.sessionId);
            if (endRes.status === "uncertain") {
              tracker.serverSettlement = "uncertain";
              dispatch({
                type: "MARK_TERMINATION_UNCERTAIN",
                audioDisconnected: true,
                message: `Cannot reopen job ${jobId}: server termination for session ${prior.sessionId} is uncertain.`,
              });
              return { canSwitch: false, terminationStatus: "uncertain" };
            }
            tracker.serverSettlement = "settled";
          } catch (err) {
            tracker.serverSettlement = "uncertain";
            dispatch({
              type: "MARK_TERMINATION_UNCERTAIN",
              audioDisconnected: true,
              message: `Cannot reopen job ${jobId}: server session termination failed (${err instanceof Error ? err.message : "network error"}).`,
            });
            return { canSwitch: false, terminationStatus: "uncertain" };
          }
        }

        return { canSwitch: true, terminationStatus: "settled" };
      };

      if (activeClient?.getJob && online) {
        setReopeningJobId(jobId);
        try {
          const snapshot = await activeClient.getJob(jobId);
          const teardown = await teardownPriorActiveCall();
          if (!teardown.canSwitch) return;
          dispatch({
            type: "REOPEN_HISTORY_JOB",
            jobId,
            snapshot,
            terminationStatus: teardown.terminationStatus,
          });
        } catch (err) {
          dispatch({
            type: "SET_BANNER",
            message: `Could not reopen job ${jobId}: ${err instanceof Error ? err.message : "network error"}`,
          });
        } finally {
          setReopeningJobId(null);
        }
        return;
      }

      const teardown = await teardownPriorActiveCall();
      if (!teardown.canSwitch) return;
      dispatch({
        type: "REOPEN_HISTORY_JOB",
        jobId,
        terminationStatus: teardown.terminationStatus,
      });
    },
    [
      accountScope,
      activeClient,
      online,
      reopeningJobId,
      closeFieldSocket,
      disconnectLiveKit,
      dispatch,
    ],
  );

  const handleSubmitIsolatedCorrection = useCallback(async () => {
    if (correctionBusy) return;
    const cur = stateRef.current;
    const modelText = correctionModelInput.trim();
    const readingText = correctionReadingInput.trim();
    if (!modelText && !readingText) {
      dispatch({
        type: "SET_BANNER",
        message: "Enter an equipment model/tag or measured reading before submitting correction.",
      });
      return;
    }

    if (activeClient?.submitEquipmentCorrection && cur.jobId && online) {
      setCorrectionBusy(true);
      let reservedLeaseEpoch: number | undefined;
      let succeeded = false;
      try {
        if (activeClient.reserveCorrectionLease) {
          const lease = await activeClient.reserveCorrectionLease(cur.jobId);
          reservedLeaseEpoch = lease.leaseEpoch;
        }

        const opRes = await activeClient.submitEquipmentCorrection(cur.jobId, {
          operationId: createOperationKey(),
          expectedRevision: cur.jobRevision,
          submittedAssetId: cur.assetId ?? "unassigned",
          submittedAssetEpoch: cur.assetEpoch,
          submittedFactEpoch: cur.factEpoch,
          leaseEpoch: reservedLeaseEpoch,
          resolvedCandidateIds: [...cur.openCorrectionCandidateIds],
          model: modelText || undefined,
          reading: readingText || undefined,
          expectedCorrectionFenceVersion: cur.unresolvedCorrectionFence
            ? cur.correctionFenceVersion
            : undefined,
        });

        const stillFenced =
          opRes.unresolved_correction_fence === true ||
          (cur.unresolvedCorrectionFence && opRes.unresolved_correction_fence !== false);

        if (stillFenced && activeClient.clearCorrectionFence) {
          const clearedSnap = await activeClient.clearCorrectionFence(cur.jobId, {
            resolvedCandidateIds: [...cur.openCorrectionCandidateIds],
            expectedCorrectionFenceVersion: cur.correctionFenceVersion,
            reason: "isolated_correction_submitted",
          });
          dispatch({ type: "APPLY_FIELD_FRAME", frame: clearedSnap });
        } else if (typeof opRes.seq === "number" && typeof opRes.job_revision === "number") {
          dispatch({
            type: "APPLY_FIELD_FRAME",
            frame: normalizeFieldSnapshotFrame(opRes),
          });
        }

        succeeded = true;
      } catch (err) {
        dispatch({
          type: "SET_BANNER",
          message: `Correction rejected: ${err instanceof Error ? err.message : "server error"}`,
        });
      } finally {
        if (reservedLeaseEpoch !== undefined && activeClient.releaseCorrectionLease) {
          try {
            const releasedSnap = await activeClient.releaseCorrectionLease(cur.jobId, {
              reason: succeeded ? "isolated_correction_complete" : "isolated_correction_aborted",
            });
            dispatch({ type: "APPLY_FIELD_FRAME", frame: releasedSnap });
            if (
              succeeded &&
              releasedSnap.effective_hold === "NONE" &&
              !releasedSnap.unresolved_correction_fence &&
              (releasedSnap.lease_state === "none" || !releasedSnap.lease_state)
            ) {
              dispatch({ type: "FRAME_CONFIRMED_LIFT_VEIL" });
            }
          } catch {
            // Keep veil raised if lease release fails
          }
        } else if (succeeded) {
          dispatch({ type: "FRAME_CONFIRMED_LIFT_VEIL" });
        }

        if (succeeded) {
          setCorrectionModelInput("");
          setCorrectionReadingInput("");
          dispatch({ type: "EXIT_ISOLATED_CORRECTION" });
          dispatch({
            type: "SET_BANNER",
            message: "Equipment / measurement correction submitted and fence cleared.",
          });
        }
        setCorrectionBusy(false);
      }
      return;
    }

    setCorrectionModelInput("");
    setCorrectionReadingInput("");
    dispatch({ type: "EXIT_ISOLATED_CORRECTION" });
  }, [activeClient, online, correctionBusy, correctionModelInput, correctionReadingInput, dispatch]);

  const handleCaptureStillPhoto = useCallback(async () => {
    if (cameraBusy) return;
    setCameraBusy(true);
    let cameraGraceStarted = false;
    try {
      if (typeof pluginRef.current.beginCameraCapture === "function") {
        await pluginRef.current.beginCameraCapture({ graceMs: 30_000 }).catch(() => {});
        cameraGraceStarted = true;
      }
      const ctrl = getInAppCameraController();
      const captured = await ctrl.captureStillWithFallback({
        videoEl: liveVisionEnabled ? inAppVideoRef.current : null,
      });
      const sanitized = captured.frame;
      const photoId = createOperationKey();
      dispatch({
        type: "STAGE_PHOTO",
        photo: {
          photoId,
          previewDataUrl: sanitized.dataUrl,
          filename: `field_${photoId}.jpg`,
          contentType: sanitized.contentType,
          dataBase64: sanitized.base64,
          caption: "",
          sha256: sanitized.sha256,
          isPrivate: true,
          exifStripped: true,
          uploadConsent: false,
          modelOptIn: false,
          status: "preview",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/cancel/i.test(msg)) {
        dispatch({ type: "SET_BANNER", message: "Photo capture canceled." });
      } else if (/denied|permission|not authorized|unauthorized/i.test(msg)) {
        dispatch({
          type: "SET_BANNER",
          message:
            "Camera permission denied. Enable Camera in Android App Settings to attach field photos.",
        });
      } else if (/did not return an image/i.test(msg)) {
        dispatch({
          type: "SET_BANNER",
          message: "Camera did not return an image. Try again or choose an image file.",
        });
      } else {
        dispatch({
          type: "SET_BANNER",
          message: `Camera unavailable (${msg || "unknown error"}). You can choose an image file instead.`,
        });
      }
    } finally {
      if (cameraGraceStarted && typeof pluginRef.current.endCameraCapture === "function") {
        await pluginRef.current.endCameraCapture().catch(() => {});
      }
      setCameraBusy(false);
    }
  }, [cameraBusy, liveVisionEnabled, dispatch, getInAppCameraController]);

  const handleToggleLiveVision = useCallback(async () => {
    if (liveVisionBusy) return;
    const nextEnabled = !liveVisionEnabled;
    setLiveVisionBusy(true);
    try {
      if (nextEnabled) {
        const ctrl = getInAppCameraController();
        const stream = await ctrl.start();
        if (inAppVideoRef.current) {
          try {
            inAppVideoRef.current.srcObject = stream as unknown as MediaProvider;
          } catch {
            // Ignore jsdom media element assignment restrictions
          }
        }
        const sharedVideoTrack = ctrl.getActiveVideoTrack();
        if (!sharedVideoTrack) {
          throw new Error("Rear camera stream has no active video track.");
        }
        if (liveKitRef.current?.isConnected) {
          await liveKitRef.current.setLiveVisionEnabled(true, sharedVideoTrack);
        }
        setLiveVisionEnabled(true);
        dispatch({
          type: "SET_BANNER",
          message: "Live Camera (1 FPS) enabled — rear camera streaming selectively.",
        });
      } else {
        releaseAllCameraResources();
        dispatch({
          type: "SET_BANNER",
          message: "Live Camera paused — voice remains active.",
        });
      }
    } catch (err) {
      releaseAllCameraResources();
      const msg = err instanceof Error ? err.message : String(err ?? "");
      dispatch({
        type: "SET_BANNER",
        message: /denied|permission/i.test(msg)
          ? "Camera permission denied. Enable Camera in Android App Settings for Live Camera."
          : `Could not start Live Camera (${msg || "unavailable"}).`,
      });
    } finally {
      setLiveVisionBusy(false);
    }
  }, [liveVisionBusy, liveVisionEnabled, getInAppCameraController, releaseAllCameraResources, dispatch]);

  const handleTapToInspect = useCallback(async () => {
    if (inspectBusy) return;
    setInspectBusy(true);
    try {
      const ctrl = getInAppCameraController();
      // When Live Camera is OFF, pass videoEl: null so InAppCameraController binds a
      // temporary stream to an offscreen <video> / ImageCapture, verifies nonblank pixels,
      // strips EXIF, and stops the temporary hardware track immediately in finally —
      // NEVER enabling LiveKit continuous video!
      const captured = await ctrl.captureStillWithFallback({
        videoEl: liveVisionEnabled ? inAppVideoRef.current : null,
      });
      const frame = captured.frame;
      const photoId = createOperationKey();
      const filename = `inspect_${photoId}.jpg`;
      const cur = stateRef.current;

      if (liveKitRef.current?.isConnected) {
        await liveKitRef.current.sendInspectFrame(frame.bytes, {
          filename,
          jobId: cur.jobId ?? undefined,
          attemptId: cur.attemptId ?? undefined,
          sha256: frame.sha256,
          capturedAtMs: Date.now(),
        });
      }

      setVisionRequest(null);

      let attachedId: string | undefined;
      let attachedSha = frame.sha256;
      let attachedPrivate = true;
      let photoStatus: "preview" | "attached" = "preview";

      if (
        saveInspectToLedger &&
        activeClient?.uploadAttachment &&
        cur.jobId &&
        online
      ) {
        const uploaded = await activeClient.uploadAttachment(cur.jobId, {
          filename,
          contentType: frame.contentType,
          dataBase64: frame.base64,
          caption: "Tap-to-Inspect frame",
          isPrivate: true,
        });
        attachedId = uploaded.attachmentId;
        attachedSha = uploaded.sha256 || frame.sha256;
        attachedPrivate = uploaded.isPrivate;
        photoStatus = "attached";
      }

      dispatch({
        type: "STAGE_PHOTO",
        photo: {
          photoId,
          previewDataUrl: frame.dataUrl,
          filename,
          contentType: frame.contentType,
          dataBase64: frame.base64,
          caption: "Tap-to-Inspect frame",
          sha256: attachedSha,
          attachmentId: attachedId,
          isPrivate: attachedPrivate,
          exifStripped: true,
          uploadConsent: saveInspectToLedger,
          modelOptIn: true,
          status: photoStatus,
        },
      });
      dispatch({
        type: "SET_BANNER",
        message:
          photoStatus === "attached"
            ? "Sent EXIF-free Tap-to-Inspect frame and saved to job record (private by default)."
            : "Sent EXIF-free Tap-to-Inspect frame to Service Manager.",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      dispatch({
        type: "SET_BANNER",
        message: `Tap-to-Inspect failed: ${msg || "camera unavailable"}.`,
      });
    } finally {
      setInspectBusy(false);
    }
  }, [inspectBusy, liveVisionEnabled, getInAppCameraController, saveInspectToLedger, activeClient, online, dispatch]);

  const handleFallbackPhotoFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      setCameraBusy(true);
      try {
        const rawDataUrl = await fileToDataUrl(file);
        const sanitized = await reencodeStripExifToJpeg(rawDataUrl);
        const photoId = createOperationKey();
        dispatch({
          type: "STAGE_PHOTO",
          photo: {
            photoId,
            previewDataUrl: sanitized.dataUrl,
            filename: file.name.replace(/\.[^.]+$/, "") + ".jpg",
            contentType: sanitized.contentType,
            dataBase64: sanitized.base64,
            caption: "",
            sha256: sanitized.sha256,
            isPrivate: true,
            exifStripped: true,
            uploadConsent: false,
            modelOptIn: false,
            status: "preview",
          },
        });
      } catch (err) {
        dispatch({
          type: "SET_BANNER",
          message: `Could not sanitize selected photo: ${err instanceof Error ? err.message : "unknown error"}`,
        });
      } finally {
        setCameraBusy(false);
      }
    },
    [dispatch],
  );

  const handleAttachStagedPhoto = useCallback(async () => {
    const staged = stateRef.current.stagedPhoto;
    if (!staged || !staged.uploadConsent) return;

    const reqJobId = stateRef.current.jobId;
    const reqSessionId = stateRef.current.sessionId;
    const reqAssetEpoch = stateRef.current.assetEpoch;
    const reqPhotoId = staged.photoId;
    if (activeClient?.uploadAttachment && reqJobId && online && staged.dataBase64) {
      dispatch({ type: "UPDATE_PHOTO_CONSENT", status: "uploading" });
      try {
        const uploaded = await activeClient.uploadAttachment(reqJobId, {
          filename: staged.filename ?? `field_${staged.photoId}.jpg`,
          contentType: staged.contentType ?? "image/jpeg",
          dataBase64: staged.dataBase64,
          caption: staged.caption ?? "",
          isPrivate: true,
          modelOptIn: staged.modelOptIn,
        });
        const cur = stateRef.current;
        const jobMatches =
          cur.jobId === reqJobId && (!uploaded.jobId || uploaded.jobId === cur.jobId);
        const sessionMatches = reqSessionId === null || cur.sessionId === reqSessionId;
        if (!jobMatches || !sessionMatches) {
          // Delayed photo upload response from a prior job/session -> discard with zero side effects.
          return;
        }
        if (cur.stagedPhoto?.photoId === reqPhotoId) {
          dispatch({
            type: "UPDATE_PHOTO_CONSENT",
            status: "attached",
            attachmentId: uploaded.attachmentId,
            sha256: uploaded.sha256 || staged.sha256,
            isPrivate: uploaded.isPrivate,
          });
        }
        if (uploaded.equipmentConflict || uploaded.reconciliationRequired) {
          dispatch({
            type: "SET_BANNER",
            message:
              "Photo nameplate conflicts with active equipment. Confirm equipment correction before saving.",
          });
          return;
        }
        const epochMatches =
          cur.assetEpoch === reqAssetEpoch &&
          (typeof uploaded.assetEpoch !== "number" ||
            cur.assetEpoch === 0 ||
            uploaded.assetEpoch === cur.assetEpoch);
        if (
          epochMatches &&
          (uploaded.extracted || (uploaded.citations && uploaded.citations.length > 0))
        ) {
          dispatch({
            type: "RECEIVE_PHOTO_ANALYSIS",
            analysis: {
              jobId: uploaded.jobId || reqJobId,
              sessionId: cur.sessionId ?? undefined,
              assetEpoch: uploaded.assetEpoch ?? cur.assetEpoch,
              attachmentId: uploaded.attachmentId,
              vendor: uploaded.extracted?.vendor,
              model: uploaded.extracted?.model,
              faultCode: uploaded.extracted?.faultCode,
              citations: uploaded.citations ?? [],
              spoken: false,
              conflict: false,
              reconciliationRequired: false,
              ts: new Date().toISOString(),
            },
          });
        }
        dispatch({
          type: "SET_BANNER",
          message: `Attached sanitized photo (${(uploaded.sha256 || staged.sha256 || "").slice(0, 12)}…) — private by default.`,
        });
      } catch (err) {
        const cur = stateRef.current;
        if (
          cur.jobId !== reqJobId ||
          (reqSessionId !== null && cur.sessionId !== reqSessionId)
        ) {
          return;
        }
        if (cur.stagedPhoto?.photoId === reqPhotoId) {
          dispatch({ type: "UPDATE_PHOTO_CONSENT", status: "preview" });
        }
        dispatch({
          type: "SET_BANNER",
          message: `Photo upload failed: ${err instanceof Error ? err.message : "network error"}`,
        });
      }
      return;
    }

    if (!online) {
      dispatch({
        type: "SET_BANNER",
        message: "Offline — cannot upload photo to job record right now.",
      });
      return;
    }

    dispatch({ type: "UPDATE_PHOTO_CONSENT", status: "attached", isPrivate: true });
  }, [activeClient, online, dispatch]);

  const handleSaveSettings = useCallback(async () => {
    const normalized: ServiceManagerSettings = {
      ...settingsDraft,
      primaryPhoneE164:
        primaryPhoneValidation.normalizedE164 ?? settingsDraft.primaryPhoneE164,
      secondaryContactPhoneE164:
        secondaryPhoneValidation?.normalizedE164 ??
        settingsDraft.secondaryContactPhoneE164,
    };
    saveScopedServiceManagerSettings(backendRef.current, accountScope, normalized);
    dispatch({ type: "UPDATE_SETTINGS", settings: normalized });

    if (activeClient && online) {
      try {
        const currentRemote = await activeClient.getSettings();
        const res = await activeClient.putSettings(normalized, currentRemote.etag);
        const synced: ServiceManagerSettings = {
          ...normalized,
          managedVersion: res.etag,
        };
        saveScopedServiceManagerSettings(backendRef.current, accountScope, synced);
        setSettingsDraft(synced);
        dispatch({ type: "UPDATE_SETTINGS", settings: synced });
        dispatch({ type: "SET_BANNER", message: "Settings saved and synced." });
        return;
      } catch (err) {
        dispatch({
          type: "SET_BANNER",
          message: `Saved locally; server sync error: ${err instanceof Error ? err.message : "unknown"}`,
        });
        return;
      }
    }
    dispatch({ type: "SET_BANNER", message: "Settings saved on this device." });
  }, [
    settingsDraft,
    primaryPhoneValidation,
    secondaryPhoneValidation,
    accountScope,
    activeClient,
    online,
    dispatch,
  ]);

  const handleSaveFixtureUrl = useCallback(() => {
    if (!localFixtureEnabled) return;
    const trimmed = fixtureUrlDraft.trim();
    if (!trimmed) {
      saveLocalFixtureBaseUrl(backendRef.current, null);
      setFixtureBaseUrl(null);
      setFixtureUrlMessage("Cleared local fixture backend URL.");
      return;
    }
    const normalized = normalizeLoopbackFixtureBaseUrl(trimmed);
    if (!normalized) {
      setFixtureUrlMessage(
        "Only loopback test URLs (http://127.0.0.1:<port> or http://localhost:<port>) are permitted.",
      );
      return;
    }
    saveLocalFixtureBaseUrl(backendRef.current, normalized);
    setFixtureBaseUrl(normalized);
    setFixtureUrlDraft(normalized);
    setFixtureUrlMessage(`Local fixture backend set to ${normalized} (test-only loopback).`);
  }, [fixtureUrlDraft, localFixtureEnabled]);

  const handlePreviewReport = useCallback(
    async (audience: "shift" | "management") => {
      if (disclosureBlocked) return;
      const rep = audience === "shift" ? state.shiftReport : state.managementReport;
      const title = audience === "shift" ? "Shift Passdown" : "Management Report";
      if (activeClient && state.jobId && online) {
        try {
          const preview = await activeClient.createReportPreview(state.jobId, audience);
          dispatch({
            type: "SET_REPORT_PREVIEW",
            audience,
            previewId: preview.previewId,
            previewDigest: preview.previewDigest,
            renderedBytes: preview.renderedBytes,
            revision: preview.revision,
            grantGeneration: preview.grantGeneration,
          });
          return;
        } catch (err) {
          dispatch({
            type: "SET_BANNER",
            message: `Preview blocked: ${err instanceof Error ? err.message : "server error"}`,
          });
          return;
        }
      }
      dispatch({
        type: "SET_REPORT_PREVIEW",
        audience,
        previewId: `prev_${audience}_${rep.grantGeneration}`,
        previewDigest: `sha256_${audience}_${state.jobRevision}`,
        renderedBytes: `${title} snapshot rev=${state.jobRevision}`,
        revision: state.jobRevision,
      });
    },
    [activeClient, disclosureBlocked, dispatch, online, state.jobId, state.jobRevision, state.managementReport, state.shiftReport],
  );

  const handleReleaseReport = useCallback(
    async (audience: "shift" | "management") => {
      const rep = audience === "shift" ? state.shiftReport : state.managementReport;
      if (disclosureBlocked || !rep.confirmed || !rep.previewId || !rep.previewDigest) return;
      if (activeClient && state.jobId && online) {
        try {
          await activeClient.releaseReport(state.jobId, audience, {
            previewId: rep.previewId,
            previewDigest: rep.previewDigest,
            grantGeneration: rep.grantGeneration,
          });
        } catch (err) {
          dispatch({
            type: "SET_BANNER",
            message: `Release blocked: ${err instanceof Error ? err.message : "server error"}`,
          });
          return;
        }
      }
      dispatch({
        type: "RELEASE_REPORT",
        audience,
        previewId: rep.previewId,
        grantGeneration: rep.grantGeneration,
      });
    },
    [activeClient, disclosureBlocked, dispatch, online, state.jobId, state.managementReport, state.shiftReport],
  );

  const handleRevokeReport = useCallback(
    async (audience: "shift" | "management") => {
      // Spec §2.1: authenticated disclosure revocation is ALWAYS exempted from hold/recovery blocks!
      let nextGrantGen: number | undefined;
      if (activeClient && state.jobId && online) {
        try {
          const rev = await activeClient.revokeReport(state.jobId, audience);
          nextGrantGen = rev.grantGeneration;
        } catch {
          dispatch({
            type: "SET_BANNER",
            message: "Revocation recorded locally (pending server delivery).",
          });
        }
      }
      dispatch({
        type: "REVOKE_REPORT",
        audience,
        revokedAtIso: new Date().toISOString(),
        grantGeneration: nextGrantGen,
      });
    },
    [activeClient, dispatch, online, state.jobId],
  );

  const showVeilOverlay =
    state.isolatedSurface !== "none" ||
    (state.proceduralVeilRaised && PROCEDURAL_SCREENS.has(state.screen));

  const activeCitation =
    state.activeCitations.find((c) => c.id === state.activeCitationId) ??
    state.citations.find((c) => c.id === state.activeCitationId) ??
    state.activeCitations[0] ??
    state.citations[0] ??
    null;

  const isCallInProgress =
    state.callPhase === "connecting" ||
    state.callPhase === "connected" ||
    state.callPhase === "reconnecting" ||
    (state.sessionId !== null && state.sheetStatus === "live" && state.terminationStatus !== "settled");

  const hasActiveClipStage = Boolean(
    activeClip !== null ||
      landmarkFreeze !== null ||
      activeProcedureStep !== null ||
      clipRevokedReason !== null,
  );

  const clipFreshnessStatus: TelemetryFreshnessStatus = !online
    ? "OFFLINE"
    : state.sheetStatus === "stale"
      ? "STALE"
      : state.sheetStatus === "live"
        ? "LIVE"
        : "OFFLINE";

  const clipStageElement = hasActiveClipStage ? (
    <EquipmentClipStage
      assetHandle={landmarkFreeze?.assetHandle ?? state.assetId ?? activeClip?.assetId ?? "Unassigned Asset"}
      expectedAssetId={state.assetId ?? activeClip?.assetId ?? ""}
      expectedComponentId={activeClip?.componentId}
      sessionId={state.sessionId ?? activeProcedureStep?.sessionId}
      telemetryOnline={online && state.sheetStatus === "live"}
      freshnessStatus={clipFreshnessStatus}
      activeClip={activeClip}
      resolvedClipUrl={resolvedClipUrl}
      revokedReason={clipRevokedReason}
      landmarkFreeze={landmarkFreeze}
      activeStep={activeProcedureStep}
      seekCommand={clipSeekCommand}
      pauseCommandSeq={clipPauseCommandSeq}
      queuedClipsCount={queuedClips.length}
      nextQueuedClipLabel={queuedClips[0]?.clip.shotType ?? queuedClips[0]?.clip.mediaId ?? null}
      onClipEnded={advanceQueuedClip}
      onAdvanceQueuedClip={advanceQueuedClip}
      agentSpeaking={agentSpeaking}
      onRequestPauseAgent={onRequestPauseAgent}
      onLogDiscrepancy={(report) => {
        dispatch({
          type: "SET_BANNER",
          message: `Equipment mismatch logged on Step ${report.stepIndex + 1}: ${report.reason}`,
        });
        onClipDiscrepancy?.(report);
      }}
      onRequestOptionalPhotoCheck={() => {
        dispatch({ type: "NAVIGATE", screen: "camera" });
      }}
      onSubmitPassdown={(payload) => {
        dispatch({
          type: "SET_BANNER",
          message: `Passdown submitted for ${payload.assetId} (${payload.stepFindings.length} step finding(s)).`,
        });
        onClipPassdownSubmit?.(payload);
      }}
    />
  ) : null;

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
              Audio:{" "}
              {state.audioStatus === "unavailable_no_sdk"
                ? capabilities?.voiceSdkPackaged || capabilities?.twilioSdkAvailable
                  ? "SDK Ready ($0)"
                  : "No VoIP SDK"
                : state.audioStatus}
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
        <div className="osm-banner osm-banner--safety" role="status" data-testid="osm-status-banner">
          {state.statusBanner}
        </div>
      ) : null}

      {state.micPermission === "denied" ? (
        <div className="osm-banner osm-banner--fault" role="alert" data-testid="osm-mic-denied-banner">
          <p>Microphone permission is denied. Grant Microphone access to use voice escalation.</p>
          <button
            type="button"
            className="osm-btn"
            data-testid="osm-retry-mic-btn"
            onClick={() => void handleRetryMicPermission()}
          >
            Retry Microphone Permission
          </button>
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
                  onClick={() => void handleSubmitReconciliation()}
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
                    disabled={correctionBusy}
                    onClick={() => void handleSubmitIsolatedCorrection()}
                  >
                    {correctionBusy ? "Submitting…" : "Submit Correction"}
                  </button>
                  <button
                    type="button"
                    className="osm-btn"
                    disabled={correctionBusy}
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
              Ask immediately without choosing an asset. Connects to the configured Service Manager
              transport or opens verified human escalation.
            </p>
            {localFixtureEnabled && fixtureBaseUrl ? (
              <p className="osm-mono" data-testid="osm-fixture-target-badge">
                Local Fixture Target: {fixtureBaseUrl}
              </p>
            ) : null}
            <div className="osm-row">
              <button
                type="button"
                className="osm-btn osm-btn--danger"
                data-testid="osm-primary-call-btn"
                onClick={() => void handleStartCall()}
              >
                ☎ Call {state.settings.displayName}
              </button>
              {safePrimaryTelHref ? (
                <a className="osm-btn" data-testid="osm-primary-tel-link" href={safePrimaryTelHref}>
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
                data-testid="osm-save-settings-btn"
                disabled={
                  settingsDraft.managedLocked ||
                  (Boolean(settingsDraft.primaryPhoneE164) && !primaryPhoneValidation.valid) ||
                  (secondaryPhoneValidation !== null && !secondaryPhoneValidation.valid)
                }
                onClick={() => void handleSaveSettings()}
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

            {/* Loopback-only local fixture backend config — rendered ONLY in stagingDebug builds */}
            {localFixtureEnabled ? (
              <div className="osm-card" data-testid="osm-local-fixture-config">
                <h3>Local Synthetic Fixture Backend (Staging Debug Only)</h3>
                <label className="osm-field">
                  <span>Loopback URL (http://127.0.0.1:&lt;port&gt;)</span>
                  <input
                    type="url"
                    value={fixtureUrlDraft}
                    onChange={(e) => setFixtureUrlDraft(e.target.value)}
                    placeholder="http://127.0.0.1:18090"
                  />
                </label>
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn"
                    data-testid="osm-save-fixture-url-btn"
                    onClick={handleSaveFixtureUrl}
                  >
                    Apply Fixture URL
                  </button>
                </div>
                {fixtureUrlMessage ? (
                  <p className="osm-mono" role="status">
                    {fixtureUrlMessage}
                  </p>
                ) : null}
              </div>
            ) : null}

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
            <h2>
              {state.isRinging
                ? `Ringing ${state.settings.displayName}…`
                : `Connecting to ${state.settings.displayName}…`}
            </h2>
            <p className="osm-mono">Operation Key: {state.activeOperationKey ?? "—"}</p>
            <p>
              {state.isRinging
                ? `Ringing MIRA voice bridge (${state.connectingElapsedSec}s).`
                : `Waiting for authenticated media binding (${state.connectingElapsedSec}s).`}
            </p>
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
                    onClick={() => void handleLookupAttemptStatus()}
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
            <div className="osm-row osm-active-header">
              <h2>Active Call</h2>
              <span
                className={`osm-pill ${state.greetingReady ? "osm-pill--ok" : "osm-pill--warn"}`}
                data-testid="osm-active-phase-badge"
              >
                {state.isRinging
                  ? "Ringing…"
                  : state.greetingReady
                    ? "MIRA greeting · listening"
                    : state.mediaConnectedAtMs !== null
                      ? "Connected · awaiting MIRA greeting…"
                      : "Connecting…"}
              </span>
              <span className="osm-mono" data-testid="osm-connected-timer">
                {state.mediaConnectedAtMs !== null
                  ? `Connected: ${elapsedActiveSec}s`
                  : "Awaiting media connection…"}
              </span>
            </div>

            {state.greetingText ? (
              <div className="osm-banner" data-testid="osm-active-greeting-banner">
                <strong>MIRA:</strong> {state.greetingText}
              </div>
            ) : null}

            {state.voiceCommandNotice ? (
              <div
                className="osm-banner osm-banner--safety"
                role="status"
                data-testid="osm-voice-command-notice"
              >
                <strong>Voice command ({state.voiceCommandNotice.status}):</strong>{" "}
                {state.voiceCommandNotice.message}
              </div>
            ) : null}

            {state.lastPhotoAnalysis ? (
              <div
                className="osm-card osm-nameplate-card"
                data-testid="osm-photo-analysis-card"
              >
                <div className="osm-row">
                  <strong>Detected Nameplate / Fault</strong>
                  {state.lastPhotoAnalysis.spoken ? (
                    <span className="osm-pill osm-pill--ok">Spoken by MIRA</span>
                  ) : null}
                </div>
                <div className="osm-row">
                  {state.lastPhotoAnalysis.vendor ? (
                    <span className="osm-pill">Vendor: {state.lastPhotoAnalysis.vendor}</span>
                  ) : null}
                  {state.lastPhotoAnalysis.model ? (
                    <span className="osm-pill">Model: {state.lastPhotoAnalysis.model}</span>
                  ) : null}
                  {state.lastPhotoAnalysis.faultCode ? (
                    <span className="osm-pill osm-pill--fault osm-mono">
                      Fault: {state.lastPhotoAnalysis.faultCode}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Quick In-Call Actions: Snap Nameplate + Audio Route + Mute */}
            <div className="osm-row" data-testid="osm-active-quick-controls">
              <button
                type="button"
                className="osm-btn osm-btn--primary"
                data-testid="osm-active-snap-nameplate-btn"
                disabled={isBlockingSafetyHold(state.effectiveHold)}
                onClick={() => dispatch({ type: "NAVIGATE", screen: "camera" })}
              >
                Snap Nameplate
              </button>
              <button
                type="button"
                className={`osm-btn ${state.endpoint === "speaker" ? "osm-btn--primary" : ""}`}
                data-testid="osm-active-route-speaker"
                onClick={() => void handleSelectEndpoint("speaker")}
              >
                Speaker
              </button>
              <button
                type="button"
                className={`osm-btn ${state.endpoint === "earpiece" ? "osm-btn--primary" : ""}`}
                data-testid="osm-active-route-earpiece"
                onClick={() => void handleSelectEndpoint("earpiece")}
              >
                Earpiece
              </button>
              <button
                type="button"
                className={`osm-btn ${state.endpoint === "bluetooth" ? "osm-btn--primary" : ""}`}
                data-testid="osm-active-route-bluetooth"
                onClick={() => void handleSelectEndpoint("bluetooth")}
              >
                Bluetooth
              </button>
              <button
                type="button"
                className={`osm-btn ${state.muted ? "osm-btn--warn" : ""}`}
                data-testid="osm-active-mute-btn"
                onClick={() => void handleToggleMute()}
              >
                {state.muted ? "Unmute" : "Mute"}
              </button>
            </div>

            <p className="osm-mono">
              Audio route: {state.endpoint} | Muted: {state.muted ? "Yes" : "No"}
              {state.playbackStopped ? " | Playback: Stopped" : ""}
              {liveKitActive
                ? ` | Live Camera: ${liveVisionEnabled ? "On (1 FPS)" : "Off"}`
                : ""}
            </p>
            {state.lookupStatus === "searching" ? (
              <div
                className="osm-banner"
                data-testid="osm-lookup-searching"
                role="status"
              >
                Searching verified OEM manual pages… Voice remains responsive.
              </div>
            ) : null}
            {state.citations.length > 0 ? (
              <div className="osm-card" data-testid="osm-cited-oem-card">
                <h3>Cited OEM Manual Page</h3>
                {state.citations.map((cit) => (
                  <OfflineCitedOemPage
                    key={cit.id}
                    citation={cit}
                    onOpenFullViewer={() => dispatch({ type: "OPEN_MANUAL", citationId: cit.id })}
                  />
                ))}
              </div>
            ) : state.passdownDraft?.citationStatus === "unsupported_model" ? (
              <div
                className="osm-banner osm-banner--safety"
                data-testid="osm-unsupported-model-notice"
                role="status"
              >
                {state.passdownDraft.unsupportedNotice ??
                  "No verified OEM manual page available for this model. Previous citation removed."}
              </div>
            ) : null}
            {state.passdownDraft ? (
              <div className="osm-card" data-testid="osm-passdown-draft-card">
                <div className="osm-row">
                  <h3>Passdown Draft</h3>
                  <span
                    className={`osm-pill ${state.passdownDraft.saved ? "osm-pill--ok" : "osm-pill--warn"}`}
                    data-testid="osm-passdown-draft-status"
                  >
                    {state.passdownDraft.saved
                      ? `Saved · Rev ${state.passdownDraft.draftRevision}`
                      : `Unsaved Draft · Rev ${state.passdownDraft.draftRevision}`}
                  </span>
                </div>
                {state.passdownDraft.priorApprovalInvalidated && !state.passdownDraft.saved ? (
                  <div
                    className="osm-banner osm-banner--safety"
                    data-testid="osm-prior-approval-invalidated"
                    role="status"
                  >
                    Prior approval invalidated after model update — confirm the updated draft on screen to save.
                  </div>
                ) : null}
                <pre className="osm-mono" data-testid="osm-passdown-draft-text">
                  {state.passdownDraft.summaryText}
                </pre>
                {state.draftSaveError ? (
                  <div
                    className="osm-banner osm-banner--fault"
                    data-testid="osm-draft-save-error"
                    role="alert"
                  >
                    {state.draftSaveError}
                  </div>
                ) : null}
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn osm-btn--primary"
                    data-testid="osm-confirm-passdown-draft-btn"
                    disabled={
                      state.passdownDraft.saved || state.passdownDraft.status === "saving"
                    }
                    onClick={() => void handleConfirmPassdownDraft()}
                  >
                    {state.passdownDraft.saved
                      ? "Saved"
                      : state.passdownDraft.status === "saving"
                        ? "Saving…"
                        : "Confirm & Save Draft"}
                  </button>
                  <button
                    type="button"
                    className="osm-btn"
                    onClick={() =>
                      dispatch({
                        type: "ENTER_ISOLATED_CORRECTION",
                        leaseEpoch: state.leaseEpoch + 1,
                      })
                    }
                  >
                    Correct Model
                  </button>
                </div>
              </div>
            ) : null}
            {visionRequest ? (
              <div
                className="osm-banner osm-banner--safety"
                data-testid="osm-vision-request-banner"
                role="status"
              >
                <p>
                  <strong>Tap-to-Inspect Requested:</strong> {visionRequest.reason}
                </p>
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn osm-btn--primary"
                    onClick={() => dispatch({ type: "NAVIGATE", screen: "camera" })}
                  >
                    Open Camera &amp; Inspect
                  </button>
                </div>
              </div>
            ) : null}
            {clipStageElement}

            {/* Live Scrolling Transcript Feed */}
            <div className="osm-transcript-section">
              <h3>Live Transcript</h3>
              <div
                className="osm-transcript-feed"
                data-testid="osm-transcript-feed"
                role="log"
                aria-live="polite"
              >
                {state.transcriptTurns.length === 0 ? (
                  <p className="osm-transcript-empty">
                    {state.greetingReady
                      ? "MIRA is listening — speak the equipment model, symptom, or fault code."
                      : "Waiting for live voice transcript…"}
                  </p>
                ) : (
                  state.transcriptTurns.map((turn) => (
                    <article
                      key={turn.turnId}
                      className={`osm-transcript-turn ${
                        turn.speaker === "mira"
                          ? "osm-transcript-turn--mira"
                          : "osm-transcript-turn--tech"
                      }`}
                    >
                      <div className="osm-row">
                        <span
                          className={`osm-pill ${
                            turn.speaker === "mira" ? "osm-pill--ok" : ""
                          }`}
                        >
                          {turn.speaker === "mira" ? "MIRA" : "Technician"}
                        </span>
                        {!turn.final ? <span className="osm-mono">…</span> : null}
                      </div>
                      <p className="osm-transcript-text">{turn.text}</p>
                    </article>
                  ))
                )}
              </div>
            </div>

            {/* Verified OEM Citation Cards (tapping opens OemManualViewer) */}
            {state.activeCitations.length > 0 ? (
              <div className="osm-citations-section" data-testid="osm-active-citations">
                <h3>Verified OEM Citations</h3>
                <div className="osm-citation-grid">
                  {state.activeCitations.map((cit) => (
                    <button
                      key={cit.id}
                      type="button"
                      className="osm-citation-card"
                      data-testid={`osm-active-citation-${cit.id}`}
                      onClick={() => dispatch({ type: "OPEN_MANUAL", citationId: cit.id })}
                    >
                      <div className="osm-row">
                        <strong>{cit.title}</strong>
                        <span className="osm-pill osm-pill--ok osm-mono">{cit.pageLabel}</span>
                      </div>
                      <span className="osm-mono">
                        {cit.model} · {cit.edition}
                      </span>
                      {cit.excerpt ? (
                        <span className="osm-citation-excerpt">{cit.excerpt}</span>
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Screen 5: Live Field Sheet (only visible when veil is lowered) */}
        {state.screen === "field_sheet" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-field-sheet">
            <h2>Live Field Sheet</h2>
            {state.jobId ? (
              <p className="osm-mono" data-testid="osm-field-sheet-meta">
                Job: {state.jobId} · Asset: {state.assetId ?? "Unassigned"} · Rev: {state.jobRevision}
              </p>
            ) : null}
            {clipStageElement}
            {state.lookupStatus === "searching" ? (
              <div
                className="osm-banner"
                data-testid="osm-lookup-searching"
                role="status"
              >
                Searching verified OEM manual pages… Voice remains responsive.
              </div>
            ) : null}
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
              <button type="button" className="osm-btn osm-btn--primary" onClick={() => void handleAddPrivateNote()}>
                Add Note
              </button>
              <button
                type="button"
                className="osm-btn"
                onClick={() =>
                  dispatch({ type: "ENTER_ISOLATED_CORRECTION", leaseEpoch: state.leaseEpoch + 1 })
                }
              >
                Correct Equipment
              </button>
            </div>

            {state.citations.length > 0 ? (
              <div className="osm-card" data-testid="osm-field-sheet-citations">
                <h3>Cited OEM References</h3>
                <div className="osm-row">
                  {state.citations.map((cit) => (
                    <button
                      key={cit.id}
                      type="button"
                      className="osm-btn"
                      onClick={() => dispatch({ type: "OPEN_MANUAL", citationId: cit.id })}
                    >
                      {cit.model} · {cit.edition} ({cit.pageLabel})
                    </button>
                  ))}
                </div>
                {state.citations.map((cit) => (
                  <OfflineCitedOemPage key={`offline-${cit.id}`} citation={cit} />
                ))}
              </div>
            ) : state.passdownDraft?.citationStatus === "unsupported_model" ? (
              <div
                className="osm-banner osm-banner--safety"
                data-testid="osm-unsupported-model-notice"
                role="status"
              >
                {state.passdownDraft.unsupportedNotice ??
                  "No verified OEM manual page available for this model. Previous citation removed."}
              </div>
            ) : null}

            {state.passdownDraft ? (
              <div className="osm-card" data-testid="osm-passdown-draft-card">
                <div className="osm-row">
                  <h3>Passdown Draft</h3>
                  <span
                    className={`osm-pill ${state.passdownDraft.saved ? "osm-pill--ok" : "osm-pill--warn"}`}
                    data-testid="osm-passdown-draft-status"
                  >
                    {state.passdownDraft.saved
                      ? `Saved · Rev ${state.passdownDraft.draftRevision}`
                      : `Unsaved Draft · Rev ${state.passdownDraft.draftRevision}`}
                  </span>
                </div>
                {state.passdownDraft.priorApprovalInvalidated && !state.passdownDraft.saved ? (
                  <div
                    className="osm-banner osm-banner--safety"
                    data-testid="osm-prior-approval-invalidated"
                    role="status"
                  >
                    Prior approval invalidated after model update — confirm the updated draft on screen to save.
                  </div>
                ) : null}
                <pre className="osm-mono" data-testid="osm-passdown-draft-text">
                  {state.passdownDraft.summaryText}
                </pre>
                {state.draftSaveError ? (
                  <div
                    className="osm-banner osm-banner--fault"
                    data-testid="osm-draft-save-error"
                    role="alert"
                  >
                    {state.draftSaveError}
                  </div>
                ) : null}
                <div className="osm-row">
                  <button
                    type="button"
                    className="osm-btn osm-btn--primary"
                    data-testid="osm-confirm-passdown-draft-btn"
                    disabled={
                      state.passdownDraft.saved || state.passdownDraft.status === "saving"
                    }
                    onClick={() => void handleConfirmPassdownDraft()}
                  >
                    {state.passdownDraft.saved
                      ? "Saved"
                      : state.passdownDraft.status === "saving"
                        ? "Saving…"
                        : "Confirm & Save Draft"}
                  </button>
                </div>
              </div>
            ) : null}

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
              <OemManualViewer
                citation={activeCitation}
                zoom={state.manualZoom}
                onZoomChange={(zoom) => dispatch({ type: "SET_MANUAL_ZOOM", zoom })}
              />
            ) : (
              <p>No cited manual page selected.</p>
            )}
          </section>
        ) : null}

        {/* Screen 7: Camera Still Capture & Selective Live Vision (only visible when veil is lowered) */}
        {state.screen === "camera" && !showVeilOverlay ? (
          <section className="osm-card" data-testid="osm-screen-camera">
            <h2>Camera Still Capture</h2>
            <p>
              In-app rear camera capture. EXIF/GPS metadata is stripped before inspection or upload.
              Private by default.
            </p>
            {visionRequest ? (
              <div
                className="osm-banner osm-banner--safety"
                data-testid="osm-vision-request-banner"
                role="status"
              >
                <strong>Tap-to-Inspect Requested:</strong> {visionRequest.reason}
              </div>
            ) : null}

            <div className="osm-card" data-testid="osm-live-vision-controls">
              <div className="osm-row">
                <button
                  type="button"
                  className={`osm-btn${liveVisionEnabled ? " osm-btn--primary" : ""}`}
                  data-testid="osm-live-vision-toggle"
                  aria-pressed={liveVisionEnabled}
                  disabled={liveVisionBusy}
                  onClick={() => void handleToggleLiveVision()}
                >
                  {liveVisionBusy
                    ? "Updating Camera…"
                    : liveVisionEnabled
                      ? "Live Camera (1 FPS): ON"
                      : "Live Camera (1 FPS): OFF"}
                </button>
                <button
                  type="button"
                  className={`osm-btn${visionRequest ? " osm-btn--primary" : ""}`}
                  data-testid="osm-tap-to-inspect-btn"
                  disabled={inspectBusy || cameraBusy}
                  onClick={() => void handleTapToInspect()}
                >
                  {inspectBusy ? "Inspecting…" : "Tap-to-Inspect"}
                </button>
              </div>
              <label className="osm-row">
                <input
                  type="checkbox"
                  data-testid="osm-inspect-save-ledger-checkbox"
                  checked={saveInspectToLedger}
                  onChange={(e) => setSaveInspectToLedger(e.target.checked)}
                />
                <span>Also save Tap-to-Inspect still to job record (private by default)</span>
              </label>
              <video
                ref={inAppVideoRef}
                data-testid="osm-in-app-camera-video"
                autoPlay
                playsInline
                muted
                style={{
                  display: liveVisionEnabled ? "block" : "none",
                  width: "100%",
                  maxBlockSize: "220px",
                  objectFit: "cover",
                  borderRadius: "var(--fl-radius)",
                  border: "1px solid var(--fl-line)",
                  background: "var(--fl-bg)",
                }}
              />
            </div>

            {!state.stagedPhoto ? (
              <div className="osm-row">
                <button
                  type="button"
                  className="osm-btn osm-btn--primary"
                  disabled={cameraBusy}
                  onClick={() => void handleCaptureStillPhoto()}
                >
                  {cameraBusy ? "Capturing…" : "Capture Still Photo"}
                </button>
                <button
                  type="button"
                  className="osm-btn"
                  disabled={cameraBusy}
                  onClick={() => fileFallbackInputRef.current?.click()}
                >
                  Choose Image File
                </button>
                <input
                  ref={fileFallbackInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: "none" }}
                  aria-label="Choose image file fallback"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    e.target.value = "";
                    void handleFallbackPhotoFile(file);
                  }}
                />
              </div>
            ) : (
              <div className="osm-card">
                <img
                  data-testid="osm-photo-preview-img"
                  src={state.stagedPhoto.previewDataUrl}
                  alt={state.stagedPhoto.caption || "Sanitized field still"}
                  style={{
                    width: "100%",
                    maxBlockSize: "240px",
                    objectFit: "contain",
                    borderRadius: "var(--fl-radius)",
                    border: "1px solid var(--fl-line)",
                    background: "var(--fl-bg)",
                  }}
                />
                <div className="osm-row">
                  <span className="osm-pill osm-pill--ok">
                    EXIF / GPS stripped: {state.stagedPhoto.exifStripped ? "Yes" : "No"}
                  </span>
                  <span className="osm-pill" data-testid="osm-photo-private-badge">
                    {state.stagedPhoto.isPrivate !== false ? "Private (Default)" : "Shared"}
                  </span>
                  {state.stagedPhoto.sha256 ? (
                    <span className="osm-mono" data-testid="osm-photo-sha256">
                      SHA-256: {state.stagedPhoto.sha256.slice(0, 16)}…
                    </span>
                  ) : null}
                  {state.stagedPhoto.status === "attached" ? (
                    <span className="osm-pill osm-pill--ok" data-testid="osm-photo-attached-pill">
                      Uploaded
                    </span>
                  ) : null}
                </div>
                <label className="osm-field">
                  <span>Photo Caption (optional)</span>
                  <input
                    type="text"
                    disabled={state.stagedPhoto.status === "uploading" || state.stagedPhoto.status === "attached"}
                    value={state.stagedPhoto.caption ?? ""}
                    onChange={(e) =>
                      dispatch({ type: "UPDATE_PHOTO_CONSENT", caption: e.target.value })
                    }
                    placeholder="e.g. VFD nameplate or terminal strip"
                  />
                </label>
                <label className="osm-row">
                  <input
                    type="checkbox"
                    disabled={state.stagedPhoto.status === "uploading" || state.stagedPhoto.status === "attached"}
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
                    disabled={state.stagedPhoto.status === "uploading" || state.stagedPhoto.status === "attached"}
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
                    disabled={
                      !state.stagedPhoto.uploadConsent ||
                      state.stagedPhoto.status === "uploading" ||
                      state.stagedPhoto.status === "attached"
                    }
                    onClick={() => void handleAttachStagedPhoto()}
                  >
                    {state.stagedPhoto.status === "uploading"
                      ? "Uploading…"
                      : state.stagedPhoto.status === "attached"
                        ? "Attached"
                        : "Attach Photo"}
                  </button>
                  <button
                    type="button"
                    className="osm-btn"
                    disabled={state.stagedPhoto.status === "uploading"}
                    onClick={() => dispatch({ type: "STAGE_PHOTO", photo: null })}
                  >
                    {state.stagedPhoto.status === "attached" ? "Take Another" : "Cancel"}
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
              <h2>
                {state.effectiveHold === "SAFETY_CHECK_UNRESOLVED"
                  ? "SAFETY CHECK UNRESOLVED — HOLD ACTIVE"
                  : "TERMINAL SAFETY HOLD ACTIVE"}
              </h2>
              <p>
                Procedural guidance, camera capture, OEM manuals, and AI voice output are
                suspended. There is no in-app unlock for a safety hold.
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
                      onClick={() => void handlePreviewReport(audience)}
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
                      onClick={() => void handleReleaseReport(audience)}
                    >
                      {audience === "shift" ? "Share Shift" : "Approve Management"}
                    </button>
                    <button
                      type="button"
                      className="osm-btn osm-btn--warn"
                      disabled={!rep.released && !rep.previewId}
                      onClick={() => void handleRevokeReport(audience)}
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
                    disabled={reopeningJobId === item.jobId}
                    onClick={() => void handleReopenHistoryJob(item.jobId)}
                  >
                    {reopeningJobId === item.jobId ? "Opening…" : "Reopen Job (No Call)"}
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
            className={`osm-btn ${state.playbackStopped ? "osm-btn--danger" : "osm-btn--warn"}`}
            data-testid="osm-stop-playback-btn"
            aria-pressed={state.playbackStopped}
            onClick={() => void handleStopPlayback()}
          >
            {state.playbackStopped ? "Stopped" : "Stop"}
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
            disabled={isBlockingSafetyHold(state.effectiveHold)}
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
