import type { PluginListenerHandle } from "@capacitor/core";
import {
  ServiceManagerBridgeError,
  type AccountChangeResult,
  type AccountScope,
  type ActiveCallSnapshot,
  type AudioEndpoint,
  type CancelAttemptResult,
  type ConfirmRenderedFrameOptions,
  type ConfirmRenderedFrameResult,
  type ConnectOptions,
  type ConnectResult,
  type CurrentCallResult,
  type MediaBoundaryProof,
  type ReadinessWatermarks,
  type ServiceManagerCapabilities,
  type ServiceManagerNativeEvent,
  type ServiceManagerVoicePlugin,
  type SetPlaybackGateOptions,
  type SetPlaybackGateResult,
  type SuppressReadinessOptions,
  type SuppressReadinessResult,
} from "./service-manager-voice";

function sameScope(a: AccountScope | null, b: AccountScope | null): boolean {
  if (!a || !b) return false;
  return a.tenantId === b.tenantId && a.userId === b.userId;
}

function scopeKey(tenantId: string, id: string): string {
  return `${tenantId.length}:${tenantId}|${id.length}:${id}`;
}

export interface FakeVoicePluginOptions {
  nowMonoMs?: () => number;
  webViewInstanceId?: string;
  capabilities?: Partial<ServiceManagerCapabilities>;
  /** Initial simulated microphone permission state for offline/UI testing. */
  initialMicPermission?: "granted" | "denied" | "prompt" | "unavailable";
  /** Optional hook to check local unacknowledged safety state (pending escalations, unverified writes, reconciliation). */
  hasBlockingLocalSafetyState?: () => boolean;
  /** Optional cryptographic verifier for server-issued mediaBoundaryProof (object or flat HMAC hex string). */
  verifyMediaBoundaryProof?: (
    proof: MediaBoundaryProof | string,
    opts: SetPlaybackGateOptions,
  ) => boolean;
  /** Simulate release-build rejection of offline synthetic LiveKit grants (defaults false for tests). */
  rejectOfflineSyntheticGrant?: boolean;
}

interface InternalWatermarks {
  jobRevision: number;
  safetyVersion: number;
  externalLatchVersion: number;
  correctionFenceVersion: number;
  leaseEpoch: number;
  assetEpoch: number;
  factEpoch: number;
}

/**
 * Deterministic in-memory / fake implementation of ServiceManagerVoicePlugin
 * for Slice 0/B offline testing, adversarial race verification, and simulator runs.
 * Enforces every invariant from Spec §2.1, §3, §4, and §6 without live Twilio calls.
 */
export class FakeServiceManagerVoicePlugin implements ServiceManagerVoicePlugin {
  private readonly nowMonoMs: () => number;
  private readonly hasBlockingLocalSafetyState: () => boolean;
  private readonly verifyMediaBoundaryProof: (
    proof: MediaBoundaryProof | string,
    opts: SetPlaybackGateOptions,
  ) => boolean;
  private readonly rejectOfflineSyntheticGrant: boolean;
  private readonly caps: ServiceManagerCapabilities;
  private micPermissionState: "granted" | "denied" | "prompt" | "unavailable";

  private activeAccountScope: AccountScope | null = null;
  private accountGeneration = 1;
  private readinessGeneration = 1;
  private nativeSeq = 0;
  private webViewInstanceId: string;

  /** Durable native attempt fences surviving WebView destruction and settled calls. */
  readonly canceledOperationKeys = new Set<string>();
  readonly consumedConnectOperationKeys = new Set<string>();
  readonly queuedReconciliationIds: string[] = [];
  /** Tracks how many underlying Twilio Voice.connect() invocations occurred (0 for LiveKit). */
  voiceConnectInvocations = 0;
  /** Tracks how many LiveKit native call-service attachments occurred. */
  liveKitConnectInvocations = 0;
  /** Tracks simulated ServiceManagerCallService microphone FGS start/stop calls. */
  callServiceStartCount = 0;
  callServiceStopCount = 0;
  activeTransport: "twilio" | "livekit" = "twilio";

  private activeCall: ActiveCallSnapshot | null = null;
  private playbackGate: "open" | "closed" = "closed";
  private veilRaised = true;
  private veilReason: string | null = "initial_restoring";
  private gateRequiresBoundaryProof = true;
  private lastOpenedGateOpts: SetPlaybackGateOptions | null = null;
  private lastRenewalSeq = 0;
  private audioDeadlineMonoMs = 0;
  private displayDeadlineMonoMs = 0;

  private watermarks: InternalWatermarks = {
    jobRevision: 0,
    safetyVersion: 0,
    externalLatchVersion: 0,
    correctionFenceVersion: 0,
    leaseEpoch: 0,
    assetEpoch: 0,
    factEpoch: 0,
  };
  private readonly siteWatermarks = new Map<string, number>();
  private readonly assetWatermarks = new Map<string, number>();

  private readonly listeners = new Set<(event: ServiceManagerNativeEvent) => void>();

  constructor(options: FakeVoicePluginOptions = {}) {
    this.nowMonoMs = options.nowMonoMs ?? (() => Date.now());
    this.webViewInstanceId = options.webViewInstanceId ?? "wv-1";
    this.hasBlockingLocalSafetyState = options.hasBlockingLocalSafetyState ?? (() => false);
    this.rejectOfflineSyntheticGrant = options.rejectOfflineSyntheticGrant ?? false;
    this.micPermissionState = options.initialMicPermission ?? "granted";
    this.verifyMediaBoundaryProof =
      options.verifyMediaBoundaryProof ??
      ((proof, opts) => {
        if (typeof proof === "string") {
          return /^[0-9a-f]{64}$/i.test(proof.trim()) &&
            opts.effectiveHold === "NONE" &&
            opts.unresolvedCorrectionFence === false &&
            opts.leaseState === "none";
        }
        return (
          Boolean(proof.signature) &&
          proof.attemptId === opts.expectedAttemptId &&
          proof.tenantId === opts.tenantId &&
          proof.siteId === opts.siteId &&
          proof.assetId === opts.assetId &&
          proof.readinessGeneration === opts.expectedReadinessGeneration &&
          proof.jobRevision === opts.jobRevision &&
          proof.safetyVersion === opts.safetyVersion &&
          proof.siteHoldVersion === opts.siteHoldVersion &&
          proof.assetHoldVersion === opts.assetHoldVersion &&
          proof.externalLatchVersion === opts.externalLatchVersion &&
          proof.effectiveHold === "NONE" &&
          proof.correctionFenceVersion === opts.correctionFenceVersion &&
          proof.unresolvedCorrectionFence === false &&
          proof.leaseEpoch === opts.leaseEpoch &&
          proof.leaseState === "none" &&
          proof.assetEpoch === opts.assetEpoch &&
          proof.factEpoch === opts.factEpoch
        );
      });

    this.caps = {
      protocolVersion: 1,
      nativeFingerprint: "fake-osm-native-v1",
      minSafeVoiceApkVersion: 17,
      currentApkVersion: 17,
      integratedVoiceSupported: true,
      twilioSdkAvailable: false,
      coreTelecomAvailable: true,
      secureQueueSupported: true,
      playbackGateSupported: true,
      nativeDisplayInterlockSupported: true,
      endpointRoutingSupported: true,
      offlineLaunchGuardSupported: true,
      localFixtureAllowed: false,
      ...options.capabilities,
    };
  }

  private emit(
    type: ServiceManagerNativeEvent["type"],
    detail?: Readonly<Record<string, unknown>>,
  ): void {
    this.nativeSeq += 1;
    const event: ServiceManagerNativeEvent = {
      nativeSeq: this.nativeSeq,
      attemptId: this.activeCall?.attempt.attemptId ?? null,
      readinessGeneration: this.readinessGeneration,
      type,
      detail,
    };
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private assertActiveCallAndAccount(
    expectedAccountScope: AccountScope,
    expectedAttemptId: string,
  ): ActiveCallSnapshot {
    if (!this.activeCall) {
      throw new ServiceManagerBridgeError("STALE_ATTEMPT_ID", "No active call");
    }
    if (!sameScope(this.activeCall.accountScope, expectedAccountScope)) {
      throw new ServiceManagerBridgeError("FOREIGN_ACCOUNT_DENIED");
    }
    if (this.activeCall.attempt.attemptId !== expectedAttemptId) {
      throw new ServiceManagerBridgeError("STALE_ATTEMPT_ID");
    }
    return this.activeCall;
  }

  private syncActiveCallSnapshot(): void {
    if (!this.activeCall) return;
    this.activeCall = {
      ...this.activeCall,
      readinessGeneration: this.readinessGeneration,
      playbackGate: this.playbackGate,
      veilRaised: this.veilRaised,
      veilReason: this.veilReason,
      lastRenewalSeq: this.lastRenewalSeq,
      audioDeadlineMonoMs: this.audioDeadlineMonoMs,
      displayDeadlineMonoMs: this.displayDeadlineMonoMs,
    };
  }

  private advanceWatermarksMonotonically(w?: ReadinessWatermarks): void {
    if (!w) return;
    if (w.jobRevision !== undefined) {
      this.watermarks.jobRevision = Math.max(this.watermarks.jobRevision, w.jobRevision);
    }
    if (w.safetyVersion !== undefined) {
      this.watermarks.safetyVersion = Math.max(this.watermarks.safetyVersion, w.safetyVersion);
    }
    if (w.externalLatchVersion !== undefined) {
      this.watermarks.externalLatchVersion = Math.max(
        this.watermarks.externalLatchVersion,
        w.externalLatchVersion,
      );
    }
    if (w.correctionFenceVersion !== undefined) {
      this.watermarks.correctionFenceVersion = Math.max(
        this.watermarks.correctionFenceVersion,
        w.correctionFenceVersion,
      );
    }
    if (w.leaseEpoch !== undefined) {
      this.watermarks.leaseEpoch = Math.max(this.watermarks.leaseEpoch, w.leaseEpoch);
    }
    if (w.assetEpoch !== undefined) {
      this.watermarks.assetEpoch = Math.max(this.watermarks.assetEpoch, w.assetEpoch);
    }
    if (w.factEpoch !== undefined) {
      this.watermarks.factEpoch = Math.max(this.watermarks.factEpoch, w.factEpoch);
    }
    if (w.tenantId && w.siteId && w.siteHoldVersion !== undefined) {
      const k = scopeKey(w.tenantId, w.siteId);
      this.siteWatermarks.set(k, Math.max(this.siteWatermarks.get(k) ?? 0, w.siteHoldVersion));
    }
    if (w.tenantId && w.assetId && w.assetHoldVersion !== undefined) {
      const k = scopeKey(w.tenantId, w.assetId);
      this.assetWatermarks.set(k, Math.max(this.assetWatermarks.get(k) ?? 0, w.assetHoldVersion));
    }
  }

  private engageNativeSuppression(reason: string, watermarks?: ReadinessWatermarks): number {
    this.readinessGeneration += 1;
    this.advanceWatermarksMonotonically(watermarks);
    this.playbackGate = "closed";
    this.veilRaised = true;
    this.veilReason = reason;
    this.gateRequiresBoundaryProof = true;
    this.lastOpenedGateOpts = null;
    this.syncActiveCallSnapshot();
    this.emit("readiness_suppressed", { reason });
    this.emit("veil_state_changed", { veilRaised: true, reason });
    return this.readinessGeneration;
  }

  /** Evaluates monotonic deadlines (equivalent to native elapsedRealtime() watchdog / onResume). */
  evaluateDeadlines(): { audioExpired: boolean; displayExpired: boolean } {
    const now = this.nowMonoMs();
    const audioExpired = this.playbackGate === "open" && now >= this.audioDeadlineMonoMs;
    const displayExpired = !this.veilRaised && now >= this.displayDeadlineMonoMs;
    if (audioExpired || displayExpired) {
      this.engageNativeSuppression(displayExpired ? "display_deadline_expired" : "audio_deadline_expired");
    }
    return { audioExpired, displayExpired };
  }

  /** Simulates Android WebView renderer death (onRenderProcessGone) while native call survives. */
  simulateWebViewCrash(nextWebViewInstanceId: string): void {
    this.webViewInstanceId = nextWebViewInstanceId;
    this.engageNativeSuppression("webview_render_process_gone");
    this.emit("webview_render_process_gone", { webViewInstanceId: nextWebViewInstanceId });
  }

  /** Simulates Activity.onPause() / onResume() native veil interlock. */
  simulateActivityPause(): void {
    this.veilRaised = true;
    this.veilReason = "activity_paused";
    this.syncActiveCallSnapshot();
    this.emit("veil_state_changed", { veilRaised: true, reason: "activity_paused" });
  }

  /** Simulates Bluetooth headset loss: suspends media instead of surprising speaker. */
  simulateHeadsetLoss(): void {
    if (!this.activeCall) return;
    this.engageNativeSuppression("headset_lost_media_suspended");
    this.emit("headset_lost_media_suspended", { previousEndpoint: this.activeCall.endpoint });
  }

  /** Simulates native Twilio onRinging callback (starts ringback + emits call_ringing). */
  simulateRinging(): void {
    if (!this.activeCall) return;
    this.ringbackPlaying = true;
    this.emit("call_ringing", { attemptId: this.activeCall.attempt.attemptId });
  }

  /** Simulates actual provider media connection (starts connected timer and stops ringback). */
  simulateMediaConnected(): void {
    if (!this.activeCall) return;
    this.ringbackPlaying = false;
    this.activeCall = {
      ...this.activeCall,
      state: "connected",
      connectedAtMonoMs: this.nowMonoMs(),
    };
    this.emit("call_connected", { connectedAtMonoMs: this.activeCall.connectedAtMonoMs });
  }

  getWebViewInstanceId(): string {
    return this.webViewInstanceId;
  }

  isVeilRaised(): boolean {
    return this.veilRaised;
  }

  isPlaybackGateOpen(): boolean {
    return this.playbackGate === "open";
  }

  async capabilities(): Promise<ServiceManagerCapabilities> {
    return { ...this.caps };
  }

  async currentAccountGeneration(): Promise<{ accountGeneration: number }> {
    return { accountGeneration: this.accountGeneration };
  }

  async currentCall(options: {
    expectedAccountScope: AccountScope;
  }): Promise<CurrentCallResult> {
    this.evaluateDeadlines();
    if (this.activeCall && !sameScope(this.activeCall.accountScope, options.expectedAccountScope)) {
      throw new ServiceManagerBridgeError("FOREIGN_ACCOUNT_DENIED");
    }
    return {
      call: this.activeCall ? { ...this.activeCall } : null,
      accountGeneration: this.accountGeneration,
      readinessGeneration: this.readinessGeneration,
      veilRaised: this.veilRaised,
    };
  }

  async connect(options: ConnectOptions): Promise<ConnectResult> {
    const { operationKey, accountScope, expectedAccountGeneration, attempt, grant } = options;
    const isLiveKit = grant.transport === "livekit";

    if (isLiveKit && this.rejectOfflineSyntheticGrant && grant.token.startsWith("mira_lk_grant_v1.")) {
      throw new ServiceManagerBridgeError(
        "OFFLINE_SYNTHETIC_GRANT",
        "Offline $0 staging mode: synthetic LiveKit grant is not permitted in release builds.",
      );
    }

    if (expectedAccountGeneration !== this.accountGeneration) {
      throw new ServiceManagerBridgeError("STALE_ACCOUNT_GENERATION");
    }
    if (this.canceledOperationKeys.has(operationKey)) {
      throw new ServiceManagerBridgeError("OPERATION_CANCELED");
    }
    if (this.consumedConnectOperationKeys.has(operationKey)) {
      throw new ServiceManagerBridgeError("DUPLICATE_CONNECT_REPLAY");
    }
    if (this.activeCall) {
      throw new ServiceManagerBridgeError("CALL_ALREADY_ACTIVE");
    }
    if (this.nowMonoMs() >= grant.expiresAtMonoMs) {
      throw new ServiceManagerBridgeError("GRANT_EXPIRED");
    }

    // Record consumed BEFORE invoking transport connect
    this.consumedConnectOperationKeys.add(operationKey);
    if (isLiveKit) {
      this.liveKitConnectInvocations += 1;
      this.activeTransport = "livekit";
    } else {
      this.voiceConnectInvocations += 1;
      this.activeTransport = "twilio";
    }
    this.callServiceStartCount += 1;
    this.activeAccountScope = { ...accountScope };
    this.readinessGeneration += 1;
    this.playbackGate = "closed";
    this.veilRaised = true;
    this.veilReason = "connecting_restoring";
    this.gateRequiresBoundaryProof = true;
    this.lastOpenedGateOpts = null;
    this.lastRenewalSeq = 0;
    this.ringbackPlaying = !isLiveKit;
    const initialEndpoint: AudioEndpoint = options.preferredEndpoint ?? "speaker";

    const connectedAtMonoMs = isLiveKit ? this.nowMonoMs() : null;
    this.activeCall = {
      operationKey,
      accountScope: { ...accountScope },
      accountGeneration: this.accountGeneration,
      attempt: { ...attempt },
      state: isLiveKit ? "connected" : "connecting",
      muted: false,
      endpoint: initialEndpoint,
      connectedAtMonoMs,
      readinessGeneration: this.readinessGeneration,
      playbackGate: "closed",
      veilRaised: true,
      veilReason: "connecting_restoring",
      lastRenewalSeq: 0,
      audioDeadlineMonoMs: 0,
      displayDeadlineMonoMs: 0,
    };

    this.emit("call_connecting", {
      operationKey,
      transport: this.activeTransport,
      endpoint: initialEndpoint,
    });
    if (isLiveKit) {
      this.emit("call_connected", { transport: "livekit", connectedAtMonoMs });
    }
    return {
      attemptId: attempt.attemptId,
      operationKey,
      accountGeneration: this.accountGeneration,
      readinessGeneration: this.readinessGeneration,
      state: isLiveKit ? "connected" : "connecting",
      endpoint: initialEndpoint,
    };
  }

  async cancelAttempt(options: { operationKey: string }): Promise<CancelAttemptResult> {
    const { operationKey } = options;
    this.canceledOperationKeys.add(operationKey);
    let terminatedActiveLeg = false;
    if (this.activeCall && this.activeCall.operationKey === operationKey) {
      const endedAttemptId = this.activeCall.attempt.attemptId;
      this.activeCall = null;
      this.activeTransport = "twilio";
      this.callServiceStopCount += 1;
      this.engageNativeSuppression("attempt_canceled");
      terminatedActiveLeg = true;
      this.emit("call_ended", { attemptId: endedAttemptId, reason: "canceled" });
    }
    return { operationKey, canceled: true, terminatedActiveLeg };
  }

  async onAccountChange(options: {
    newAccountScope: AccountScope | null;
  }): Promise<AccountChangeResult> {
    this.accountGeneration += 1;
    const fencedOperationKeys: string[] = [];
    let terminatedActiveLeg = false;

    if (this.activeCall) {
      this.canceledOperationKeys.add(this.activeCall.operationKey);
      fencedOperationKeys.push(this.activeCall.operationKey);
      this.queuedReconciliationIds.push(this.activeCall.attempt.attemptId);
      const endedAttemptId = this.activeCall.attempt.attemptId;
      this.activeCall = null;
      this.activeTransport = "twilio";
      this.callServiceStopCount += 1;
      terminatedActiveLeg = true;
      this.emit("call_ended", { attemptId: endedAttemptId, reason: "account_changed" });
    }

    this.activeAccountScope = options.newAccountScope ? { ...options.newAccountScope } : null;
    this.engageNativeSuppression("account_changed");

    return {
      accountGeneration: this.accountGeneration,
      terminatedActiveLeg,
      fencedOperationKeys,
      queuedReconciliationIds: [...this.queuedReconciliationIds],
    };
  }

  async mute(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
    muted: boolean;
  }): Promise<{ muted: boolean }> {
    const call = this.assertActiveCallAndAccount(
      options.expectedAccountScope,
      options.expectedAttemptId,
    );
    this.activeCall = { ...call, muted: options.muted };
    return { muted: options.muted };
  }

  async requestEndpoint(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
    endpoint: AudioEndpoint;
  }): Promise<{ endpoint: AudioEndpoint }> {
    const call = this.assertActiveCallAndAccount(
      options.expectedAccountScope,
      options.expectedAttemptId,
    );
    this.activeCall = { ...call, endpoint: options.endpoint };
    this.emit("endpoint_changed", { endpoint: options.endpoint });
    return { endpoint: options.endpoint };
  }

  async end(options: {
    expectedAccountScope: AccountScope;
    expectedAttemptId: string;
  }): Promise<{ ended: boolean; attemptId: string }> {
    const call = this.assertActiveCallAndAccount(
      options.expectedAccountScope,
      options.expectedAttemptId,
    );
    this.activeCall = null;
    this.activeTransport = "twilio";
    this.callServiceStopCount += 1;
    this.engageNativeSuppression("call_ended");
    this.emit("call_ended", { attemptId: call.attempt.attemptId, reason: "user_end" });
    return { ended: true, attemptId: call.attempt.attemptId };
  }

  /**
   * Unconditional fail-closed suppression (Spec §2.1):
   * NEVER rejects on expired deadlines, non-NONE effectiveHold,
   * unresolvedCorrectionFence, pending_safety_escalation, or stale renewalSeq.
   */
  async suppressReadiness(options: SuppressReadinessOptions): Promise<SuppressReadinessResult> {
    if (this.activeCall) {
      if (!sameScope(this.activeCall.accountScope, options.expectedAccountScope)) {
        throw new ServiceManagerBridgeError("FOREIGN_ACCOUNT_DENIED");
      }
      if (
        options.expectedAttemptId !== undefined &&
        this.activeCall.attempt.attemptId !== options.expectedAttemptId
      ) {
        throw new ServiceManagerBridgeError("STALE_ATTEMPT_ID");
      }
    } else if (
      this.activeAccountScope &&
      !sameScope(this.activeAccountScope, options.expectedAccountScope)
    ) {
      throw new ServiceManagerBridgeError("FOREIGN_ACCOUNT_DENIED");
    }

    const readinessGeneration = this.engageNativeSuppression(options.reason, options.watermarks);
    return {
      readinessGeneration,
      playbackGate: "closed",
      veilRaised: true,
      reason: options.reason,
    };
  }

  async setPlaybackGate(options: SetPlaybackGateOptions): Promise<SetPlaybackGateResult> {
    this.assertActiveCallAndAccount(options.expectedAccountScope, options.expectedAttemptId);

    if (options.state === "closed") {
      const gen = this.engageNativeSuppression("gate_closed_explicit", {
        tenantId: options.tenantId,
        siteId: options.siteId,
        assetId: options.assetId,
        jobRevision: options.jobRevision,
        safetyVersion: options.safetyVersion,
        siteHoldVersion: options.siteHoldVersion,
        assetHoldVersion: options.assetHoldVersion,
        externalLatchVersion: options.externalLatchVersion,
        correctionFenceVersion: options.correctionFenceVersion,
        leaseEpoch: options.leaseEpoch,
        assetEpoch: options.assetEpoch,
        factEpoch: options.factEpoch,
      });
      return {
        playbackGate: "closed",
        readinessGeneration: gen,
        lastRenewalSeq: this.lastRenewalSeq,
        veilRaised: true,
      };
    }

    // Strict fail-closed validations for opening/renewing procedural readiness
    if (options.expectedReadinessGeneration !== this.readinessGeneration) {
      throw new ServiceManagerBridgeError("STALE_READINESS_GENERATION");
    }
    if (options.renewalSeq <= this.lastRenewalSeq) {
      throw new ServiceManagerBridgeError("STALE_RENEWAL_SEQ");
    }
    const now = this.nowMonoMs();
    if (now >= options.audioDeadlineMonoMs || now >= options.displayDeadlineMonoMs) {
      throw new ServiceManagerBridgeError("DEADLINE_EXPIRED");
    }
    if (options.effectiveHold !== "NONE") {
      throw new ServiceManagerBridgeError("EFFECTIVE_HOLD_ACTIVE");
    }
    if (options.unresolvedCorrectionFence !== false) {
      throw new ServiceManagerBridgeError("CORRECTION_FENCE_ACTIVE");
    }
    if (options.leaseState !== "none") {
      throw new ServiceManagerBridgeError("LEASE_ACTIVE_OR_RESERVED");
    }
    if (this.hasBlockingLocalSafetyState()) {
      throw new ServiceManagerBridgeError("PENDING_SAFETY_ESCALATION_BLOCKED");
    }

    // Check monotonic incident watermarks + scope-keyed site/asset watermarks
    const siteKey = scopeKey(options.tenantId, options.siteId);
    const assetKey = scopeKey(options.tenantId, options.assetId);
    const siteHwm = this.siteWatermarks.get(siteKey) ?? 0;
    const assetHwm = this.assetWatermarks.get(assetKey) ?? 0;

    if (
      options.jobRevision < this.watermarks.jobRevision ||
      options.safetyVersion < this.watermarks.safetyVersion ||
      options.externalLatchVersion < this.watermarks.externalLatchVersion ||
      options.correctionFenceVersion < this.watermarks.correctionFenceVersion ||
      options.leaseEpoch < this.watermarks.leaseEpoch ||
      options.assetEpoch < this.watermarks.assetEpoch ||
      options.factEpoch < this.watermarks.factEpoch ||
      options.siteHoldVersion < siteHwm ||
      options.assetHoldVersion < assetHwm
    ) {
      throw new ServiceManagerBridgeError("STALE_READINESS_WATERMARK");
    }

    if (this.gateRequiresBoundaryProof) {
      if (!options.mediaBoundaryProof) {
        throw new ServiceManagerBridgeError("MEDIA_BOUNDARY_PROOF_REQUIRED");
      }
      if (!this.verifyMediaBoundaryProof(options.mediaBoundaryProof, options)) {
        throw new ServiceManagerBridgeError("MEDIA_BOUNDARY_PROOF_MISMATCH");
      }
    }

    // Advance watermarks and open playback gate (veil stays raised until confirmRenderedFrame!)
    this.advanceWatermarksMonotonically({
      tenantId: options.tenantId,
      siteId: options.siteId,
      assetId: options.assetId,
      jobRevision: options.jobRevision,
      safetyVersion: options.safetyVersion,
      siteHoldVersion: options.siteHoldVersion,
      assetHoldVersion: options.assetHoldVersion,
      externalLatchVersion: options.externalLatchVersion,
      correctionFenceVersion: options.correctionFenceVersion,
      leaseEpoch: options.leaseEpoch,
      assetEpoch: options.assetEpoch,
      factEpoch: options.factEpoch,
    });
    this.lastRenewalSeq = options.renewalSeq;
    this.audioDeadlineMonoMs = options.audioDeadlineMonoMs;
    this.displayDeadlineMonoMs = options.displayDeadlineMonoMs;
    this.playbackGate = "open";
    this.gateRequiresBoundaryProof = false;
    this.lastOpenedGateOpts = { ...options };
    this.syncActiveCallSnapshot();

    return {
      playbackGate: "open",
      readinessGeneration: this.readinessGeneration,
      lastRenewalSeq: this.lastRenewalSeq,
      veilRaised: this.veilRaised,
    };
  }

  async confirmRenderedFrame(
    options: ConfirmRenderedFrameOptions,
  ): Promise<ConfirmRenderedFrameResult> {
    const call = this.assertActiveCallAndAccount(
      options.expectedAccountScope,
      options.expectedAttemptId,
    );

    if (options.expectedReadinessGeneration !== this.readinessGeneration) {
      throw new ServiceManagerBridgeError("STALE_READINESS_GENERATION");
    }
    if (options.webViewInstanceId !== this.webViewInstanceId) {
      throw new ServiceManagerBridgeError("WEBVIEW_INSTANCE_MISMATCH");
    }
    if (options.effectiveHold !== "NONE") {
      throw new ServiceManagerBridgeError("EFFECTIVE_HOLD_ACTIVE");
    }
    if (options.unresolvedCorrectionFence !== false) {
      throw new ServiceManagerBridgeError("CORRECTION_FENCE_ACTIVE");
    }
    if (options.leaseState !== "none") {
      throw new ServiceManagerBridgeError("LEASE_ACTIVE_OR_RESERVED");
    }
    if (this.hasBlockingLocalSafetyState()) {
      throw new ServiceManagerBridgeError("PENDING_SAFETY_ESCALATION_BLOCKED");
    }

    this.evaluateDeadlines();
    if (this.playbackGate !== "open" || !this.lastOpenedGateOpts) {
      return {
        confirmed: false,
        veilRaised: true,
        readinessGeneration: this.readinessGeneration,
      };
    }

    const g = this.lastOpenedGateOpts;
    const matchesGate =
      options.jobId === call.attempt.jobId &&
      options.assetId === g.assetId &&
      options.jobRevision === g.jobRevision &&
      options.safetyVersion === g.safetyVersion &&
      options.siteHoldVersion === g.siteHoldVersion &&
      options.assetHoldVersion === g.assetHoldVersion &&
      options.externalLatchVersion === g.externalLatchVersion &&
      options.correctionFenceVersion === g.correctionFenceVersion &&
      options.leaseEpoch === g.leaseEpoch &&
      options.assetEpoch === g.assetEpoch &&
      options.factEpoch === g.factEpoch;

    if (!matchesGate) {
      throw new ServiceManagerBridgeError("STALE_READINESS_WATERMARK");
    }

    this.veilRaised = false;
    this.veilReason = null;
    this.syncActiveCallSnapshot();
    this.emit("veil_state_changed", { veilRaised: false });
    return {
      confirmed: true,
      veilRaised: false,
      readinessGeneration: this.readinessGeneration,
    };
  }

  setSimulatedMicPermission(state: "granted" | "denied" | "prompt" | "unavailable"): void {
    this.micPermissionState = state;
  }

  async checkMicrophonePermission(): Promise<{
    readonly state: "granted" | "denied" | "prompt" | "unavailable";
  }> {
    return { state: this.micPermissionState };
  }

  async requestMicrophonePermission(): Promise<{
    readonly state: "granted" | "denied" | "prompt" | "unavailable";
  }> {
    if (this.micPermissionState === "prompt") {
      this.micPermissionState = "granted";
    }
    return { state: this.micPermissionState };
  }

  private cameraCaptureActive = false;
  private cameraCaptureGraceUntilMonoMs = 0;
  private ringbackPlaying = false;

  async stopRingback(): Promise<{ readonly stopped: boolean }> {
    this.ringbackPlaying = false;
    return { stopped: true };
  }

  isRingbackPlaying(): boolean {
    return this.ringbackPlaying;
  }

  async beginCameraCapture(options?: { readonly graceMs?: number }): Promise<{
    readonly active: boolean;
    readonly graceMs: number;
    readonly graceUntilMonoMs: number;
  }> {
    const requested = options?.graceMs ?? 30_000;
    const graceMs = Math.max(5_000, Math.min(60_000, requested));
    this.cameraCaptureActive = true;
    this.cameraCaptureGraceUntilMonoMs = this.nowMonoMs() + graceMs;
    return {
      active: true,
      graceMs,
      graceUntilMonoMs: this.cameraCaptureGraceUntilMonoMs,
    };
  }

  async endCameraCapture(): Promise<{ readonly active: boolean }> {
    this.cameraCaptureActive = false;
    this.cameraCaptureGraceUntilMonoMs = 0;
    return { active: false };
  }

  isCameraCaptureGraceActive(): boolean {
    return this.cameraCaptureActive && this.nowMonoMs() < this.cameraCaptureGraceUntilMonoMs;
  }

  async addListener(
    _eventName: "voiceEvent",
    listenerFunc: (event: ServiceManagerNativeEvent) => void,
  ): Promise<PluginListenerHandle> {
    this.listeners.add(listenerFunc);
    return {
      remove: async () => {
        this.listeners.delete(listenerFunc);
      },
    };
  }
}

/**
 * Web / legacy-shell fallback: advertises integratedVoiceSupported=false and
 * rejects native connect() with UNSUPPORTED_ON_PLATFORM so unsupported shells
 * fail closed (never faking a VoIP connection).
 */
export class ServiceManagerVoiceWeb extends FakeServiceManagerVoicePlugin {
  constructor() {
    super({
      capabilities: {
        nativeFingerprint: "web-preview-no-native-voice",
        currentApkVersion: 0,
        integratedVoiceSupported: false,
        twilioSdkAvailable: false,
        coreTelecomAvailable: false,
        nativeDisplayInterlockSupported: false,
        offlineLaunchGuardSupported: false,
      },
    });
  }

  override async connect(_options: ConnectOptions): Promise<ConnectResult> {
    throw new ServiceManagerBridgeError(
      "UNSUPPORTED_ON_PLATFORM",
      "Native Twilio Voice SDK / Core-Telecom not available in web fallback.",
    );
  }
}
