import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export type HoldTier = "NONE" | "CAUTION" | "SAFETY_CHECK_UNRESOLVED" | "HAZARD_TERMINAL";
export type LeaseState = "none" | "lease_reserved" | "lease_active";
export type AudioEndpoint = "earpiece" | "speaker" | "bluetooth";
export type PlaybackGateState = "open" | "closed";

export interface AccountScope {
  readonly tenantId: string;
  readonly userId: string;
}

export interface VoiceAttemptDescriptor {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly jobId: string;
  readonly siteId: string;
  readonly assetId: string;
  readonly callSid?: string | null;
}

export interface VoiceGrant {
  /** Bearer VoIP grant held in memory only — never persisted to disk. */
  readonly token: string;
  readonly expiresAtMonoMs: number;
  readonly identity: string;
  readonly transport?: "twilio" | "livekit";
  readonly url?: string;
  readonly roomName?: string;
}

export interface MediaBoundaryProof {
  readonly proofId: string;
  readonly attemptId: string;
  readonly tenantId: string;
  readonly siteId: string;
  readonly assetId: string;
  readonly readinessGeneration: number;
  readonly jobRevision: number;
  readonly safetyVersion: number;
  readonly siteHoldVersion: number;
  readonly assetHoldVersion: number;
  readonly externalLatchVersion: number;
  readonly effectiveHold: HoldTier;
  readonly correctionFenceVersion: number;
  readonly unresolvedCorrectionFence: boolean;
  readonly leaseEpoch: number;
  readonly leaseState: LeaseState;
  readonly assetEpoch: number;
  readonly factEpoch: number;
  readonly signature: string;
}

export interface ReadinessWatermarks {
  readonly tenantId?: string;
  readonly siteId?: string;
  readonly assetId?: string;
  readonly jobRevision?: number;
  readonly safetyVersion?: number;
  readonly siteHoldVersion?: number;
  readonly assetHoldVersion?: number;
  readonly externalLatchVersion?: number;
  readonly correctionFenceVersion?: number;
  readonly leaseEpoch?: number;
  readonly assetEpoch?: number;
  readonly factEpoch?: number;
}

export interface ServiceManagerCapabilities {
  readonly protocolVersion: number;
  readonly nativeFingerprint: string;
  readonly minSafeVoiceApkVersion: number;
  readonly currentApkVersion: number;
  readonly integratedVoiceSupported: boolean;
  readonly voiceSdkPackaged?: boolean;
  readonly twilioSdkAvailable: boolean;
  readonly coreTelecomAvailable: boolean;
  readonly secureQueueSupported: boolean;
  readonly playbackGateSupported: boolean;
  readonly nativeDisplayInterlockSupported: boolean;
  readonly endpointRoutingSupported: boolean;
  readonly offlineLaunchGuardSupported: boolean;
  /** True ONLY in stagingDebug builds (`BuildConfig.DEBUG && FLAVOR=="staging"`). Defaults false. */
  readonly localFixtureAllowed?: boolean;
}

export interface ActiveCallSnapshot {
  readonly operationKey: string;
  readonly accountScope: AccountScope;
  readonly accountGeneration: number;
  readonly attempt: VoiceAttemptDescriptor;
  readonly state: "connecting" | "connected" | "reconnecting" | "ending";
  readonly muted: boolean;
  readonly endpoint: AudioEndpoint;
  readonly connectedAtMonoMs: number | null;
  readonly readinessGeneration: number;
  readonly playbackGate: PlaybackGateState;
  readonly veilRaised: boolean;
  readonly veilReason: string | null;
  readonly lastRenewalSeq: number;
  readonly audioDeadlineMonoMs: number;
  readonly displayDeadlineMonoMs: number;
}

export interface CurrentCallResult {
  readonly call: ActiveCallSnapshot | null;
  readonly accountGeneration: number;
  readonly readinessGeneration: number;
  readonly veilRaised: boolean;
}

export interface ConnectOptions {
  readonly operationKey: string;
  readonly accountScope: AccountScope;
  readonly expectedAccountGeneration: number;
  readonly attempt: VoiceAttemptDescriptor;
  readonly grant: VoiceGrant;
  readonly preferredEndpoint?: AudioEndpoint;
}

export interface ConnectResult {
  readonly attemptId: string;
  readonly operationKey: string;
  readonly accountGeneration: number;
  readonly readinessGeneration: number;
  readonly state: "connecting" | "connected";
  readonly endpoint?: AudioEndpoint;
}

export interface CancelAttemptResult {
  readonly operationKey: string;
  readonly canceled: boolean;
  readonly terminatedActiveLeg: boolean;
}

export interface AccountChangeResult {
  readonly accountGeneration: number;
  readonly terminatedActiveLeg: boolean;
  readonly fencedOperationKeys: readonly string[];
  readonly queuedReconciliationIds: readonly string[];
}

export interface SuppressReadinessOptions {
  readonly expectedAccountScope: AccountScope;
  readonly expectedAttemptId?: string;
  readonly reason: string;
  readonly watermarks?: ReadinessWatermarks;
}

export interface SuppressReadinessResult {
  readonly readinessGeneration: number;
  readonly playbackGate: "closed";
  readonly veilRaised: true;
  readonly reason: string;
}

export interface SetPlaybackGateOptions {
  readonly expectedAccountScope: AccountScope;
  readonly expectedAttemptId: string;
  readonly expectedReadinessGeneration: number;
  readonly state: PlaybackGateState;
  readonly renewalSeq: number;
  readonly audioDeadlineMonoMs: number;
  readonly displayDeadlineMonoMs: number;
  readonly audioGateDurationMs?: number;
  readonly displayGateDurationMs?: number;
  readonly gateDurationMs?: number;
  readonly gateUntilEpochMs?: number;
  readonly tenantId: string;
  readonly siteId: string;
  readonly assetId: string;
  readonly jobRevision: number;
  readonly safetyVersion: number;
  readonly siteHoldVersion: number;
  readonly assetHoldVersion: number;
  readonly externalLatchVersion: number;
  readonly effectiveHold: HoldTier;
  readonly correctionFenceVersion: number;
  readonly unresolvedCorrectionFence: boolean;
  readonly leaseEpoch: number;
  readonly leaseState: LeaseState | string | null | undefined;
  readonly assetEpoch: number;
  readonly factEpoch: number;
  readonly mediaBoundaryProof?: MediaBoundaryProof | string;
}

export interface SetPlaybackGateResult {
  readonly playbackGate: PlaybackGateState;
  readonly readinessGeneration: number;
  readonly lastRenewalSeq: number;
  readonly veilRaised: boolean;
}

export interface ConfirmRenderedFrameOptions {
  readonly expectedAccountScope: AccountScope;
  readonly expectedAttemptId: string;
  readonly expectedReadinessGeneration: number;
  readonly webViewInstanceId: string;
  readonly jobId: string;
  readonly assetId: string;
  readonly jobRevision: number;
  readonly safetyVersion: number;
  readonly siteHoldVersion: number;
  readonly assetHoldVersion: number;
  readonly externalLatchVersion: number;
  readonly effectiveHold: HoldTier;
  readonly correctionFenceVersion: number;
  readonly unresolvedCorrectionFence: boolean;
  readonly leaseEpoch: number;
  readonly leaseState: LeaseState | string | null | undefined;
  readonly assetEpoch: number;
  readonly factEpoch: number;
}

export interface ConfirmRenderedFrameResult {
  readonly confirmed: boolean;
  readonly veilRaised: boolean;
  readonly readinessGeneration: number;
}

export type ServiceManagerNativeErrorCode =
  | "FOREIGN_ACCOUNT_DENIED"
  | "STALE_ACCOUNT_GENERATION"
  | "OPERATION_CANCELED"
  | "DUPLICATE_CONNECT_REPLAY"
  | "CALL_ALREADY_ACTIVE"
  | "GRANT_EXPIRED"
  | "STALE_ATTEMPT_ID"
  | "EFFECTIVE_HOLD_ACTIVE"
  | "CORRECTION_FENCE_ACTIVE"
  | "LEASE_ACTIVE_OR_RESERVED"
  | "PENDING_SAFETY_ESCALATION_BLOCKED"
  | "STALE_READINESS_GENERATION"
  | "STALE_READINESS_WATERMARK"
  | "STALE_RENEWAL_SEQ"
  | "DEADLINE_EXPIRED"
  | "MEDIA_BOUNDARY_PROOF_REQUIRED"
  | "MEDIA_BOUNDARY_PROOF_MISMATCH"
  | "WEBVIEW_INSTANCE_MISMATCH"
  | "UNSUPPORTED_ON_PLATFORM"
  | "OFFLINE_SYNTHETIC_GRANT"
  | "DUPLICATE_CALL_ATTEMPT";

export class ServiceManagerBridgeError extends Error {
  readonly code: ServiceManagerNativeErrorCode;

  constructor(code: ServiceManagerNativeErrorCode, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.name = "ServiceManagerBridgeError";
    this.code = code;
  }
}

export interface ServiceManagerNativeEvent {
  readonly nativeSeq: number;
  readonly attemptId: string | null;
  readonly readinessGeneration: number;
  readonly type:
    | "call_connecting"
    | "call_ringing"
    | "call_connected"
    | "call_reconnecting"
    | "call_ended"
    | "endpoint_changed"
    | "headset_lost_media_suspended"
    | "readiness_suppressed"
    | "veil_state_changed"
    | "webview_render_process_gone";
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * Frozen Bridge Contract v1 (ADR-0041 & Spec §2.1).
 * Native call control owns accountGeneration, operationKey fencing,
 * readinessGeneration, scope-keyed watermarks, playback gating, and
 * the opaque native procedural veil outside the WebView renderer.
 */
export interface ServiceManagerVoicePlugin {
  capabilities(): Promise<ServiceManagerCapabilities>;
  currentAccountGeneration(): Promise<{ accountGeneration: number }>;
  currentCall(options: { expectedAccountScope: AccountScope }): Promise<CurrentCallResult>;
  connect(options: ConnectOptions): Promise<ConnectResult>;
  cancelAttempt(options: { operationKey: string }): Promise<CancelAttemptResult>;
  onAccountChange(options: { newAccountScope: AccountScope | null }): Promise<AccountChangeResult>;
  mute(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
    muted: boolean;
  }): Promise<{ muted: boolean }>;
  requestEndpoint(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
    endpoint: AudioEndpoint;
  }): Promise<{ endpoint: AudioEndpoint }>;
  end(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
  }): Promise<{ ended: boolean; attemptId: string }>;
  suppressReadiness(options: SuppressReadinessOptions): Promise<SuppressReadinessResult>;
  setPlaybackGate(options: SetPlaybackGateOptions): Promise<SetPlaybackGateResult>;
  confirmRenderedFrame(options: ConfirmRenderedFrameOptions): Promise<ConfirmRenderedFrameResult>;
  addListener(
    eventName: "voiceEvent",
    listenerFunc: (event: ServiceManagerNativeEvent) => void,
  ): Promise<PluginListenerHandle>;
  checkMicrophonePermission?(): Promise<{
    readonly state: "granted" | "denied" | "prompt" | "unavailable";
  }>;
  requestMicrophonePermission?(): Promise<{
    readonly state: "granted" | "denied" | "prompt" | "unavailable";
  }>;
  beginCameraCapture?(options?: { readonly graceMs?: number }): Promise<{
    readonly active: boolean;
    readonly graceMs: number;
    readonly graceUntilMonoMs: number;
  }>;
  endCameraCapture?(): Promise<{ readonly active: boolean }>;
  stopRingback?(): Promise<{ readonly stopped: boolean }>;
}

const ServiceManagerVoice = registerPlugin<ServiceManagerVoicePlugin>("ServiceManagerVoice", {
  web: () =>
    import("./service-manager-voice-fake").then((m) => new m.ServiceManagerVoiceWeb()),
});

export default ServiceManagerVoice;
