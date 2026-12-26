/**
 * Client state machine & WebSocket (/integrated/field) protocol reducer for
 * FactoryLM One-Touch Service Manager (Spec §2.1, §3, §4, §5, ADR-0041).
 *
 * Uses WebSocket (wss://) frames or native plugin events — NEVER window.fetch SSE
 * (CapacitorHttp buffers streaming SSE on Android).
 */

import type {
  AudioEndpoint,
  HoldTier,
  LeaseState,
} from "../plugins/service-manager-voice";
import {
  DEFAULT_SERVICE_MANAGER_SETTINGS,
  type PreflightReport,
  type ServiceManagerSettings,
} from "./settings";

export type ServiceManagerScreen =
  | "home"
  | "settings"
  | "connecting"
  | "active"
  | "field_sheet"
  | "manual"
  | "camera"
  | "safety_hold"
  | "reconnecting"
  | "completed"
  | "review"
  | "history";

export type IsolatedVeilSurface =
  | "none"
  | "recovery_reconciliation"
  | "isolated_correction";

export type ObservationProvenance =
  | "technician_report"
  | "ai_suggestion"
  | "reviewed_evidence";

export type SaveStatus = "saving" | "pending" | "saved" | "failed" | "conflict_409";

export interface FieldObservation {
  readonly id: string;
  readonly assetLabel: string; // exact asset or "Unassigned"
  readonly reporter: string;
  readonly observedAtIso: string;
  readonly receivedAtIso: string | null;
  readonly text: string;
  readonly value?: string;
  readonly unit?: string;
  readonly provenance: ObservationProvenance;
  readonly reviewer?: string;
  readonly source?: string;
  readonly saveStatus: SaveStatus;
  readonly submittedAssetEpoch?: number;
  readonly effectiveFactEpoch?: number;
}

export interface OfflineOemPageData {
  readonly entryId: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly publicationId: string;
  readonly edition: string;
  readonly chapterLabel: string;
  readonly pageNumber: number;
  readonly printedPageLabel: string;
  readonly pageLabel: string;
  readonly sourceUrl: string;
  readonly pdfSha256: string;
  readonly faultCode: string;
  readonly excerpt: string;
  readonly safetyNotes: string;
  readonly nonClaims: string;
  readonly contentDigest: string;
}

export interface ManualCitation {
  readonly id: string;
  readonly model: string;
  readonly edition: string;
  readonly documentHash: string;
  readonly pageLabel: string;
  readonly printedPageLabel?: string;
  readonly pageNumber?: number;
  readonly fileUrl?: string;
  readonly sourceUrl?: string;
  readonly pdfSha256?: string;
  readonly publicationId?: string;
  readonly chapterLabel?: string;
  readonly offlinePage?: OfflineOemPageData;
  readonly title: string;
  readonly available: boolean;
  readonly excerpt?: string;
  readonly assetEpoch: number;
  readonly effectiveFactEpoch: number;
}

export interface TranscriptTurn {
  readonly turnId: string;
  readonly sessionId?: string;
  readonly jobId?: string;
  readonly assetEpoch?: number;
  readonly speaker: "technician" | "mira";
  readonly text: string;
  readonly final: boolean;
  readonly ts: string;
  readonly citations: readonly ManualCitation[];
}

export interface PhotoAnalysisResult {
  readonly jobId: string;
  readonly sessionId?: string;
  readonly assetEpoch?: number;
  readonly attachmentId: string;
  readonly vendor?: string;
  readonly model?: string;
  readonly faultCode?: string;
  readonly citations: readonly ManualCitation[];
  readonly spoken: boolean;
  readonly conflict?: boolean;
  readonly reconciliationRequired?: boolean;
  readonly ts: string;
}

export interface VoiceCommandNotice {
  readonly jobId?: string;
  readonly sessionId?: string;
  readonly assetEpoch?: number;
  readonly command: "end_call" | "set_audio_route" | "email_manual";
  readonly route?: AudioEndpoint;
  readonly status: "executed" | "queued_offline" | "sent" | "no_citation";
  readonly citation?: ManualCitation | null;
  readonly message: string;
  readonly ts: string;
}

export interface StagedPhotoCapture {
  readonly photoId: string;
  readonly previewDataUrl: string;
  readonly filename?: string;
  readonly contentType?: "image/jpeg" | "image/png";
  readonly dataBase64?: string;
  readonly caption?: string;
  readonly sha256?: string;
  readonly attachmentId?: string;
  readonly isPrivate?: boolean;
  readonly exifStripped: boolean;
  readonly uploadConsent: boolean;
  readonly modelOptIn: boolean;
  readonly status: "preview" | "uploading" | "attached" | "canceled";
}

export interface AudienceReleaseState {
  readonly audience: "shift" | "management";
  readonly grantGeneration: number;
  readonly previewId: string | null;
  readonly previewDigest: string | null;
  readonly renderedBytes: string | null;
  readonly revision: number | null;
  readonly confirmed: boolean;
  readonly released: boolean;
  readonly revokedAtIso: string | null;
}

export interface SessionHistoryItem {
  readonly jobId: string;
  readonly sessionId: string;
  readonly assetLabel: string;
  readonly startedAtIso: string;
  readonly effectiveHold: HoldTier;
  readonly status: "settled" | "held" | "reconciliation_pending";
}

export type PassdownLookupStatus = "idle" | "searching" | "ready" | "unsupported" | "canceled";

export interface PassdownDraftState {
  readonly draftId: string;
  readonly draftRevision: number;
  readonly draftDigest: string;
  readonly equipmentModel: string;
  readonly summaryText: string;
  readonly citationStatus: string;
  readonly unsupportedNotice: string | null;
  readonly lookupStatus: PassdownLookupStatus;
  readonly lookupQuery: string | null;
  readonly lookupGeneration: number;
  readonly status: "unsaved" | "saving" | "saved";
  readonly saved: boolean;
  readonly priorApprovalInvalidated: boolean;
  readonly approvalVersion: number;
  readonly savedObsId: string | null;
  readonly savedAt: string | null;
}

/** Authoritative /integrated/field WebSocket snapshot frame (Spec §4). */
export interface FieldSnapshotFrame {
  readonly v: number;
  readonly type: "snapshot" | "delta";
  readonly tenant: string;
  readonly site: string;
  readonly session: string;
  readonly job: string;
  readonly seq: number;
  readonly job_revision: number;
  readonly safety_version: number;
  readonly site_hold_version: number;
  readonly asset_hold_version: number;
  readonly external_latch_version: number;
  readonly correction_fence_version: number;
  readonly open_correction_candidate_ids: readonly string[];
  readonly lease_epoch: number;
  readonly lease_state?: LeaseState | string | null;
  readonly unresolved_correction_fence?: boolean | null;
  readonly job_hold: HoldTier;
  readonly latched_external_hold: HoldTier;
  readonly effective_hold: HoldTier;
  readonly asset_id: string;
  readonly asset_epoch: number;
  readonly fact_epoch: number;
  readonly shift_grant_generation?: number;
  readonly management_grant_generation?: number;
  readonly observations?: readonly FieldObservation[];
  readonly citations?: readonly ManualCitation[];
  readonly passdown_draft?: PassdownDraftState | null;
  readonly lookup_status?: PassdownLookupStatus;
  readonly playback_stopped?: boolean;
}

export interface ServiceManagerState {
  readonly screen: ServiceManagerScreen;
  readonly settings: ServiceManagerSettings;
  readonly preflight: PreflightReport | null;

  // Attempt & double-tap fencing
  readonly activeOperationKey: string | null;
  readonly attemptId: string | null;
  readonly sessionId: string | null;
  readonly jobId: string | null;
  readonly siteId: string | null;
  readonly assetId: string | null;
  readonly callPhase: "idle" | "connecting" | "connected" | "reconnecting" | "ending" | "completed";
  readonly connectingElapsedSec: number;
  readonly show15sRecoveryOptions: boolean;
  readonly mediaConnectedAtMs: number | null;
  readonly terminationStatus: "unknown" | "ending" | "settled" | "uncertain";

  // Independent audio & sheet transport status
  readonly audioStatus:
    | "disconnected"
    | "connecting"
    | "ringing"
    | "connected"
    | "suspended_headset_loss"
    | "reconnecting"
    | "unavailable_no_sdk";
  readonly isRinging: boolean;
  readonly greetingReady: boolean;
  readonly greetingText: string | null;
  readonly sheetStatus: "disconnected" | "restoring" | "live" | "stale" | "reconnecting";
  readonly micPermission: "unknown" | "granted" | "denied" | "prompt" | "unavailable";
  readonly transportNotice: string | null;
  readonly muted: boolean;
  readonly playbackStopped: boolean;
  readonly endpoint: AudioEndpoint;
  readonly lastAppliedSeq: number;

  // Authoritative watermarks & safety holds
  readonly jobRevision: number;
  readonly safetyVersion: number;
  readonly siteHoldVersion: number;
  readonly assetHoldVersion: number;
  readonly externalLatchVersion: number;
  readonly correctionFenceVersion: number;
  readonly openCorrectionCandidateIds: readonly string[];
  readonly leaseEpoch: number;
  readonly leaseState: LeaseState;
  readonly unresolvedCorrectionFence: boolean;
  readonly jobHold: HoldTier;
  readonly latchedExternalHold: HoldTier;
  readonly effectiveHold: HoldTier;
  readonly assetEpoch: number;
  readonly factEpoch: number;

  // Opaque procedural veil & isolated surfaces
  readonly proceduralVeilRaised: boolean;
  readonly veilReason: string | null;
  readonly isolatedSurface: IsolatedVeilSurface;
  readonly reconciliationRequired: boolean;
  readonly unnotifiedPeerWarning: string | null;

  // Live Active Call Intelligence Suite (Slice 3)
  readonly transcriptTurns: readonly TranscriptTurn[];
  readonly activeCitations: readonly ManualCitation[];
  readonly lastPhotoAnalysis: PhotoAnalysisResult | null;
  readonly voiceCommandNotice: VoiceCommandNotice | null;

  // Evidence, manuals, unsaved passdown draft, camera, reports & history
  readonly observations: readonly FieldObservation[];
  readonly citations: readonly ManualCitation[];
  readonly passdownDraft: PassdownDraftState | null;
  readonly lookupStatus: PassdownLookupStatus;
  readonly draftSaveError: string | null;
  readonly activeCitationId: string | null;
  readonly manualZoom: number;
  readonly stagedPhoto: StagedPhotoCapture | null;
  readonly shiftReport: AudienceReleaseState;
  readonly managementReport: AudienceReleaseState;
  readonly history: readonly SessionHistoryItem[];
  readonly statusBanner: string | null;
}

const HOLD_RANK: Record<HoldTier, number> = {
  NONE: 0,
  CAUTION: 1,
  SAFETY_CHECK_UNRESOLVED: 2,
  HAZARD_TERMINAL: 3,
};

function holdRank(tier: HoldTier | string | null | undefined): number {
  if (tier === "NONE" || tier === "CAUTION" || tier === "SAFETY_CHECK_UNRESOLVED" || tier === "HAZARD_TERMINAL") {
    return HOLD_RANK[tier];
  }
  // Fail closed on unknown/corrupt hold tier strings
  return HOLD_RANK.HAZARD_TERMINAL;
}

export function normalizeHoldTier(tier: HoldTier | string | null | undefined): HoldTier {
  if (tier === "NONE" || tier === "CAUTION" || tier === "SAFETY_CHECK_UNRESOLVED" || tier === "HAZARD_TERMINAL") {
    return tier;
  }
  return "HAZARD_TERMINAL";
}

export function isBlockingSafetyHold(tier: HoldTier | string | null | undefined): boolean {
  return holdRank(tier) >= HOLD_RANK.SAFETY_CHECK_UNRESOLVED;
}

export function maxHold(a: HoldTier, b: HoldTier | string | null | undefined): HoldTier {
  const nb = normalizeHoldTier(b);
  return holdRank(a) >= holdRank(nb) ? a : nb;
}

function isValidLeaseState(v: unknown): v is LeaseState {
  return v === "none" || v === "lease_reserved" || v === "lease_active";
}

function createInitialAudience(audience: "shift" | "management"): AudienceReleaseState {
  return {
    audience,
    grantGeneration: 1,
    previewId: null,
    previewDigest: null,
    renderedBytes: null,
    revision: null,
    confirmed: false,
    released: false,
    revokedAtIso: null,
  };
}

export function createInitialServiceManagerState(
  settings: ServiceManagerSettings = DEFAULT_SERVICE_MANAGER_SETTINGS,
): ServiceManagerState {
  return {
    screen: "home",
    settings,
    preflight: null,

    activeOperationKey: null,
    attemptId: null,
    sessionId: null,
    jobId: null,
    siteId: null,
    assetId: null,
    callPhase: "idle",
    connectingElapsedSec: 0,
    show15sRecoveryOptions: false,
    mediaConnectedAtMs: null,
    terminationStatus: "unknown",

    audioStatus: "disconnected",
    isRinging: false,
    greetingReady: false,
    greetingText: null,
    sheetStatus: "disconnected",
    micPermission: "unknown",
    transportNotice: null,
    muted: false,
    playbackStopped: false,
    endpoint: settings.preferredAudioRoute,
    lastAppliedSeq: 0,

    jobRevision: 0,
    safetyVersion: 0,
    siteHoldVersion: 0,
    assetHoldVersion: 0,
    externalLatchVersion: 0,
    correctionFenceVersion: 0,
    openCorrectionCandidateIds: [],
    leaseEpoch: 0,
    leaseState: "none",
    unresolvedCorrectionFence: false,
    jobHold: "NONE",
    latchedExternalHold: "NONE",
    effectiveHold: "NONE",
    assetEpoch: 0,
    factEpoch: 0,

    proceduralVeilRaised: true,
    veilReason: "initial_restoring",
    isolatedSurface: "none",
    reconciliationRequired: false,
    unnotifiedPeerWarning: null,

    transcriptTurns: [],
    activeCitations: [],
    lastPhotoAnalysis: null,
    voiceCommandNotice: null,

    observations: [],
    citations: [],
    passdownDraft: null,
    lookupStatus: "idle",
    draftSaveError: null,
    activeCitationId: null,
    manualZoom: 1,
    stagedPhoto: null,
    shiftReport: createInitialAudience("shift"),
    managementReport: createInitialAudience("management"),
    history: [],
    statusBanner: null,
  };
}

const EQUIPMENT_FAMILY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:durapulse\s*)?gs10(?:-[a-z0-9]+)?\b/i, "gs10"],
  [/\b(?:durapulse\s*)?gs20(?:x)?(?:-[a-z0-9]+)?\b/i, "gs20"],
  [/\b(?:durapulse\s*)?gs30(?:-[a-z0-9]+)?\b/i, "gs30"],
  [/\b(?:allen[-\s]*bradley\s*)?(?:power\s*flex|pf)[-\s]*525\b/i, "powerflex_525"],
  [/\b(?:allen[-\s]*bradley\s*)?(?:power\s*flex|pf)[-\s]*755\b/i, "powerflex_755"],
  [/\b(?:siemens\s*)?(?:sinamics\s*)?g120c?\b/i, "sinamics_g120"],
  [/\b(?:abb\s*)?acs[-\s]*150\b/i, "abb_acs150"],
  [/\b(?:abb\s*)?acs[-\s]*580\b/i, "abb_acs580"],
  [/\b(?:schneider\s*)?(?:altivar\s*|atv)[-\s]*320\b/i, "altivar_320"],
  [/\b(?:yaskawa\s*)?(?:ga500|v1000)\b/i, "yaskawa_vfd"],
];

export function canonicalEquipmentFamily(label: string | null | undefined): string | null {
  const clean = (label ?? "").trim();
  if (!clean) return null;
  for (const [pat, family] of EQUIPMENT_FAMILY_PATTERNS) {
    if (pat.test(clean)) return family;
  }
  const norm = clean.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!norm || norm === "unspecifiedequipment" || norm === "unknown" || norm === "none") {
    return null;
  }
  return norm;
}

function getActiveEquipmentFamily(state: ServiceManagerState): string | null {
  const draftFam = canonicalEquipmentFamily(state.passdownDraft?.equipmentModel);
  if (draftFam) return draftFam;
  for (const c of state.activeCitations) {
    const f = canonicalEquipmentFamily(c.model);
    if (f) return f;
  }
  for (const c of state.citations) {
    const f = canonicalEquipmentFamily(c.model);
    if (f) return f;
  }
  return null;
}

function filterCompatibleCitations(
  state: ServiceManagerState,
  incoming: readonly ManualCitation[],
): readonly ManualCitation[] {
  if (incoming.length === 0) return incoming;
  const activeFam = getActiveEquipmentFamily(state);
  return incoming.filter((cit) => {
    if (state.assetEpoch > 0 && cit.assetEpoch > 0 && cit.assetEpoch !== state.assetEpoch) {
      return false;
    }
    if (activeFam) {
      const citFam = canonicalEquipmentFamily(cit.model);
      if (citFam && citFam !== activeFam) {
        return false;
      }
    }
    return true;
  });
}

export function mergeDedupeCitations(
  existing: readonly ManualCitation[],
  incoming: readonly ManualCitation[],
): readonly ManualCitation[] {
  if (incoming.length === 0) return existing;
  const result: ManualCitation[] = [...existing];
  const indexById = new Map<string, number>();
  for (let i = 0; i < result.length; i += 1) {
    indexById.set(result[i].id, i);
  }
  for (const cit of incoming) {
    const idx = indexById.get(cit.id);
    if (idx === undefined) {
      indexById.set(cit.id, result.length);
      result.push(cit);
    } else {
      const prev = result[idx];
      result[idx] = {
        ...prev,
        ...cit,
        fileUrl: cit.fileUrl ?? prev.fileUrl,
        excerpt: cit.excerpt ?? prev.excerpt,
        pageNumber: cit.pageNumber ?? prev.pageNumber,
      };
    }
  }
  return result;
}

export type ServiceManagerAction =
  | { readonly type: "NAVIGATE"; readonly screen: ServiceManagerScreen }
  | { readonly type: "UPDATE_SETTINGS"; readonly settings: ServiceManagerSettings }
  | { readonly type: "SET_PREFLIGHT"; readonly report: PreflightReport }
  | { readonly type: "TAP_CALL"; readonly operationKey: string }
  | { readonly type: "CONNECTING_TICK"; readonly elapsedSec: number }
  | {
      readonly type: "RESERVATION_BOUND";
      readonly attemptId: string;
      readonly sessionId: string;
      readonly jobId: string;
      readonly siteId: string;
      readonly assetId: string;
    }
  | { readonly type: "CALL_RINGING" }
  | { readonly type: "MEDIA_CONNECTED"; readonly connectedAtMs: number }
  | {
      readonly type: "RECEIVE_GREETING_READY";
      readonly text: string;
      readonly sessionId?: string;
      readonly jobId?: string;
      readonly assetEpoch?: number;
      readonly ts?: string;
    }
  | { readonly type: "APPEND_TRANSCRIPT_TURN"; readonly turn: TranscriptTurn }
  | { readonly type: "RECEIVE_PHOTO_ANALYSIS"; readonly analysis: PhotoAnalysisResult }
  | { readonly type: "RECEIVE_VOICE_COMMAND"; readonly notice: VoiceCommandNotice }
  | { readonly type: "CONNECT_FAILED"; readonly reason: string; readonly keepSheetLive?: boolean }
  | { readonly type: "SET_MIC_PERMISSION"; readonly state: ServiceManagerState["micPermission"] }
  | { readonly type: "SET_TRANSPORT_NOTICE"; readonly notice: string | null }
  | { readonly type: "CANCEL_ATTEMPT" }
  | { readonly type: "SET_MUTED"; readonly muted: boolean }
  | { readonly type: "STOP_PLAYBACK"; readonly reason?: string; readonly jobId?: string }
  | { readonly type: "SET_PASSDOWN_DRAFT_SAVING"; readonly jobId?: string }
  | {
      readonly type: "PASSDOWN_DRAFT_SAVED";
      readonly jobId?: string;
      readonly obsId: string;
      readonly draftRevision: number;
      readonly draftDigest: string;
    }
  | { readonly type: "PASSDOWN_DRAFT_SAVE_ERROR"; readonly jobId?: string; readonly message: string }
  | { readonly type: "SET_ENDPOINT"; readonly endpoint: AudioEndpoint }
  | { readonly type: "HEADSET_LOST" }
  | { readonly type: "SHEET_STATUS"; readonly status: ServiceManagerState["sheetStatus"] }
  | { readonly type: "AUDIO_STATUS"; readonly status: ServiceManagerState["audioStatus"] }
  | { readonly type: "APPLY_FIELD_FRAME"; readonly frame: FieldSnapshotFrame }
  | {
      readonly type: "SPOKEN_CORRECTION_DETECTED";
      readonly candidateId: string;
      readonly correctionFenceVersion: number;
    }
  | { readonly type: "EXTERNAL_SCOPE_HOLD"; readonly externalLatchVersion: number }
  | { readonly type: "TRIGGER_LOCAL_SAFETY_HOLD"; readonly offline: boolean }
  | { readonly type: "ENTER_RECONCILIATION"; readonly reason: string }
  | { readonly type: "COMPLETE_RECONCILIATION"; readonly cleared: boolean }
  | { readonly type: "ENTER_ISOLATED_CORRECTION"; readonly leaseEpoch: number }
  | { readonly type: "EXIT_ISOLATED_CORRECTION" }
  | { readonly type: "FRAME_CONFIRMED_LIFT_VEIL" }
  | {
      readonly type: "END_CALL";
      readonly terminationStatus: ServiceManagerState["terminationStatus"];
      readonly audioDisconnected?: boolean;
    }
  | {
      readonly type: "MARK_TERMINATION_UNCERTAIN";
      readonly message: string;
      readonly audioDisconnected?: boolean;
    }
  | {
      readonly type: "NATIVE_CALL_ENDED";
      readonly requiresServerSettlement: boolean;
      readonly serverSettled: boolean;
      readonly serverUncertain: boolean;
      readonly localAudioDisconnected: boolean;
    }
  | { readonly type: "ADD_OBSERVATION"; readonly observation: FieldObservation }
  | { readonly type: "UPDATE_OBSERVATION_STATUS"; readonly id: string; readonly saveStatus: SaveStatus }
  | { readonly type: "OPEN_MANUAL"; readonly citationId: string }
  | { readonly type: "SET_MANUAL_ZOOM"; readonly zoom: number }
  | { readonly type: "STAGE_PHOTO"; readonly photo: StagedPhotoCapture | null }
  | {
      readonly type: "UPDATE_PHOTO_CONSENT";
      readonly uploadConsent?: boolean;
      readonly modelOptIn?: boolean;
      readonly caption?: string;
      readonly sha256?: string;
      readonly attachmentId?: string;
      readonly isPrivate?: boolean;
      readonly status?: StagedPhotoCapture["status"];
    }
  | {
      readonly type: "SET_REPORT_PREVIEW";
      readonly audience: "shift" | "management";
      readonly previewId: string;
      readonly previewDigest: string;
      readonly renderedBytes: string;
      readonly revision: number;
      readonly grantGeneration?: number;
    }
  | { readonly type: "CONFIRM_REPORT_CONTENT"; readonly audience: "shift" | "management" }
  | {
      readonly type: "RELEASE_REPORT";
      readonly audience: "shift" | "management";
      readonly previewId: string;
      readonly grantGeneration: number;
    }
  | {
      readonly type: "REVOKE_REPORT";
      readonly audience: "shift" | "management";
      readonly revokedAtIso: string;
      readonly grantGeneration?: number;
    }
  | { readonly type: "SET_HISTORY"; readonly history: readonly SessionHistoryItem[] }
  | {
      readonly type: "REOPEN_HISTORY_JOB";
      readonly jobId: string;
      readonly snapshot?: FieldSnapshotFrame;
      readonly terminationStatus?: ServiceManagerState["terminationStatus"];
    }
  | { readonly type: "SET_BANNER"; readonly message: string | null };

function invalidatePreviews(
  state: ServiceManagerState,
  opts?: {
    readonly shiftGrantGeneration?: number;
    readonly managementGrantGeneration?: number;
  },
): Pick<ServiceManagerState, "shiftReport" | "managementReport"> {
  return {
    shiftReport: {
      ...state.shiftReport,
      grantGeneration: opts?.shiftGrantGeneration ?? state.shiftReport.grantGeneration,
      previewId: null,
      previewDigest: null,
      renderedBytes: null,
      confirmed: false,
    },
    managementReport: {
      ...state.managementReport,
      grantGeneration: opts?.managementGrantGeneration ?? state.managementReport.grantGeneration,
      previewId: null,
      previewDigest: null,
      renderedBytes: null,
      confirmed: false,
    },
  };
}

export function isReportDisclosureBlocked(state: ServiceManagerState): boolean {
  return (
    state.reconciliationRequired ||
    state.effectiveHold !== "NONE" ||
    state.leaseState !== "none" ||
    state.unresolvedCorrectionFence
  );
}

export function serviceManagerReducer(
  state: ServiceManagerState,
  action: ServiceManagerAction,
): ServiceManagerState {
  switch (action.type) {
    case "NAVIGATE": {
      // Safety Hold (HAZARD_TERMINAL or SAFETY_CHECK_UNRESOLVED) preempts camera and manual viewer
      if (
        isBlockingSafetyHold(state.effectiveHold) &&
        (action.screen === "camera" || action.screen === "manual")
      ) {
        return {
          ...state,
          screen: "safety_hold",
          stagedPhoto: null,
          statusBanner: "Safety hold active — camera and procedural manuals are suspended.",
        };
      }
      return { ...state, screen: action.screen };
    }

    case "UPDATE_SETTINGS":
      return {
        ...state,
        settings: action.settings,
        endpoint: action.settings.preferredAudioRoute,
      };

    case "SET_PREFLIGHT":
      return { ...state, preflight: action.report };

    case "TAP_CALL": {
      // Double-tap prevention: if an attempt is already connecting or active, return to it.
      if (
        state.activeOperationKey !== null &&
        (state.callPhase === "connecting" ||
          state.callPhase === "connected" ||
          state.callPhase === "reconnecting")
      ) {
        return {
          ...state,
          screen: state.callPhase === "connecting" ? "connecting" : "active",
        };
      }
      return {
        ...state,
        activeOperationKey: action.operationKey,
        callPhase: "connecting",
        audioStatus: "connecting",
        isRinging: false,
        greetingReady: false,
        greetingText: null,
        transcriptTurns: [],
        activeCitations: [],
        lastPhotoAnalysis: null,
        voiceCommandNotice: null,
        sheetStatus: "restoring",
        connectingElapsedSec: 0,
        show15sRecoveryOptions: false,
        mediaConnectedAtMs: null,
        terminationStatus: "unknown",
        playbackStopped: false,
        draftSaveError: null,
        proceduralVeilRaised: true,
        veilReason: "connecting_restoring",
        screen: "connecting",
        statusBanner: null,
      };
    }

    case "CONNECTING_TICK":
      if (state.callPhase !== "connecting") return state;
      return {
        ...state,
        connectingElapsedSec: action.elapsedSec,
        show15sRecoveryOptions: action.elapsedSec >= 15,
      };

    case "RESERVATION_BOUND": {
      const switchedJob = state.jobId !== null && state.jobId !== action.jobId;
      return {
        ...state,
        attemptId: action.attemptId,
        sessionId: action.sessionId,
        jobId: action.jobId,
        siteId: action.siteId,
        assetId: action.assetId,
        ...(switchedJob
          ? {
              observations: [],
              citations: [],
              activeCitationId: null,
              passdownDraft: null,
              lookupStatus: "idle" as const,
              draftSaveError: null,
              playbackStopped: false,
              lastAppliedSeq: 0,
              jobRevision: 0,
              assetEpoch: 0,
              factEpoch: 0,
              shiftReport: createInitialAudience("shift"),
              managementReport: createInitialAudience("management"),
            }
          : {}),
      };
    }

    case "CALL_RINGING":
      return {
        ...state,
        isRinging: true,
        audioStatus: "ringing",
      };

    case "MEDIA_CONNECTED":
      return {
        ...state,
        callPhase: "connected",
        audioStatus: "connected",
        isRinging: false,
        mediaConnectedAtMs: action.connectedAtMs,
        screen:
          isBlockingSafetyHold(state.effectiveHold)
            ? "safety_hold"
            : state.screen === "connecting"
              ? "active"
              : state.screen,
      };

    case "RECEIVE_GREETING_READY": {
      if (
        (action.jobId && state.jobId && action.jobId !== state.jobId) ||
        (action.sessionId && state.sessionId && action.sessionId !== state.sessionId) ||
        (typeof action.assetEpoch === "number" &&
          state.assetEpoch > 0 &&
          action.assetEpoch !== state.assetEpoch)
      ) {
        return state;
      }
      return {
        ...state,
        isRinging: false,
        greetingReady: true,
        greetingText: action.text || state.greetingText,
      };
    }

    case "APPEND_TRANSCRIPT_TURN": {
      if (
        (action.turn.jobId && state.jobId && action.turn.jobId !== state.jobId) ||
        (action.turn.sessionId && state.sessionId && action.turn.sessionId !== state.sessionId) ||
        (typeof action.turn.assetEpoch === "number" &&
          state.assetEpoch > 0 &&
          action.turn.assetEpoch !== state.assetEpoch)
      ) {
        return state;
      }
      const existingIdx = state.transcriptTurns.findIndex((t) => t.turnId === action.turn.turnId);
      const nextTurns =
        existingIdx >= 0
          ? state.transcriptTurns.map((t, i) => (i === existingIdx ? action.turn : t))
          : [...state.transcriptTurns, action.turn];
      const compatibleCitations = filterCompatibleCitations(state, action.turn.citations);
      const nextActiveCitations = mergeDedupeCitations(
        state.activeCitations,
        compatibleCitations,
      );
      return {
        ...state,
        transcriptTurns: nextTurns,
        activeCitations: nextActiveCitations,
        citations: mergeDedupeCitations(state.citations, compatibleCitations),
      };
    }

    case "RECEIVE_PHOTO_ANALYSIS": {
      if (
        (action.analysis.jobId && state.jobId && action.analysis.jobId !== state.jobId) ||
        (action.analysis.sessionId &&
          state.sessionId &&
          action.analysis.sessionId !== state.sessionId) ||
        (typeof action.analysis.assetEpoch === "number" &&
          state.assetEpoch > 0 &&
          action.analysis.assetEpoch !== state.assetEpoch)
      ) {
        return state;
      }
      if (action.analysis.conflict === true || action.analysis.reconciliationRequired === true) {
        return state;
      }
      const activeFamily = getActiveEquipmentFamily(state);
      const incomingModelFamily = canonicalEquipmentFamily(action.analysis.model);
      if (activeFamily && incomingModelFamily && incomingModelFamily !== activeFamily) {
        // Never accept or merge conflicting-equipment photo analysis into an active job.
        return state;
      }
      const compatibleCitations = filterCompatibleCitations(state, action.analysis.citations);
      if (
        action.analysis.citations.length > 0 &&
        compatibleCitations.length !== action.analysis.citations.length
      ) {
        // Incoming photo analysis carried incompatible equipment or stale-epoch citations -> reject.
        return state;
      }
      const nextActiveCitations = mergeDedupeCitations(
        state.activeCitations,
        compatibleCitations,
      );
      return {
        ...state,
        lastPhotoAnalysis: action.analysis,
        activeCitations: nextActiveCitations,
        citations: mergeDedupeCitations(state.citations, compatibleCitations),
      };
    }

    case "RECEIVE_VOICE_COMMAND": {
      if (
        (action.notice.jobId && state.jobId && action.notice.jobId !== state.jobId) ||
        (action.notice.sessionId &&
          state.sessionId &&
          action.notice.sessionId !== state.sessionId) ||
        (typeof action.notice.assetEpoch === "number" &&
          state.assetEpoch > 0 &&
          action.notice.assetEpoch !== state.assetEpoch)
      ) {
        return state;
      }
      const nextEndpoint =
        action.notice.command === "set_audio_route" && action.notice.route
          ? action.notice.route
          : state.endpoint;
      return {
        ...state,
        endpoint: nextEndpoint,
        voiceCommandNotice: action.notice,
      };
    }

    case "CONNECT_FAILED":
      if (action.keepSheetLive) {
        // Real HTTP/WS Field Sheet is live against local fixture backend,
        // while VoIP audio is honestly unavailable (no Twilio SDK packaged).
        return {
          ...state,
          callPhase: "idle",
          audioStatus: "unavailable_no_sdk",
          isRinging: false,
          greetingReady: false,
          mediaConnectedAtMs: null,
          connectingElapsedSec: 0,
          show15sRecoveryOptions: false,
          transportNotice: action.reason,
          statusBanner: action.reason,
          screen: isBlockingSafetyHold(state.effectiveHold)
            ? "safety_hold"
            : state.screen === "connecting"
              ? "field_sheet"
              : state.screen,
        };
      }
      return {
        ...state,
        activeOperationKey: null,
        callPhase: "idle",
        audioStatus: "disconnected",
        isRinging: false,
        greetingReady: false,
        sheetStatus: "disconnected",
        connectingElapsedSec: 0,
        show15sRecoveryOptions: false,
        mediaConnectedAtMs: null,
        transportNotice: action.reason,
        statusBanner: action.reason,
        screen: isBlockingSafetyHold(state.effectiveHold) ? "safety_hold" : "home",
      };

    case "SET_MIC_PERMISSION":
      return { ...state, micPermission: action.state };

    case "SET_TRANSPORT_NOTICE":
      return { ...state, transportNotice: action.notice };

    case "CANCEL_ATTEMPT":
      return {
        ...state,
        activeOperationKey: null,
        attemptId: null,
        callPhase: "idle",
        audioStatus: "disconnected",
        isRinging: false,
        greetingReady: false,
        greetingText: null,
        sheetStatus: "disconnected",
        connectingElapsedSec: 0,
        show15sRecoveryOptions: false,
        mediaConnectedAtMs: null,
        terminationStatus: "settled",
        screen: "home",
        statusBanner: "Call attempt canceled before connection.",
      };

    case "SET_MUTED":
      return { ...state, muted: action.muted };

    case "STOP_PLAYBACK":
      if (action.jobId && state.jobId && action.jobId !== state.jobId) return state;
      return {
        ...state,
        playbackStopped: true,
        statusBanner:
          "Playback stopped — audio will remain muted (including after reconnect) until a new call.",
      };

    case "SET_PASSDOWN_DRAFT_SAVING":
      if (action.jobId && state.jobId && action.jobId !== state.jobId) return state;
      if (!state.passdownDraft) return state;
      return {
        ...state,
        draftSaveError: null,
        passdownDraft: {
          ...state.passdownDraft,
          status: "saving",
        },
      };

    case "PASSDOWN_DRAFT_SAVED":
      if (action.jobId && state.jobId && action.jobId !== state.jobId) return state;
      if (!state.passdownDraft) return state;
      if (
        state.passdownDraft.draftRevision !== action.draftRevision ||
        state.passdownDraft.draftDigest !== action.draftDigest
      ) {
        return state;
      }
      return {
        ...state,
        draftSaveError: null,
        passdownDraft: {
          ...state.passdownDraft,
          status: "saved",
          saved: true,
          priorApprovalInvalidated: false,
          savedObsId: action.obsId,
          savedAt: new Date().toISOString(),
        },
        statusBanner: `Passdown draft Rev ${action.draftRevision} saved once (${action.obsId}).`,
      };

    case "PASSDOWN_DRAFT_SAVE_ERROR":
      if (action.jobId && state.jobId && action.jobId !== state.jobId) return state;
      return {
        ...state,
        draftSaveError: action.message,
        passdownDraft: state.passdownDraft
          ? {
              ...state.passdownDraft,
              status: state.passdownDraft.saved ? "saved" : "unsaved",
            }
          : null,
        statusBanner: action.message,
      };

    case "SET_ENDPOINT":
      return { ...state, endpoint: action.endpoint };

    case "HEADSET_LOST":
      return {
        ...state,
        audioStatus: "suspended_headset_loss",
        proceduralVeilRaised: true,
        veilReason: "headset_lost_media_suspended",
        statusBanner:
          "Bluetooth headset disconnected — audio suspended to protect privacy. Reconnect headset or tap Speaker.",
      };

    case "SHEET_STATUS": {
      const nextVeil = action.status !== "live" ? true : state.proceduralVeilRaised;
      const nextScreen =
        action.status === "reconnecting" && state.callPhase === "connected"
          ? "reconnecting"
          : state.screen;
      return {
        ...state,
        sheetStatus: action.status,
        proceduralVeilRaised: nextVeil,
        veilReason: action.status !== "live" ? `sheet_${action.status}` : state.veilReason,
        screen: nextScreen,
      };
    }

    case "AUDIO_STATUS":
      return {
        ...state,
        audioStatus: action.status,
        callPhase: action.status === "reconnecting" ? "reconnecting" : state.callPhase,
        screen:
          action.status === "reconnecting" && state.effectiveHold !== "HAZARD_TERMINAL"
            ? "reconnecting"
            : state.screen,
      };

    case "APPLY_FIELD_FRAME": {
      const f = action.frame;
      // Ignore stale frames belonging to a previous/different job once a job is active
      if (state.jobId && f.job && f.job !== state.jobId) {
        return state;
      }
      // Fail closed on missing/unknown lease_state or unresolved_correction_fence
      if (
        !isValidLeaseState(f.lease_state) ||
        typeof f.unresolved_correction_fence !== "boolean"
      ) {
        return {
          ...state,
          proceduralVeilRaised: true,
          veilReason: "malformed_frame_fail_closed",
          sheetStatus: "stale",
          unresolvedCorrectionFence: true,
          ...invalidatePreviews(state),
        };
      }

      // Reject duplicate or stale seq (unless blocking safety hold on effective_hold or job_hold)
      if (
        f.seq <= state.lastAppliedSeq &&
        !isBlockingSafetyHold(f.effective_hold) &&
        !isBlockingSafetyHold(f.job_hold)
      ) {
        return state;
      }

      // Monotonic job_hold; latched_external_hold converges strictly by highest external_latch_version
      const nextJobHold = maxHold(state.jobHold, f.job_hold);
      const nextExternalLatchVersion = Math.max(
        state.externalLatchVersion,
        f.external_latch_version,
      );
      const nextLatchedExternalHold =
        f.external_latch_version >= state.externalLatchVersion
          ? normalizeHoldTier(f.latched_external_hold)
          : state.latchedExternalHold;

      const nextEffectiveHold = maxHold(
        maxHold(nextJobHold, nextLatchedExternalHold),
        f.effective_hold,
      );

      const candidateIds = f.open_correction_candidate_ids ?? [];
      const nextUnresolvedCorrection =
        f.unresolved_correction_fence || candidateIds.length > 0;
      const nextLeaseState = f.lease_state;

      const assetChanged = f.asset_epoch > state.assetEpoch;
      const factChanged = f.fact_epoch > state.factEpoch;
      const fenceChanged = f.correction_fence_version > state.correctionFenceVersion;
      const leaseChanged = f.lease_epoch > state.leaseEpoch;
      const holdEscalated =
        holdRank(nextEffectiveHold) > holdRank(state.effectiveHold) ||
        f.safety_version > state.safetyVersion;

      const mustSuppress =
        nextEffectiveHold !== "NONE" ||
        nextLeaseState !== "none" ||
        nextUnresolvedCorrection ||
        assetChanged ||
        factChanged ||
        fenceChanged ||
        leaseChanged ||
        holdEscalated ||
        state.reconciliationRequired;

      const nextScreen: ServiceManagerScreen =
        isBlockingSafetyHold(nextEffectiveHold) ? "safety_hold" : state.screen;

      const serverShiftGen =
        typeof f.shift_grant_generation === "number"
          ? f.shift_grant_generation
          : state.shiftReport.grantGeneration;
      const serverMgmtGen =
        typeof f.management_grant_generation === "number"
          ? f.management_grant_generation
          : state.managementReport.grantGeneration;
      const genChanged =
        serverShiftGen !== state.shiftReport.grantGeneration ||
        serverMgmtGen !== state.managementReport.grantGeneration;

      const previewReset =
        mustSuppress || f.job_revision !== state.jobRevision || genChanged
          ? invalidatePreviews(state, {
              shiftGrantGeneration: serverShiftGen,
              managementGrantGeneration: serverMgmtGen,
            })
          : { shiftReport: state.shiftReport, managementReport: state.managementReport };

      const nextCitations = f.citations ?? state.citations;
      const nextActiveCitations =
        assetChanged || f.passdown_draft !== undefined
          ? (f.citations ?? [])
          : f.citations
            ? mergeDedupeCitations(state.activeCitations, f.citations)
            : state.activeCitations;
      const activeCitationStillPresent =
        state.activeCitationId !== null &&
        nextCitations.some((c) => c.id === state.activeCitationId);
      const nextPassdownDraft =
        f.passdown_draft !== undefined ? f.passdown_draft : state.passdownDraft;
      const draftRevisionChanged =
        nextPassdownDraft?.draftRevision !== state.passdownDraft?.draftRevision;

      return {
        ...state,
        ...previewReset,
        jobId: f.job,
        siteId: f.site,
        assetId: f.asset_id,
        lastAppliedSeq: Math.max(state.lastAppliedSeq, f.seq),
        jobRevision: Math.max(state.jobRevision, f.job_revision),
        safetyVersion: Math.max(state.safetyVersion, f.safety_version),
        siteHoldVersion: f.site_hold_version,
        assetHoldVersion: f.asset_hold_version,
        externalLatchVersion: nextExternalLatchVersion,
        correctionFenceVersion: Math.max(
          state.correctionFenceVersion,
          f.correction_fence_version,
        ),
        openCorrectionCandidateIds: candidateIds,
        leaseEpoch: Math.max(state.leaseEpoch, f.lease_epoch),
        leaseState: nextLeaseState,
        unresolvedCorrectionFence: nextUnresolvedCorrection,
        jobHold: nextJobHold,
        latchedExternalHold: nextLatchedExternalHold,
        effectiveHold: nextEffectiveHold,
        assetEpoch: Math.max(state.assetEpoch, f.asset_epoch),
        factEpoch: Math.max(state.factEpoch, f.fact_epoch),
        sheetStatus: "live",
        playbackStopped: state.playbackStopped || f.playback_stopped === true,
        proceduralVeilRaised: mustSuppress ? true : state.proceduralVeilRaised,
        veilReason:
          nextEffectiveHold !== "NONE"
            ? "safety_hold_active"
            : nextLeaseState !== "none"
              ? `lease_${nextLeaseState}`
              : nextUnresolvedCorrection
                ? "correction_fence_active"
                : assetChanged
                  ? "asset_epoch_changed"
                  : factChanged
                    ? "fact_epoch_changed"
                    : state.veilReason,
        stagedPhoto: isBlockingSafetyHold(nextEffectiveHold) ? null : state.stagedPhoto,
        activeCitationId: assetChanged || !activeCitationStillPresent ? null : state.activeCitationId,
        observations: f.observations ?? state.observations,
        citations: nextCitations,
        activeCitations: nextActiveCitations,
        passdownDraft: nextPassdownDraft,
        lookupStatus: f.lookup_status ?? state.lookupStatus,
        draftSaveError: draftRevisionChanged ? null : state.draftSaveError,
        screen: nextScreen,
      };
    }

    case "SPOKEN_CORRECTION_DETECTED": {
      const nextCandidates = state.openCorrectionCandidateIds.includes(action.candidateId)
        ? state.openCorrectionCandidateIds
        : [...state.openCorrectionCandidateIds, action.candidateId];
      return {
        ...state,
        ...invalidatePreviews(state),
        openCorrectionCandidateIds: nextCandidates,
        correctionFenceVersion: Math.max(
          state.correctionFenceVersion,
          action.correctionFenceVersion,
        ),
        unresolvedCorrectionFence: true,
        proceduralVeilRaised: true,
        veilReason: "spoken_correction_detected",
        isolatedSurface: state.reconciliationRequired
          ? state.isolatedSurface
          : "isolated_correction",
        statusBanner:
          "Spoken equipment or measurement correction detected — procedural guidance paused until verified.",
      };
    }

    case "EXTERNAL_SCOPE_HOLD":
      return {
        ...state,
        ...invalidatePreviews(state),
        externalLatchVersion: Math.max(state.externalLatchVersion, action.externalLatchVersion),
        latchedExternalHold: "HAZARD_TERMINAL",
        effectiveHold: "HAZARD_TERMINAL",
        proceduralVeilRaised: true,
        veilReason: "external_scope_hold",
        stagedPhoto: null,
        screen: "safety_hold",
        statusBanner:
          "Site/asset safety hold latched — procedural guidance and manuals are frozen.",
      };

    case "TRIGGER_LOCAL_SAFETY_HOLD":
      return {
        ...state,
        ...invalidatePreviews(state),
        jobHold: "HAZARD_TERMINAL",
        effectiveHold: "HAZARD_TERMINAL",
        proceduralVeilRaised: true,
        veilReason: "local_safety_escalation",
        stagedPhoto: null,
        screen: "safety_hold",
        unnotifiedPeerWarning: action.offline
          ? "Offline safety escalation: other devices and other active jobs on this asset or site cannot be notified while offline. Immediately notify site radio or call Plant Control."
          : null,
      };

    case "ENTER_RECONCILIATION":
      return {
        ...state,
        ...invalidatePreviews(state),
        reconciliationRequired: true,
        proceduralVeilRaised: true,
        veilReason: action.reason,
        isolatedSurface: "recovery_reconciliation",
      };

    case "COMPLETE_RECONCILIATION":
      if (!action.cleared) {
        return {
          ...state,
          reconciliationRequired: true,
          proceduralVeilRaised: true,
          isolatedSurface: "recovery_reconciliation",
          statusBanner:
            "A newer local safety event occurred during reconciliation — complete reconciliation again.",
        };
      }
      return {
        ...state,
        reconciliationRequired: false,
        isolatedSurface: "none",
        statusBanner: "Reconciliation recorded.",
      };

    case "ENTER_ISOLATED_CORRECTION":
      return {
        ...state,
        ...invalidatePreviews(state),
        leaseEpoch: Math.max(state.leaseEpoch, action.leaseEpoch),
        leaseState: "lease_active",
        proceduralVeilRaised: true,
        veilReason: "lease_active_correction",
        isolatedSurface: "isolated_correction",
      };

    case "EXIT_ISOLATED_CORRECTION":
      return {
        ...state,
        isolatedSurface: "none",
      };

    case "FRAME_CONFIRMED_LIFT_VEIL": {
      if (
        state.effectiveHold !== "NONE" ||
        state.leaseState !== "none" ||
        state.unresolvedCorrectionFence ||
        state.reconciliationRequired ||
        state.sheetStatus !== "live"
      ) {
        return { ...state, proceduralVeilRaised: true };
      }
      return {
        ...state,
        proceduralVeilRaised: false,
        veilReason: null,
      };
    }

    case "END_CALL":
      return {
        ...state,
        activeOperationKey: null,
        callPhase: action.audioDisconnected === false ? state.callPhase : "completed",
        audioStatus: action.audioDisconnected === false ? state.audioStatus : "disconnected",
        isRinging: false,
        greetingReady: false,
        terminationStatus: action.terminationStatus,
        screen: action.audioDisconnected === false ? state.screen : "completed",
        // Keep veil raised for procedural guidance; non-procedural post-call surface remains accessible
        proceduralVeilRaised: true,
        veilReason:
          action.audioDisconnected === false
            ? "termination_uncertain"
            : "call_ended_non_procedural_only",
      };

    case "MARK_TERMINATION_UNCERTAIN":
      return {
        ...state,
        terminationStatus: "uncertain",
        audioStatus: action.audioDisconnected ? "disconnected" : state.audioStatus,
        callPhase: action.audioDisconnected ? "completed" : state.callPhase,
        proceduralVeilRaised: true,
        veilReason: "termination_uncertain",
        statusBanner: action.message,
      };

    case "NATIVE_CALL_ENDED": {
      const nextTerminationStatus: ServiceManagerState["terminationStatus"] =
        state.terminationStatus === "uncertain" ||
        action.serverUncertain ||
        !action.localAudioDisconnected
          ? "uncertain"
          : action.requiresServerSettlement && !action.serverSettled
            ? "ending"
            : "settled";
      const nextCallPhase: ServiceManagerState["callPhase"] = !action.localAudioDisconnected
        ? state.callPhase
        : nextTerminationStatus === "ending"
          ? "ending"
          : "completed";
      const keepCurrentScreen =
        !action.localAudioDisconnected ||
        state.screen === "history" ||
        state.screen === "field_sheet" ||
        state.screen === "review";
      return {
        ...state,
        activeOperationKey: null,
        callPhase: nextCallPhase,
        audioStatus: action.localAudioDisconnected ? "disconnected" : state.audioStatus,
        terminationStatus: nextTerminationStatus,
        screen: keepCurrentScreen ? state.screen : "completed",
        proceduralVeilRaised: true,
        veilReason:
          nextTerminationStatus === "uncertain"
            ? "termination_uncertain"
            : "call_ended_non_procedural_only",
      };
    }

    case "ADD_OBSERVATION":
      return {
        ...state,
        observations: [action.observation, ...state.observations],
      };

    case "UPDATE_OBSERVATION_STATUS":
      return {
        ...state,
        observations: state.observations.map((o) =>
          o.id === action.id ? { ...o, saveStatus: action.saveStatus } : o,
        ),
      };

    case "OPEN_MANUAL":
      if (isBlockingSafetyHold(state.effectiveHold)) {
        return { ...state, screen: "safety_hold" };
      }
      return {
        ...state,
        activeCitationId: action.citationId,
        manualZoom: 1,
        screen: "manual",
      };

    case "SET_MANUAL_ZOOM":
      return {
        ...state,
        manualZoom: Math.min(2.0, Math.max(0.75, Number(action.zoom.toFixed(2)))),
      };

    case "STAGE_PHOTO":
      if (isBlockingSafetyHold(state.effectiveHold)) {
        return { ...state, stagedPhoto: null, screen: "safety_hold" };
      }
      return { ...state, stagedPhoto: action.photo };

    case "UPDATE_PHOTO_CONSENT":
      if (!state.stagedPhoto) return state;
      return {
        ...state,
        stagedPhoto: {
          ...state.stagedPhoto,
          uploadConsent: action.uploadConsent ?? state.stagedPhoto.uploadConsent,
          modelOptIn: action.modelOptIn ?? state.stagedPhoto.modelOptIn,
          caption: action.caption ?? state.stagedPhoto.caption,
          sha256: action.sha256 ?? state.stagedPhoto.sha256,
          attachmentId: action.attachmentId ?? state.stagedPhoto.attachmentId,
          isPrivate: action.isPrivate ?? state.stagedPhoto.isPrivate,
          status: action.status ?? state.stagedPhoto.status,
        },
      };

    case "SET_REPORT_PREVIEW": {
      if (isReportDisclosureBlocked(state)) {
        return {
          ...state,
          statusBanner:
            "Report preview blocked while a safety hold, correction fence, lease, or recovery reconciliation is active.",
        };
      }
      const key = action.audience === "shift" ? "shiftReport" : "managementReport";
      return {
        ...state,
        [key]: {
          ...state[key],
          grantGeneration: action.grantGeneration ?? state[key].grantGeneration,
          previewId: action.previewId,
          previewDigest: action.previewDigest,
          renderedBytes: action.renderedBytes,
          revision: action.revision,
          confirmed: false,
        },
      };
    }

    case "CONFIRM_REPORT_CONTENT": {
      if (isReportDisclosureBlocked(state)) return state;
      const key = action.audience === "shift" ? "shiftReport" : "managementReport";
      if (!state[key].previewId) return state;
      return {
        ...state,
        [key]: { ...state[key], confirmed: true },
      };
    }

    case "RELEASE_REPORT": {
      if (isReportDisclosureBlocked(state)) return state;
      const key = action.audience === "shift" ? "shiftReport" : "managementReport";
      const target = state[key];
      // Strict CAS on previewId + grantGeneration + confirmed
      if (
        !target.confirmed ||
        target.previewId !== action.previewId ||
        target.grantGeneration !== action.grantGeneration
      ) {
        return {
          ...state,
          statusBanner: "Stale report preview or revoked grant — generate a fresh preview first.",
        };
      }
      return {
        ...state,
        [key]: { ...target, released: true, revokedAtIso: null },
      };
    }

    case "REVOKE_REPORT": {
      const key = action.audience === "shift" ? "shiftReport" : "managementReport";
      const target = state[key];
      return {
        ...state,
        [key]: {
          ...target,
          grantGeneration: action.grantGeneration ?? target.grantGeneration + 1,
          previewId: null,
          previewDigest: null,
          renderedBytes: null,
          confirmed: false,
          released: false,
          revokedAtIso: action.revokedAtIso,
        },
      };
    }

    case "SET_HISTORY":
      return { ...state, history: action.history };

    case "REOPEN_HISTORY_JOB": {
      // Explicit reopen of a job with fresh authorization and ZERO automatic call.
      // Always reset ALL job-scoped fields so nothing from a previous job can bleed
      // into the newly opened job, while conservatively preserving any unresolved
      // blocking safety hold or uncertain termination status.
      const nextTerminationStatus: ServiceManagerState["terminationStatus"] =
        action.terminationStatus ??
        (state.terminationStatus === "uncertain" ? "uncertain" : "settled");
      if (!action.snapshot) {
        const preserveBlockingHold = isBlockingSafetyHold(state.effectiveHold);
        const nextJobHold: HoldTier = preserveBlockingHold ? state.jobHold : "NONE";
        const nextLatched: HoldTier = preserveBlockingHold ? state.latchedExternalHold : "NONE";
        const nextEffective: HoldTier = preserveBlockingHold ? state.effectiveHold : "NONE";
        return {
          ...state,
          jobId: action.jobId,
          attemptId: null,
          sessionId: null,
          siteId: null,
          assetId: null,
          callPhase: "idle",
          connectingElapsedSec: 0,
          show15sRecoveryOptions: false,
          mediaConnectedAtMs: null,
          terminationStatus: nextTerminationStatus,
          audioStatus: "disconnected",
          muted: false,
          activeOperationKey: null,
          sheetStatus: "restoring",
          lastAppliedSeq: 0,
          jobRevision: 0,
          safetyVersion: 0,
          siteHoldVersion: 0,
          assetHoldVersion: 0,
          externalLatchVersion: 0,
          correctionFenceVersion: 0,
          openCorrectionCandidateIds: [],
          leaseEpoch: 0,
          leaseState: "none",
          unresolvedCorrectionFence: false,
          jobHold: nextJobHold,
          latchedExternalHold: nextLatched,
          effectiveHold: nextEffective,
          assetEpoch: 0,
          factEpoch: 0,
          proceduralVeilRaised: true,
          veilReason: preserveBlockingHold ? "safety_hold_active" : "reopen_restoring",
          isolatedSurface: "none",
          observations: [],
          citations: [],
          activeCitations: [],
          transcriptTurns: [],
          lastPhotoAnalysis: null,
          voiceCommandNotice: null,
          activeCitationId: null,
          passdownDraft: null,
          lookupStatus: "idle",
          draftSaveError: null,
          playbackStopped: false,
          stagedPhoto: null,
          shiftReport: createInitialAudience("shift"),
          managementReport: createInitialAudience("management"),
          screen: "field_sheet",
          statusBanner: `Restoring job ${action.jobId} for review (no call started).`,
        };
      }

      const f = action.snapshot;
      if (f.job && f.job !== action.jobId) {
        return {
          ...state,
          statusBanner: `Ignored mismatched snapshot for job ${f.job} while opening ${action.jobId}.`,
        };
      }
      const nextJobHold = normalizeHoldTier(f.job_hold);
      const nextLatched = normalizeHoldTier(f.latched_external_hold);
      const nextEffective = maxHold(maxHold(nextJobHold, nextLatched), f.effective_hold);
      const nextLeaseState: LeaseState = isValidLeaseState(f.lease_state)
        ? f.lease_state
        : "none";
      const nextUnresolvedCorrection =
        f.unresolved_correction_fence === true ||
        (f.open_correction_candidate_ids?.length ?? 0) > 0;
      const safeToView =
        !isBlockingSafetyHold(nextEffective) &&
        !nextUnresolvedCorrection &&
        nextLeaseState === "none" &&
        !state.reconciliationRequired;

      return {
        ...state,
        jobId: f.job || action.jobId,
        attemptId: null,
        sessionId: f.session || null,
        siteId: f.site || null,
        assetId: f.asset_id || null,
        callPhase: "idle",
        connectingElapsedSec: 0,
        show15sRecoveryOptions: false,
        mediaConnectedAtMs: null,
        terminationStatus: nextTerminationStatus,
        audioStatus: "disconnected",
        muted: false,
        activeOperationKey: null,
        sheetStatus: "live",
        lastAppliedSeq: f.seq,
        jobRevision: f.job_revision,
        safetyVersion: f.safety_version,
        siteHoldVersion: f.site_hold_version,
        assetHoldVersion: f.asset_hold_version,
        externalLatchVersion: f.external_latch_version,
        correctionFenceVersion: f.correction_fence_version,
        openCorrectionCandidateIds: [...(f.open_correction_candidate_ids ?? [])],
        leaseEpoch: f.lease_epoch,
        leaseState: nextLeaseState,
        unresolvedCorrectionFence: nextUnresolvedCorrection,
        jobHold: nextJobHold,
        latchedExternalHold: nextLatched,
        effectiveHold: nextEffective,
        assetEpoch: f.asset_epoch,
        factEpoch: f.fact_epoch,
        observations: f.observations ?? [],
        citations: f.citations ?? [],
        activeCitations: f.citations ?? [],
        transcriptTurns: [],
        lastPhotoAnalysis: null,
        voiceCommandNotice: null,
        passdownDraft: f.passdown_draft ?? null,
        lookupStatus: f.lookup_status ?? "idle",
        draftSaveError: null,
        playbackStopped: f.playback_stopped === true,
        activeCitationId: null,
        stagedPhoto: null,
        shiftReport: {
          ...createInitialAudience("shift"),
          grantGeneration: f.shift_grant_generation ?? 1,
        },
        managementReport: {
          ...createInitialAudience("management"),
          grantGeneration: f.management_grant_generation ?? 1,
        },
        proceduralVeilRaised: !safeToView,
        veilReason: safeToView
          ? null
          : isBlockingSafetyHold(nextEffective)
            ? "safety_hold_active"
            : nextUnresolvedCorrection
              ? "correction_fence_active"
              : "reopen_review_fenced",
        isolatedSurface: nextUnresolvedCorrection
          ? "isolated_correction"
          : state.reconciliationRequired
            ? "recovery_reconciliation"
            : "none",
        screen: isBlockingSafetyHold(nextEffective) ? "safety_hold" : "field_sheet",
        statusBanner: `Opened job ${f.job || action.jobId} for review (no call started).`,
      };
    }

    case "SET_BANNER":
      return { ...state, statusBanner: action.message };
  }
}
