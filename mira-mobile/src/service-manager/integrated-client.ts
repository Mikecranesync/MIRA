/**
 * Real HTTP + WebSocket client for the Integrated One-Touch Service Manager
 * backend (PR #6607: `/api/voice/*` + `/integrated/field`).
 *
 * Strictly honors ADR-0034 & ADR-0041:
 * - Uses JSON REST + dedicated WebSocket `/integrated/field` (NEVER window.fetch SSE).
 * - Authenticates `/integrated/field` via first-frame single-use `ws_ticket` (ZERO query params).
 * - Normalizes `#6607` snake_case wire payloads (observations, citations, HoldTier including
 *   `SAFETY_CHECK_UNRESOLVED`, ISO VoiceGrant expiry, settings enums, and flat hex
 *   `mediaBoundaryProof`) into canonical mobile types.
 * - Synthetic local-fixture device signing is STRICTLY restricted to loopback origins
 *   (`127.0.0.1` / `localhost`) and never sent to remote production/staging hosts.
 */

import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import type { AccountScope, AudioEndpoint, HoldTier, VoiceGrant } from "../plugins/service-manager-voice";
import {
  hmacSha256BytesHex,
  sha256Bytes,
  sha256Hex,
  type StorageBackend,
} from "./local-storage";
import type { ServiceManagerSettings } from "./settings";
import {
  normalizeHoldTier,
  type FieldObservation,
  type FieldSnapshotFrame,
  type ManualCitation,
  type PassdownDraftState,
  type PassdownLookupStatus,
  type PhotoAnalysisResult,
  type SessionHistoryItem,
  type TranscriptTurn,
  type VoiceCommandNotice,
} from "./state-machine";

export const KEY_LOCAL_FIXTURE_BASE_URL = "osm.local_fixture_base_url.v1";
export const KEY_DEVICE_IDENTITY = "osm.device_identity.v1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const LOCAL_FIXTURE_DEVICE_SEED_LABEL = "mira-osm-local-fixture-device-v1";
const COOKIE_JAR_PREF_KEY = "flm.cookiejar.v1";
const HEX64_RE = /^[0-9a-f]{64}$/;
const textEncoder = new TextEncoder();

export interface PersistedDeviceIdentity {
  readonly deviceId: string;
  readonly deviceSecretHex: string;
  readonly enrolledScopes?: readonly string[];
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function generateRandomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < length; i += 1) {
      buf[i] = Math.floor(Math.random() * 256);
    }
  }
  return buf;
}

export function loadOrCreateDeviceIdentity(
  backend?: StorageBackend,
): PersistedDeviceIdentity {
  if (backend) {
    try {
      const raw = backend.getItem(KEY_DEVICE_IDENTITY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedDeviceIdentity>;
        if (
          typeof parsed.deviceId === "string" &&
          parsed.deviceId.trim().length >= 4 &&
          typeof parsed.deviceSecretHex === "string" &&
          HEX64_RE.test(parsed.deviceSecretHex.trim().toLowerCase())
        ) {
          return {
            deviceId: parsed.deviceId.trim(),
            deviceSecretHex: parsed.deviceSecretHex.trim().toLowerCase(),
            enrolledScopes: Array.isArray(parsed.enrolledScopes)
              ? parsed.enrolledScopes.filter((s): s is string => typeof s === "string")
              : [],
          };
        }
      }
    } catch {
      // Regenerate below if storage is unreadable/corrupt
    }
  }

  const created: PersistedDeviceIdentity = {
    deviceId: `osm_dev_${bytesToHex(generateRandomBytes(8))}`,
    deviceSecretHex: bytesToHex(generateRandomBytes(32)),
    enrolledScopes: [],
  };
  if (backend) {
    try {
      backend.setItem(KEY_DEVICE_IDENTITY, JSON.stringify(created));
    } catch {
      // Proceed in-memory if storage quota/write fails
    }
  }
  return created;
}

export function signDeviceRequest(opts: {
  readonly deviceSecretHex: string;
  readonly method: string;
  readonly path: string;
  readonly nonce: string;
  readonly rawBody: string;
}): string {
  const bodyHash = sha256Hex(opts.rawBody);
  const payload = `${opts.method.toUpperCase()}|${opts.path}|${opts.nonce}|${bodyHash}`;
  return hmacSha256BytesHex(
    hexToBytes(opts.deviceSecretHex),
    textEncoder.encode(payload),
  );
}

async function loadNativeCookieHeader(): Promise<string> {
  try {
    const { value } = await Preferences.get({ key: COOKIE_JAR_PREF_KEY });
    if (!value) return "";
    const parsed = JSON.parse(value) as Record<string, string>;
    return Object.entries(parsed)
      .filter(([k, v]) => Boolean(k) && typeof v === "string")
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  } catch {
    return "";
  }
}

export interface LocalFixtureIdentity {
  readonly tenantId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly siteId: string;
  readonly roles: string;
  readonly entitled: boolean;
}

export const DEFAULT_LOCAL_FIXTURE_IDENTITY: LocalFixtureIdentity = {
  tenantId: "tenant-local-demo",
  userId: "tech-local-demo",
  deviceId: "pixel-local-fixture-01",
  siteId: "site-default",
  roles: "technician,supervisor,admin",
  entitled: true,
};

/**
 * Validates that a local `$0` fixture base URL targets loopback (`127.0.0.1` or `localhost`)
 * with HTTP/HTTPS and no embedded credentials, query string, or fragment.
 */
export function normalizeLoopbackFixtureBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (parsed.username || parsed.password) return null;
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function loadLocalFixtureBaseUrl(backend: StorageBackend): string | null {
  try {
    const stored = backend.getItem(KEY_LOCAL_FIXTURE_BASE_URL);
    const normalized = normalizeLoopbackFixtureBaseUrl(stored);
    if (normalized) return normalized;
  } catch {
    // Fall through to build env
  }
  const envVal = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_OSM_LOCAL_FIXTURE_URL;
  return normalizeLoopbackFixtureBaseUrl(envVal);
}

export function saveLocalFixtureBaseUrl(
  backend: StorageBackend,
  rawUrl: string | null,
): { readonly ok: boolean; readonly normalized: string | null } {
  if (!rawUrl || !rawUrl.trim()) {
    try {
      backend.removeItem(KEY_LOCAL_FIXTURE_BASE_URL);
      return { ok: true, normalized: null };
    } catch {
      return { ok: false, normalized: null };
    }
  }
  const normalized = normalizeLoopbackFixtureBaseUrl(rawUrl);
  if (!normalized) {
    return { ok: false, normalized: null };
  }
  try {
    backend.setItem(KEY_LOCAL_FIXTURE_BASE_URL, normalized);
    return { ok: true, normalized };
  } catch {
    return { ok: false, normalized: null };
  }
}

export function deriveLocalFixtureDeviceKeyBytes(): Uint8Array {
  return sha256Bytes(textEncoder.encode(LOCAL_FIXTURE_DEVICE_SEED_LABEL));
}

export function signLocalFixtureRequest(opts: {
  readonly method: string;
  readonly path: string;
  readonly nonce: string;
  readonly rawBody: string;
}): string {
  const bodyHash = sha256Hex(opts.rawBody);
  const payload = `${opts.method.toUpperCase()}|${opts.path}|${opts.nonce}|${bodyHash}`;
  return hmacSha256BytesHex(
    deriveLocalFixtureDeviceKeyBytes(),
    textEncoder.encode(payload),
  );
}

export class IntegratedApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message || `${code} (${status})`);
    this.name = "IntegratedApiError";
    this.status = status;
    this.code = code;
  }
}

export interface CreateSessionResponse {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly jobId: string;
  readonly siteId: string;
  readonly assetId: string;
  readonly status: string;
  readonly grant: VoiceGrant | null;
  readonly wsTicket: string | null;
  readonly reservedMicroUsd: number;
  readonly replay: boolean;
}

export interface SessionStatusResponse {
  readonly sessionId: string;
  readonly attemptId: string;
  readonly jobId: string;
  readonly status: string;
  readonly mediaStatus: string;
  readonly bindingStatus: string;
  readonly settlementState: string;
}

export interface BackendSettingsBundle {
  readonly settings: ServiceManagerSettings;
  readonly etag: string;
  readonly integratedVoiceEnabled: boolean;
}

export interface ReportPreviewResponse {
  readonly previewId: string;
  readonly previewDigest: string;
  readonly renderedBytes: string;
  readonly revision: number;
  readonly grantGeneration: number;
}

export interface ExtractedPhotoMetadata {
  readonly vendor?: string;
  readonly model?: string;
  readonly faultCode?: string;
}

export interface UploadAttachmentResponse {
  readonly attachmentId: string;
  readonly jobId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly isPrivate: boolean;
  readonly extracted?: ExtractedPhotoMetadata | null;
  readonly citations?: readonly ManualCitation[];
  readonly assetEpoch?: number;
  readonly equipmentConflict?: boolean;
  readonly reconciliationRequired?: boolean;
}

export interface ReserveLeaseResponse {
  readonly leaseState: string;
  readonly leaseEpoch: number;
  readonly reservationEpoch: number;
}

export interface SheetAckGrantedEvent {
  readonly renewalSeq: number;
  readonly readinessGeneration: number;
  readonly grantedAudioTtlMs: number;
  readonly grantedDisplayTtlMs: number;
  readonly serverLeaseExpiresAtMs: number;
  readonly mediaBoundaryProof: string;
}

export interface GreetingReadyEvent {
  readonly sessionId: string;
  readonly jobId: string;
  readonly assetEpoch?: number;
  readonly text: string;
  readonly ts: string;
}

export interface FieldSocketHandlers {
  readonly onOpen?: () => void;
  readonly onSnapshot: (frame: FieldSnapshotFrame) => void;
  readonly onSheetAckGranted?: (event: SheetAckGrantedEvent) => void;
  readonly onSheetAckRejected?: (code: string) => void;
  readonly onExternalScopeHold?: (externalLatchVersion: number) => void;
  readonly onSpokenCorrectionDetected?: (candidateId: string, correctionFenceVersion: number) => void;
  readonly onGreetingReady?: (event: GreetingReadyEvent) => void;
  readonly onTranscript?: (turn: TranscriptTurn) => void;
  readonly onVoiceCommand?: (notice: VoiceCommandNotice) => void;
  readonly onPhotoAnalysis?: (analysis: PhotoAnalysisResult) => void;
  readonly onClose?: (code: number, reason: string) => void;
  readonly onError?: (reason: string) => void;
}

export interface FieldSocketHandle {
  sendSheetAck(payload: Record<string, unknown>): void;
  requestSnapshot(): void;
  sendPing(): void;
  close(): void;
}

export interface IntegratedServiceManagerClient {
  readonly baseUrl: string;
  readonly isLocalFixture: boolean;
  getSettings(): Promise<BackendSettingsBundle>;
  putSettings(
    settings: ServiceManagerSettings,
    ifMatch: string,
  ): Promise<{ readonly etag: string }>;
  createSession(opts: {
    readonly operationKey: string;
    readonly jobId?: string | null;
    readonly siteId?: string | null;
    readonly assetId?: string | null;
    readonly capabilityVersion?: number;
  }): Promise<CreateSessionResponse>;
  getSession(sessionId: string): Promise<SessionStatusResponse>;
  cancelAttempt(operationKey: string, reason?: string): Promise<{ readonly canceled: boolean }>;
  endSession(sessionId: string): Promise<{ readonly status: string }>;
  issueTicket(sessionId: string): Promise<{ readonly wsTicket: string }>;
  listJobs(): Promise<readonly SessionHistoryItem[]>;
  getJob?(jobId: string): Promise<FieldSnapshotFrame>;
  escalateHold(
    jobId: string,
    opts: {
      readonly escalationSeq: number;
      readonly holdTier: HoldTier;
      readonly reportedSiteId?: string | null;
      readonly reportedAssetId?: string | null;
      readonly reportedAssetEpoch?: number | null;
      readonly reason?: string;
    },
  ): Promise<void>;
  submitObservation(
    jobId: string,
    opts: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly submittedAssetId: string;
      readonly submittedAssetEpoch: number;
      readonly submittedFactEpoch: number;
      readonly text: string;
      readonly value?: string;
      readonly unit?: string;
    },
  ): Promise<void>;
  uploadAttachment?(
    jobId: string,
    opts: {
      readonly filename: string;
      readonly contentType: "image/jpeg" | "image/png";
      readonly dataBase64: string;
      readonly caption?: string;
      readonly isPrivate?: boolean;
      readonly modelOptIn?: boolean;
    },
  ): Promise<UploadAttachmentResponse>;
  reserveCorrectionLease?(jobId: string): Promise<ReserveLeaseResponse>;
  releaseCorrectionLease?(
    jobId: string,
    opts?: { readonly reason?: string; readonly forceRevoke?: boolean },
  ): Promise<FieldSnapshotFrame>;
  submitEquipmentCorrection?(
    jobId: string,
    opts: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly submittedAssetId: string;
      readonly submittedAssetEpoch: number;
      readonly submittedFactEpoch: number;
      readonly leaseEpoch?: number;
      readonly resolvedCandidateIds?: readonly string[];
      readonly manufacturer?: string;
      readonly model?: string;
      readonly faultCode?: string;
      readonly reading?: string;
      readonly expectedCorrectionFenceVersion?: number;
    },
  ): Promise<Record<string, unknown>>;
  clearCorrectionFence?(
    jobId: string,
    opts: {
      readonly resolvedCandidateIds: readonly string[];
      readonly expectedCorrectionFenceVersion: number;
      readonly reason?: string;
    },
  ): Promise<FieldSnapshotFrame>;
  createReportPreview(
    jobId: string,
    audience: "shift" | "management",
  ): Promise<ReportPreviewResponse>;
  releaseReport(
    jobId: string,
    audience: "shift" | "management",
    opts: {
      readonly previewId: string;
      readonly previewDigest: string;
      readonly grantGeneration: number;
    },
  ): Promise<void>;
  revokeReport(jobId: string, audience: "shift" | "management"): Promise<{ readonly grantGeneration: number }>;
  reconcileRecovery(opts: {
    readonly priorBootEpoch: number;
    readonly recoveryGeneration: number;
    readonly confirmedClean: boolean;
    readonly reportedHazards: readonly Record<string, unknown>[];
    readonly reportedCorrections: readonly Record<string, unknown>[];
    readonly pendingEscalationsPresent: boolean;
  }): Promise<{ readonly reconciled: boolean }>;
  confirmPassdownDraft?(
    jobId: string,
    opts: {
      readonly draftId: string;
      readonly draftRevision: number;
      readonly draftDigest: string;
      readonly operationId?: string;
    },
  ): Promise<{
    readonly saved: boolean;
    readonly alreadySaved: boolean;
    readonly obsId: string;
    readonly snapshot?: FieldSnapshotFrame;
  }>;
  correctPassdownModel?(
    jobId: string,
    opts: {
      readonly model: string;
      readonly contextNote?: string;
    },
  ): Promise<{ readonly snapshot?: FieldSnapshotFrame }>;
  stopPlayback?(
    jobId: string,
    reason?: string,
  ): Promise<{ readonly stopped: boolean; readonly snapshot?: FieldSnapshotFrame }>;
  openFieldSocket(wsTicket: string, handlers: FieldSocketHandlers): FieldSocketHandle;
}

// ---------------------------------------------------------------------------
// Wire Normalizers (#6607 snake_case <-> #6606 camelCase)
// ---------------------------------------------------------------------------

export function normalizeGrant(raw: Record<string, unknown> | null | undefined): VoiceGrant | null {
  if (!raw || typeof raw !== "object") return null;
  const token = typeof raw.token === "string" ? raw.token : "";
  const identity = typeof raw.identity === "string" ? raw.identity : "";
  if (!token || !identity) return null;
  let expiresAtMonoMs = Date.now() + 120_000;
  if (typeof raw.expiresAtMonoMs === "number" && Number.isFinite(raw.expiresAtMonoMs)) {
    expiresAtMonoMs = raw.expiresAtMonoMs;
  } else if (typeof raw.expires_at === "string") {
    const parsed = Date.parse(raw.expires_at);
    if (Number.isFinite(parsed)) {
      expiresAtMonoMs = parsed;
    }
  }
  const transportRaw = raw.transport;
  const transport: VoiceGrant["transport"] =
    transportRaw === "livekit" || transportRaw === "twilio" ? transportRaw : undefined;
  const urlRaw = typeof raw.url === "string" ? raw.url.trim() : "";
  const roomRaw =
    typeof raw.room_name === "string"
      ? raw.room_name.trim()
      : typeof raw.roomName === "string"
        ? raw.roomName.trim()
        : "";

  return {
    token,
    identity,
    expiresAtMonoMs,
    ...(transport ? { transport } : {}),
    ...(urlRaw ? { url: urlRaw } : {}),
    ...(roomRaw ? { roomName: roomRaw } : {}),
  };
}

export function normalizeObservation(raw: Record<string, unknown>): FieldObservation {
  const payload =
    raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
      ? (raw.payload as Record<string, unknown>)
      : null;
  const text =
    (typeof raw.text === "string" && raw.text) ||
    (typeof payload?.text === "string" && payload.text) ||
    (typeof raw.summary === "string" && raw.summary) ||
    (typeof raw.kind === "string" ? raw.kind : "Observation");
  const value =
    typeof raw.value === "string"
      ? raw.value
      : typeof payload?.value === "string"
        ? payload.value
        : undefined;
  const unit =
    typeof raw.unit === "string"
      ? raw.unit
      : typeof payload?.unit === "string"
        ? payload.unit
        : undefined;
  const provRaw = typeof raw.provenance === "string" ? raw.provenance : "technician_report";
  const provenance =
    provRaw === "ai_suggestion" || provRaw === "reviewed_evidence"
      ? provRaw
      : "technician_report";
  const saveRaw = typeof raw.saveStatus === "string" ? raw.saveStatus : "saved";
  const saveStatus =
    saveRaw === "saving" || saveRaw === "pending" || saveRaw === "failed" || saveRaw === "conflict_409"
      ? saveRaw
      : "saved";

  return {
    id: String(raw.id ?? raw.obs_id ?? raw.operation_id ?? `obs_${Date.now()}`),
    assetLabel: String(raw.assetLabel ?? raw.asset_id ?? "Unassigned"),
    reporter: String(raw.reporter ?? raw.actor_user_id ?? "technician"),
    observedAtIso: String(raw.observedAtIso ?? raw.created_at ?? new Date().toISOString()),
    receivedAtIso:
      typeof raw.receivedAtIso === "string"
        ? raw.receivedAtIso
        : typeof raw.created_at === "string"
          ? raw.created_at
          : null,
    text,
    value,
    unit,
    provenance,
    saveStatus,
    submittedAssetEpoch:
      typeof raw.submittedAssetEpoch === "number"
        ? raw.submittedAssetEpoch
        : typeof raw.asset_epoch === "number"
          ? raw.asset_epoch
          : undefined,
    effectiveFactEpoch:
      typeof raw.effectiveFactEpoch === "number"
        ? raw.effectiveFactEpoch
        : typeof raw.fact_epoch === "number"
          ? raw.fact_epoch
          : undefined,
  };
}

export function normalizeCitation(raw: Record<string, unknown>): ManualCitation {
  const fileUrlCandidate = raw.fileUrl ?? raw.file_url ?? raw.pdf_url ?? raw.manual_url;
  const pageNumRaw = raw.pageNumber ?? raw.page_number;
  const parsedPage =
    typeof pageNumRaw === "number" && Number.isInteger(pageNumRaw) && pageNumRaw >= 1
      ? pageNumRaw
      : undefined;
  const rawOffline = (raw.offlinePage ?? raw.offline_page) as Record<string, unknown> | undefined;
  const offlinePage =
    rawOffline && typeof rawOffline === "object"
      ? {
          entryId: String(rawOffline.entryId ?? rawOffline.entry_id ?? ""),
          manufacturer: String(rawOffline.manufacturer ?? ""),
          model: String(rawOffline.model ?? ""),
          publicationId: String(rawOffline.publicationId ?? rawOffline.publication_id ?? ""),
          edition: String(rawOffline.edition ?? ""),
          chapterLabel: String(rawOffline.chapterLabel ?? rawOffline.chapter_label ?? ""),
          pageNumber: Number(rawOffline.pageNumber ?? rawOffline.page_number ?? 0),
          printedPageLabel: String(
            rawOffline.printedPageLabel ?? rawOffline.printed_page_label ?? "",
          ),
          pageLabel: String(rawOffline.pageLabel ?? rawOffline.page_label ?? ""),
          sourceUrl: String(rawOffline.sourceUrl ?? rawOffline.source_url ?? ""),
          pdfSha256: String(rawOffline.pdfSha256 ?? rawOffline.pdf_sha256 ?? ""),
          faultCode: String(rawOffline.faultCode ?? rawOffline.fault_code ?? ""),
          excerpt: String(rawOffline.excerpt ?? ""),
          safetyNotes: String(rawOffline.safetyNotes ?? rawOffline.safety_notes ?? ""),
          nonClaims: String(rawOffline.nonClaims ?? rawOffline.non_claims ?? ""),
          contentDigest: String(rawOffline.contentDigest ?? rawOffline.content_digest ?? ""),
        }
      : undefined;
  const sourceUrlCandidate = raw.sourceUrl ?? raw.source_url ?? fileUrlCandidate;
  const pdfSha256Candidate = raw.pdfSha256 ?? raw.pdf_sha256;
  return {
    id: String(raw.id ?? raw.citation_id ?? `cit_${Date.now()}`),
    model: String(raw.model ?? raw.equipment_model ?? "Unknown OEM Model"),
    edition: String(raw.edition ?? raw.manual_edition ?? "Verified OEM Edition"),
    documentHash: String(raw.documentHash ?? raw.document_hash ?? "unverified"),
    pageLabel: String(raw.pageLabel ?? raw.page_label ?? raw.page ?? "p. 1"),
    printedPageLabel:
      typeof (raw.printedPageLabel ?? raw.printed_page_label) === "string"
        ? String(raw.printedPageLabel ?? raw.printed_page_label)
        : undefined,
    pageNumber: parsedPage,
    fileUrl: typeof fileUrlCandidate === "string" && fileUrlCandidate.trim() ? fileUrlCandidate.trim() : undefined,
    sourceUrl:
      typeof sourceUrlCandidate === "string" && sourceUrlCandidate.trim()
        ? sourceUrlCandidate.trim()
        : undefined,
    pdfSha256:
      typeof pdfSha256Candidate === "string" && pdfSha256Candidate.trim()
        ? pdfSha256Candidate.trim()
        : undefined,
    publicationId:
      typeof (raw.publicationId ?? raw.publication_id) === "string"
        ? String(raw.publicationId ?? raw.publication_id)
        : undefined,
    chapterLabel:
      typeof (raw.chapterLabel ?? raw.chapter_label) === "string"
        ? String(raw.chapterLabel ?? raw.chapter_label)
        : undefined,
    offlinePage,
    title: String(raw.title ?? raw.section ?? "OEM Reference"),
    available: raw.available !== false,
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt : typeof raw.text === "string" ? raw.text : undefined,
    assetEpoch: Number(raw.assetEpoch ?? raw.asset_epoch ?? 0),
    effectiveFactEpoch: Number(raw.effectiveFactEpoch ?? raw.fact_epoch ?? 0),
  };
}

function normalizeLookupStatus(raw: unknown): PassdownLookupStatus {
  if (
    raw === "idle" ||
    raw === "searching" ||
    raw === "ready" ||
    raw === "unsupported" ||
    raw === "canceled"
  ) {
    return raw;
  }
  return "idle";
}

export function normalizePassdownDraft(
  raw: Record<string, unknown> | null | undefined,
): PassdownDraftState | null {
  if (!raw || typeof raw !== "object") return null;
  const draftId = String(raw.draftId ?? raw.draft_id ?? "").trim();
  const summaryText = String(raw.summaryText ?? raw.summary_text ?? "").trim();
  if (!draftId || !summaryText) return null;
  const saved = raw.saved === true || raw.status === "saved";
  return {
    draftId,
    draftRevision: Number(raw.draftRevision ?? raw.draft_revision ?? 1),
    draftDigest: String(raw.draftDigest ?? raw.draft_digest ?? ""),
    equipmentModel: String(raw.equipmentModel ?? raw.equipment_model ?? ""),
    summaryText,
    citationStatus: String(raw.citationStatus ?? raw.citation_status ?? "idle"),
    unsupportedNotice:
      typeof (raw.unsupportedNotice ?? raw.unsupported_notice) === "string"
        ? String(raw.unsupportedNotice ?? raw.unsupported_notice)
        : null,
    lookupStatus: normalizeLookupStatus(raw.lookupStatus ?? raw.lookup_status),
    lookupQuery:
      typeof (raw.lookupQuery ?? raw.lookup_query) === "string"
        ? String(raw.lookupQuery ?? raw.lookup_query)
        : null,
    lookupGeneration: Number(raw.lookupGeneration ?? raw.lookup_generation ?? 0),
    status: saved ? "saved" : "unsaved",
    saved,
    priorApprovalInvalidated: Boolean(
      raw.priorApprovalInvalidated ?? raw.prior_approval_invalidated ?? false,
    ),
    approvalVersion: Number(raw.approvalVersion ?? raw.approval_version ?? 1),
    savedObsId:
      typeof (raw.savedObsId ?? raw.saved_obs_id) === "string"
        ? String(raw.savedObsId ?? raw.saved_obs_id)
        : null,
    savedAt:
      typeof (raw.savedAt ?? raw.saved_at) === "string"
        ? String(raw.savedAt ?? raw.saved_at)
        : null,
  };
}

export function normalizeFieldSnapshotFrame(raw: Record<string, unknown>): FieldSnapshotFrame {
  const obsRaw = Array.isArray(raw.observations) ? raw.observations : undefined;
  const citRaw = Array.isArray(raw.citations) ? raw.citations : undefined;
  const hasDraftKey = "passdown_draft" in raw || "passdownDraft" in raw;
  const draftRaw = (raw.passdown_draft ?? raw.passdownDraft) as
    | Record<string, unknown>
    | null
    | undefined;
  return {
    v: Number(raw.v ?? 1),
    type: raw.type === "delta" ? "delta" : "snapshot",
    tenant: String(raw.tenant ?? raw.tenant_id ?? ""),
    site: String(raw.site ?? raw.site_id ?? "site-default"),
    session: String(raw.session ?? raw.session_id ?? ""),
    job: String(raw.job ?? raw.job_id ?? ""),
    seq: Number(raw.seq ?? 0),
    job_revision: Number(raw.job_revision ?? 0),
    safety_version: Number(raw.safety_version ?? 0),
    site_hold_version: Number(raw.site_hold_version ?? 0),
    asset_hold_version: Number(raw.asset_hold_version ?? 0),
    external_latch_version: Number(raw.external_latch_version ?? 0),
    correction_fence_version: Number(raw.correction_fence_version ?? 0),
    open_correction_candidate_ids: Array.isArray(raw.open_correction_candidate_ids)
      ? raw.open_correction_candidate_ids.map(String)
      : [],
    lease_epoch: Number(raw.lease_epoch ?? 0),
    lease_state:
      raw.lease_state === undefined
        ? undefined
        : raw.lease_state === null
          ? null
          : String(raw.lease_state),
    unresolved_correction_fence:
      typeof raw.unresolved_correction_fence === "boolean"
        ? raw.unresolved_correction_fence
        : undefined,
    job_hold: normalizeHoldTier(raw.job_hold as string | undefined),
    latched_external_hold: normalizeHoldTier(raw.latched_external_hold as string | undefined),
    effective_hold: normalizeHoldTier(raw.effective_hold as string | undefined),
    asset_id: String(raw.asset_id ?? "unassigned"),
    asset_epoch: Number(raw.asset_epoch ?? 0),
    fact_epoch: Number(raw.fact_epoch ?? 0),
    shift_grant_generation:
      typeof raw.shift_grant_generation === "number" ? raw.shift_grant_generation : undefined,
    management_grant_generation:
      typeof raw.management_grant_generation === "number"
        ? raw.management_grant_generation
        : undefined,
    observations: obsRaw
      ? obsRaw
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map(normalizeObservation)
      : undefined,
    citations: citRaw
      ? citRaw
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
          .map(normalizeCitation)
      : undefined,
    ...(hasDraftKey ? { passdown_draft: normalizePassdownDraft(draftRaw) } : {}),
    ...(raw.lookup_status !== undefined || raw.lookupStatus !== undefined
      ? { lookup_status: normalizeLookupStatus(raw.lookup_status ?? raw.lookupStatus) }
      : {}),
    ...(typeof raw.playback_stopped === "boolean"
      ? { playback_stopped: raw.playback_stopped }
      : typeof raw.playbackStopped === "boolean"
        ? { playback_stopped: raw.playbackStopped }
        : {}),
  };
}

export function toBackendSettingsBody(settings: ServiceManagerSettings): Record<string, unknown> {
  return {
    scope: settings.scope === "managed" ? "tenant_managed" : "user_personal",
    display_name: settings.displayName.trim() || "Service Manager",
    mode: settings.mode === "integrated_mira" ? "integrated" : "dialer",
    primary_number: settings.primaryPhoneE164.trim() || null,
    secondary_contact: settings.secondaryContactPhoneE164.trim() || null,
    admin_locked: settings.managedLocked,
    min_safe_voice_apk_version: 1,
  };
}

export function fromBackendSettingsResponse(
  raw: Record<string, unknown>,
  fallback: ServiceManagerSettings,
): BackendSettingsBundle {
  const managed = (raw.managed ?? {}) as Record<string, unknown>;
  const effective = (raw.effective ?? raw.personal ?? {}) as Record<string, unknown>;
  const adminLocked = Boolean(managed.admin_locked);
  const modeStr = String(effective.mode ?? "dialer");
  const etag = String(effective.etag ?? '"0"');
  return {
    etag,
    integratedVoiceEnabled: Boolean(raw.integrated_voice_enabled),
    settings: {
      ...fallback,
      displayName: String(effective.display_name ?? fallback.displayName),
      mode: modeStr === "integrated" ? "integrated_mira" : "conventional_tel",
      primaryPhoneE164:
        typeof effective.primary_number === "string" ? effective.primary_number : "",
      secondaryContactPhoneE164:
        typeof effective.secondary_contact === "string" ? effective.secondary_contact : "",
      scope: adminLocked ? "managed" : "personal",
      managedLocked: adminLocked,
      managedVersion: etag,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket Implementation
// ---------------------------------------------------------------------------

export interface HttpIntegratedClientOptions {
  readonly baseUrl: string;
  readonly accountScope?: AccountScope;
  readonly storageBackend?: StorageBackend;
  readonly localFixtureIdentity?: LocalFixtureIdentity;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => WebSocket;
}

export class HttpIntegratedServiceManagerClient implements IntegratedServiceManagerClient {
  readonly baseUrl: string;
  readonly isLocalFixture: boolean;
  private readonly accountScope?: AccountScope;
  private readonly storageBackend?: StorageBackend;
  private readonly identity: LocalFixtureIdentity;
  private readonly hasCustomFetch: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private deviceIdentity: PersistedDeviceIdentity | null = null;
  private enrollInFlight: Promise<void> | null = null;
  private nonceCounter = 0;

  constructor(options: HttpIntegratedClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.isLocalFixture = normalizeLoopbackFixtureBaseUrl(this.baseUrl) !== null;
    this.accountScope = options.accountScope;
    this.storageBackend = options.storageBackend;
    this.identity = options.localFixtureIdentity ?? DEFAULT_LOCAL_FIXTURE_IDENTITY;
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  private nextNonce(): string {
    this.nonceCounter += 1;
    const rand =
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    return `n_${this.nonceCounter}_${rand}`;
  }

  private getDeviceIdentity(): PersistedDeviceIdentity {
    if (!this.deviceIdentity) {
      this.deviceIdentity = loadOrCreateDeviceIdentity(this.storageBackend);
    }
    return this.deviceIdentity;
  }

  private enrollScopeKey(): string {
    const t = this.accountScope?.tenantId ?? "";
    const u = this.accountScope?.userId ?? "";
    return `${this.baseUrl}|${t}|${u}`;
  }

  private markScopeEnrolled(identity: PersistedDeviceIdentity, scopeKey: string): void {
    const existing = identity.enrolledScopes ?? [];
    if (existing.includes(scopeKey)) return;
    const updated: PersistedDeviceIdentity = {
      ...identity,
      enrolledScopes: [...existing, scopeKey],
    };
    this.deviceIdentity = updated;
    if (this.storageBackend) {
      try {
        this.storageBackend.setItem(KEY_DEVICE_IDENTITY, JSON.stringify(updated));
      } catch {
        // Non-fatal if storage write fails
      }
    }
  }

  private formatRequestUrl(canonicalPath: string): string {
    // Next.js Hub sets `trailingSlash: true`, so non-loopback Hub URLs MUST end
    // with `/` to prevent 308 redirects (especially with CapacitorHttp disableRedirects: true),
    // while HMAC signing always uses the canonical path WITHOUT trailing slash (matching FastAPI).
    if (!this.isLocalFixture && !canonicalPath.endsWith("/")) {
      return `${this.baseUrl}${canonicalPath}/`;
    }
    return `${this.baseUrl}${canonicalPath}`;
  }

  private async sendRaw(
    method: "GET" | "POST" | "PUT",
    canonicalPath: string,
    headers: Record<string, string>,
    rawBody?: string,
  ): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string; readonly etag: string | null }> {
    const url = this.formatRequestUrl(canonicalPath);
    if (!this.hasCustomFetch && !this.isLocalFixture && Capacitor.isNativePlatform()) {
      const cookies = await loadNativeCookieHeader();
      const nativeHeaders: Record<string, string> = {
        ...headers,
        ...(cookies ? { Cookie: cookies } : {}),
      };
      const res = await CapacitorHttp.request({
        url,
        method,
        headers: nativeHeaders,
        data: rawBody,
        disableRedirects: true,
        responseType: "text",
        readTimeout: 30_000,
        connectTimeout: 15_000,
      });
      const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "");
      const resHeaders = (res.headers ?? {}) as Record<string, string>;
      const etag = resHeaders.etag ?? resHeaders.ETag ?? resHeaders.Etag ?? null;
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        text,
        etag,
      };
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: rawBody,
      ...(this.isLocalFixture ? {} : { credentials: "include" as const }),
    });
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      text,
      etag: res.headers.get("etag"),
    };
  }

  private async ensureEnrolled(force = false): Promise<PersistedDeviceIdentity> {
    const identity = this.getDeviceIdentity();
    const scopeKey = this.enrollScopeKey();
    if (!force && identity.enrolledScopes?.includes(scopeKey)) {
      return identity;
    }

    if (!this.enrollInFlight) {
      this.enrollInFlight = (async () => {
        const rawBody = JSON.stringify({
          device_id: identity.deviceId,
          device_secret_hex: identity.deviceSecretHex,
        });
        const res = await this.sendRaw(
          "POST",
          "/api/voice/devices/enroll",
          { "Content-Type": "application/json" },
          rawBody,
        );
        if (!res.ok) {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {};
          } catch {
            parsed = { message: res.text };
          }
          throw new IntegratedApiError(
            res.status,
            String(parsed.detail ?? "DEVICE_ENROLL_FAILED"),
            String(parsed.message ?? parsed.detail ?? `Device enroll failed (${res.status})`),
          );
        }
        this.markScopeEnrolled(identity, scopeKey);
      })().finally(() => {
        this.enrollInFlight = null;
      });
    }

    await this.enrollInFlight;
    return this.getDeviceIdentity();
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts?: {
      readonly body?: Record<string, unknown>;
      readonly extraHeaders?: Record<string, string>;
    },
    allowReenrollRetry = true,
  ): Promise<{ readonly status: number; readonly data: T; readonly etag: string | null }> {
    const rawBody = opts?.body ? JSON.stringify(opts.body) : "";
    const headers: Record<string, string> = {
      ...(opts?.body ? { "Content-Type": "application/json" } : {}),
      ...(opts?.extraHeaders ?? {}),
    };

    if (this.isLocalFixture) {
      const nonce = this.nextNonce();
      headers["X-Mira-Tenant-Id"] = this.identity.tenantId;
      headers["X-Mira-User-Id"] = this.identity.userId;
      headers["X-Mira-Device-Id"] = this.identity.deviceId;
      headers["X-Mira-Site-Id"] = this.identity.siteId;
      headers["X-Mira-Roles"] = this.identity.roles;
      headers["X-Mira-Entitled"] = this.identity.entitled ? "true" : "false";
      headers["X-Mira-Device-Nonce"] = nonce;
      headers["X-Mira-Device-Signature"] = signLocalFixtureRequest({
        method,
        path,
        nonce,
        rawBody,
      });
    } else {
      // Cloud / Hub proxy mode: auto-enroll device key once and sign with device HMAC only.
      // NEVER send X-Mira-Tenant-Id / X-Mira-User-Id / X-Mira-Roles / X-Mira-Entitled / X-Mira-Site-Id.
      const device = await this.ensureEnrolled(false);
      const nonce = this.nextNonce();
      headers["X-Mira-Device-Id"] = device.deviceId;
      headers["X-Mira-Device-Nonce"] = nonce;
      headers["X-Mira-Device-Signature"] = signDeviceRequest({
        deviceSecretHex: device.deviceSecretHex,
        method,
        path,
        nonce,
        rawBody,
      });
    }

    const res = await this.sendRaw(method, path, headers, opts?.body ? rawBody : undefined);

    let parsed: Record<string, unknown> = {};
    if (res.text) {
      try {
        parsed = JSON.parse(res.text) as Record<string, unknown>;
      } catch {
        parsed = { message: res.text };
      }
    }

    if (!res.ok) {
      const errCode = String(parsed.detail ?? "HTTP_ERROR");
      if (
        !this.isLocalFixture &&
        allowReenrollRetry &&
        res.status === 403 &&
        errCode === "DEVICE_IDENTITY_MISMATCH"
      ) {
        await this.ensureEnrolled(true);
        return this.requestJson<T>(method, path, opts, false);
      }
      throw new IntegratedApiError(
        res.status,
        errCode,
        String(parsed.message ?? parsed.detail ?? `Request failed (${res.status})`),
      );
    }

    return {
      status: res.status,
      data: parsed as T,
      etag: res.etag,
    };
  }

  async getSettings(): Promise<BackendSettingsBundle> {
    const { data } = await this.requestJson<Record<string, unknown>>("GET", "/api/voice/settings");
    const fallback: ServiceManagerSettings = {
      displayName: "Service Manager",
      mode: "integrated_mira",
      primaryPhoneE164: "",
      secondaryContactName: "Plant Control",
      secondaryContactPhoneE164: "",
      preferredAudioRoute: "speaker",
      scope: "personal",
      managedLocked: false,
      managedVersion: null,
      managedStaleOffline: false,
    };
    return fromBackendSettingsResponse(data, fallback);
  }

  async putSettings(
    settings: ServiceManagerSettings,
    ifMatch: string,
  ): Promise<{ readonly etag: string }> {
    const { data, etag } = await this.requestJson<Record<string, unknown>>(
      "PUT",
      "/api/voice/settings",
      {
        body: toBackendSettingsBody(settings),
        extraHeaders: { "If-Match": ifMatch },
      },
    );
    return { etag: String(data.etag ?? etag ?? ifMatch) };
  }

  async createSession(opts: {
    readonly operationKey: string;
    readonly jobId?: string | null;
    readonly siteId?: string | null;
    readonly assetId?: string | null;
    readonly capabilityVersion?: number;
  }): Promise<CreateSessionResponse> {
    const { status, data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      "/api/voice/sessions",
      {
        body: {
          job_id: opts.jobId ?? null,
          site_id: opts.siteId ?? null,
          asset_id: opts.assetId ?? null,
          capability_version: opts.capabilityVersion ?? 1,
        },
        extraHeaders: { "Idempotency-Key": opts.operationKey },
      },
    );
    return {
      attemptId: String(data.attempt_id ?? ""),
      sessionId: String(data.session_id ?? ""),
      jobId: String(data.job_id ?? ""),
      siteId: String(data.site_id ?? "site-default"),
      assetId: String(data.asset_id ?? "unassigned"),
      status: String(data.status ?? "reserved"),
      grant: normalizeGrant(data.grant as Record<string, unknown> | undefined),
      wsTicket: typeof data.ws_ticket === "string" ? data.ws_ticket : null,
      reservedMicroUsd: Number(data.reserved_micro_usd ?? 0),
      replay: status === 200,
    };
  }

  async getSession(sessionId: string): Promise<SessionStatusResponse> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "GET",
      `/api/voice/sessions/${encodeURIComponent(sessionId)}`,
    );
    return {
      sessionId: String(data.session_id ?? sessionId),
      attemptId: String(data.attempt_id ?? ""),
      jobId: String(data.job_id ?? ""),
      status: String(data.status ?? "unknown"),
      mediaStatus: String(data.media_status ?? "unknown"),
      bindingStatus: String(data.binding_status ?? "unknown"),
      settlementState: String(data.settlement_state ?? "unknown"),
    };
  }

  async cancelAttempt(
    operationKey: string,
    reason = "user_canceled",
  ): Promise<{ readonly canceled: boolean }> {
    await this.requestJson<Record<string, unknown>>("POST", "/api/voice/attempts/cancel", {
      body: { operation_key: operationKey, reason },
    });
    return { canceled: true };
  }

  async endSession(sessionId: string): Promise<{ readonly status: string }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/sessions/${encodeURIComponent(sessionId)}/end`,
      { body: {} },
    );
    return { status: String(data.status ?? "settled") };
  }

  async issueTicket(sessionId: string): Promise<{ readonly wsTicket: string }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/sessions/${encodeURIComponent(sessionId)}/ticket`,
      { body: {} },
    );
    return { wsTicket: String(data.ws_ticket ?? "") };
  }

  async listJobs(): Promise<readonly SessionHistoryItem[]> {
    const { data } = await this.requestJson<{ readonly jobs?: readonly Record<string, unknown>[] }>(
      "GET",
      "/api/voice/jobs",
    );
    const rows = Array.isArray(data.jobs) ? data.jobs : [];
    return rows.map((row) => {
      const hold = normalizeHoldTier(row.effective_hold as string | undefined);
      const resolvedJobId = String(row.job_id ?? row.job ?? "");
      const resolvedSessionId = String(row.session_id ?? row.session ?? resolvedJobId);
      return {
        jobId: resolvedJobId,
        sessionId: resolvedSessionId,
        assetLabel: String(row.asset_id ?? "Unassigned"),
        startedAtIso: String(row.created_at ?? new Date().toISOString()),
        effectiveHold: hold,
        status: hold !== "NONE" ? "held" : "settled",
      };
    });
  }

  async getJob(jobId: string): Promise<FieldSnapshotFrame> {
    const cleanJobId = jobId.trim();
    if (!cleanJobId) {
      throw new IntegratedApiError(400, "INVALID_JOB_ID", "Job ID is required to reopen a job");
    }
    const { data } = await this.requestJson<Record<string, unknown>>(
      "GET",
      `/api/voice/jobs/${encodeURIComponent(cleanJobId)}`,
    );
    return normalizeFieldSnapshotFrame(data);
  }

  async escalateHold(
    jobId: string,
    opts: {
      readonly escalationSeq: number;
      readonly holdTier: HoldTier;
      readonly reportedSiteId?: string | null;
      readonly reportedAssetId?: string | null;
      readonly reportedAssetEpoch?: number | null;
      readonly reason?: string;
    },
  ): Promise<void> {
    await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/escalate-hold`,
      {
        body: {
          escalation_seq: opts.escalationSeq,
          hold_tier: opts.holdTier,
          reported_site_id: opts.reportedSiteId ?? null,
          reported_asset_id: opts.reportedAssetId ?? null,
          reported_asset_epoch: opts.reportedAssetEpoch ?? null,
          scope_provenance:
            opts.reportedSiteId && opts.reportedAssetId ? "exact" : "reconstruct_all_historical_scopes",
          reason: opts.reason ?? "technician_reported_hazard",
        },
      },
    );
  }

  async submitObservation(
    jobId: string,
    opts: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly submittedAssetId: string;
      readonly submittedAssetEpoch: number;
      readonly submittedFactEpoch: number;
      readonly text: string;
      readonly value?: string;
      readonly unit?: string;
    },
  ): Promise<void> {
    await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/operations`,
      {
        body: {
          operation_id: opts.operationId,
          kind: "private_note",
          expected_revision: opts.expectedRevision,
          submitted_asset_id: opts.submittedAssetId,
          submitted_asset_epoch: opts.submittedAssetEpoch,
          submitted_fact_epoch: opts.submittedFactEpoch,
          payload: {
            text: opts.text,
            ...(opts.value ? { value: opts.value } : {}),
            ...(opts.unit ? { unit: opts.unit } : {}),
          },
        },
      },
    );
  }

  async uploadAttachment(
    jobId: string,
    opts: {
      readonly filename: string;
      readonly contentType: "image/jpeg" | "image/png";
      readonly dataBase64: string;
      readonly caption?: string;
      readonly isPrivate?: boolean;
      readonly modelOptIn?: boolean;
    },
  ): Promise<UploadAttachmentResponse> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/attachments`,
      {
        body: {
          filename: opts.filename,
          content_type: opts.contentType,
          data_base64: opts.dataBase64,
          caption: opts.caption ?? "",
          is_private: opts.isPrivate ?? true,
          model_opt_in: Boolean(opts.modelOptIn),
        },
      },
    );
    const extractedRaw =
      data.extracted && typeof data.extracted === "object" && !Array.isArray(data.extracted)
        ? (data.extracted as Record<string, unknown>)
        : null;
    const extracted: ExtractedPhotoMetadata | null = extractedRaw
      ? {
          vendor: typeof extractedRaw.vendor === "string" ? extractedRaw.vendor : undefined,
          model: typeof extractedRaw.model === "string" ? extractedRaw.model : undefined,
          faultCode:
            typeof extractedRaw.faultCode === "string"
              ? extractedRaw.faultCode
              : typeof extractedRaw.fault_code === "string"
                ? extractedRaw.fault_code
                : undefined,
        }
      : null;
    const citationsRaw = Array.isArray(data.citations) ? data.citations : undefined;
    const citations = citationsRaw
      ? citationsRaw
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
          .map(normalizeCitation)
      : undefined;

    return {
      attachmentId: String(data.attachment_id ?? data.id ?? ""),
      jobId: String(data.job_id ?? jobId),
      filename: String(data.filename ?? opts.filename),
      contentType: String(data.content_type ?? opts.contentType),
      sizeBytes: Number(data.size_bytes ?? 0),
      sha256: String(data.sha256 ?? data.digest ?? ""),
      isPrivate: data.is_private !== false,
      extracted,
      citations,
      assetEpoch:
        typeof data.asset_epoch === "number" && Number.isFinite(data.asset_epoch)
          ? data.asset_epoch
          : undefined,
      equipmentConflict: data.equipment_conflict === true,
      reconciliationRequired: data.reconciliation_required === true,
    };
  }

  async reserveCorrectionLease(jobId: string): Promise<ReserveLeaseResponse> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/lease/reserve`,
      { body: {} },
    );
    return {
      leaseState: String(data.lease_state ?? "lease_active"),
      leaseEpoch: Number(data.lease_epoch ?? 1),
      reservationEpoch: Number(data.reservation_epoch ?? 1),
    };
  }

  async releaseCorrectionLease(
    jobId: string,
    opts?: { readonly reason?: string; readonly forceRevoke?: boolean },
  ): Promise<FieldSnapshotFrame> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/lease/release`,
      {
        body: {
          reason: opts?.reason ?? "isolated_correction_complete",
          force_revoke: opts?.forceRevoke ?? false,
        },
      },
    );
    return normalizeFieldSnapshotFrame(data);
  }

  async submitEquipmentCorrection(
    jobId: string,
    opts: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly submittedAssetId: string;
      readonly submittedAssetEpoch: number;
      readonly submittedFactEpoch: number;
      readonly leaseEpoch?: number;
      readonly resolvedCandidateIds?: readonly string[];
      readonly manufacturer?: string;
      readonly model?: string;
      readonly faultCode?: string;
      readonly reading?: string;
      readonly expectedCorrectionFenceVersion?: number;
    },
  ): Promise<Record<string, unknown>> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/operations`,
      {
        body: {
          operation_id: opts.operationId,
          kind: "correct_equipment",
          expected_revision: opts.expectedRevision,
          submitted_asset_id: opts.submittedAssetId,
          submitted_asset_epoch: opts.submittedAssetEpoch,
          submitted_fact_epoch: opts.submittedFactEpoch,
          ...(opts.leaseEpoch !== undefined ? { lease_epoch: opts.leaseEpoch } : {}),
          ...(opts.resolvedCandidateIds && opts.resolvedCandidateIds.length > 0
            ? { resolved_candidate_ids: [...opts.resolvedCandidateIds] }
            : {}),
          ...(opts.expectedCorrectionFenceVersion !== undefined
            ? { expected_correction_fence_version: opts.expectedCorrectionFenceVersion }
            : {}),
          payload: {
            ...(opts.manufacturer ? { manufacturer: opts.manufacturer } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.faultCode ? { fault_code: opts.faultCode } : {}),
            ...(opts.reading ? { reading: opts.reading } : {}),
          },
        },
      },
    );
    return data;
  }

  async clearCorrectionFence(
    jobId: string,
    opts: {
      readonly resolvedCandidateIds: readonly string[];
      readonly expectedCorrectionFenceVersion: number;
      readonly reason?: string;
    },
  ): Promise<FieldSnapshotFrame> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/correction-fence/clear`,
      {
        body: {
          resolved_candidate_ids: [...opts.resolvedCandidateIds],
          expected_correction_fence_version: opts.expectedCorrectionFenceVersion,
          reason: opts.reason ?? "isolated_correction_submitted",
        },
      },
    );
    return normalizeFieldSnapshotFrame(data);
  }

  async createReportPreview(
    jobId: string,
    audience: "shift" | "management",
  ): Promise<ReportPreviewResponse> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/preview`,
      { body: { audience } },
    );
    return {
      previewId: String(data.preview_id ?? ""),
      previewDigest: String(data.preview_digest ?? ""),
      renderedBytes: String(data.rendered_bytes ?? data.rendered_text ?? ""),
      revision: Number(data.job_revision ?? data.revision ?? 0),
      grantGeneration: Number(data.grant_generation ?? 1),
    };
  }

  async releaseReport(
    jobId: string,
    audience: "shift" | "management",
    opts: {
      readonly previewId: string;
      readonly previewDigest: string;
      readonly grantGeneration: number;
    },
  ): Promise<void> {
    const route = audience === "shift" ? "share-shift" : "approve-management-report";
    await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/${route}`,
      {
        body: {
          preview_id: opts.previewId,
          preview_digest: opts.previewDigest,
          grant_generation: opts.grantGeneration,
        },
      },
    );
  }

  async revokeReport(
    jobId: string,
    audience: "shift" | "management",
  ): Promise<{ readonly grantGeneration: number }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/revoke`,
      { body: { audience } },
    );
    return { grantGeneration: Number(data.grant_generation ?? 1) };
  }

  async reconcileRecovery(opts: {
    readonly priorBootEpoch: number;
    readonly recoveryGeneration: number;
    readonly confirmedClean: boolean;
    readonly reportedHazards: readonly Record<string, unknown>[];
    readonly reportedCorrections: readonly Record<string, unknown>[];
    readonly pendingEscalationsPresent: boolean;
  }): Promise<{ readonly reconciled: boolean }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      "/api/voice/recovery/reconcile",
      {
        body: {
          prior_boot_epoch: opts.priorBootEpoch,
          recovery_generation: opts.recoveryGeneration,
          confirmed_clean: opts.confirmedClean,
          reported_hazards: opts.reportedHazards,
          reported_corrections: opts.reportedCorrections,
          pending_escalations_present: opts.pendingEscalationsPresent,
        },
      },
    );
    return { reconciled: Boolean(data.reconciled ?? true) };
  }

  async confirmPassdownDraft(
    jobId: string,
    opts: {
      readonly draftId: string;
      readonly draftRevision: number;
      readonly draftDigest: string;
      readonly operationId?: string;
    },
  ): Promise<{
    readonly saved: boolean;
    readonly alreadySaved: boolean;
    readonly obsId: string;
    readonly snapshot?: FieldSnapshotFrame;
  }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/passdown-draft/confirm`,
      {
        body: {
          draft_id: opts.draftId,
          draft_revision: opts.draftRevision,
          draft_digest: opts.draftDigest,
          ...(opts.operationId ? { operation_id: opts.operationId } : {}),
        },
      },
    );
    const snapRaw = data.snapshot as Record<string, unknown> | undefined;
    return {
      saved: Boolean(data.saved ?? true),
      alreadySaved: Boolean(data.already_saved ?? false),
      obsId: String(data.obs_id ?? ""),
      snapshot: snapRaw ? normalizeFieldSnapshotFrame(snapRaw) : undefined,
    };
  }

  async correctPassdownModel(
    jobId: string,
    opts: {
      readonly model: string;
      readonly contextNote?: string;
    },
  ): Promise<{ readonly snapshot?: FieldSnapshotFrame }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/passdown-draft/correct-model`,
      {
        body: {
          model: opts.model,
          ...(opts.contextNote ? { context_note: opts.contextNote } : {}),
        },
      },
    );
    const snapRaw = data.snapshot as Record<string, unknown> | undefined;
    return {
      snapshot: snapRaw ? normalizeFieldSnapshotFrame(snapRaw) : undefined,
    };
  }

  async stopPlayback(
    jobId: string,
    reason = "user_stop",
  ): Promise<{ readonly stopped: boolean; readonly snapshot?: FieldSnapshotFrame }> {
    const { data } = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/voice/jobs/${encodeURIComponent(jobId)}/stop-playback`,
      {
        body: { reason },
      },
    );
    const snapRaw = data.snapshot as Record<string, unknown> | undefined;
    return {
      stopped: Boolean(data.stopped ?? true),
      snapshot: snapRaw ? normalizeFieldSnapshotFrame(snapRaw) : undefined,
    };
  }

  openFieldSocket(wsTicket: string, handlers: FieldSocketHandlers): FieldSocketHandle {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    // Spec §4: NEVER pass credentials in URL query string — authenticate via first frame!
    const ws = this.webSocketFactory(`${wsBase}/integrated/field`);
    let closedIntentionally = false;

    ws.onopen = () => {
      if (closedIntentionally) return;
      ws.send(JSON.stringify({ type: "auth", ticket: wsTicket }));
      handlers.onOpen?.();
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (closedIntentionally) return;
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        const type = String(msg.type ?? "");
        if (type === "snapshot" || type === "delta") {
          handlers.onSnapshot(normalizeFieldSnapshotFrame(msg));
        } else if (type === "sheet_ack_granted") {
          handlers.onSheetAckGranted?.({
            renewalSeq: Number(msg.renewal_seq ?? 0),
            readinessGeneration: Number(msg.readiness_generation ?? 0),
            grantedAudioTtlMs: Number(msg.granted_audio_ttl_ms ?? 3000),
            grantedDisplayTtlMs: Number(msg.granted_display_ttl_ms ?? 5000),
            serverLeaseExpiresAtMs: Number(msg.server_lease_expires_at_ms ?? 0),
            mediaBoundaryProof: String(msg.mediaBoundaryProof ?? ""),
          });
        } else if (type === "sheet_ack_rejected") {
          handlers.onSheetAckRejected?.(String(msg.code ?? "REJECTED"));
        } else if (type === "external_scope_hold") {
          handlers.onExternalScopeHold?.(Number(msg.external_latch_version ?? 1));
        } else if (type === "spoken_correction_detected") {
          handlers.onSpokenCorrectionDetected?.(
            String(msg.candidate_id ?? "cand_spoken"),
            Number(msg.correction_fence_version ?? 1),
          );
        } else if (type === "greeting_ready") {
          handlers.onGreetingReady?.({
            sessionId: String(msg.session_id ?? ""),
            jobId: String(msg.job_id ?? ""),
            assetEpoch:
              typeof msg.asset_epoch === "number" && Number.isFinite(msg.asset_epoch)
                ? msg.asset_epoch
                : undefined,
            text: String(msg.text ?? ""),
            ts: String(msg.ts ?? new Date().toISOString()),
          });
        } else if (type === "transcript") {
          const speakerRaw = String(msg.speaker ?? "mira");
          const speaker: "technician" | "mira" =
            speakerRaw === "technician" ? "technician" : "mira";
          const citationsRaw = Array.isArray(msg.citations) ? msg.citations : [];
          handlers.onTranscript?.({
            turnId: String(msg.turn_id ?? `turn_${Date.now()}`),
            sessionId: typeof msg.session_id === "string" ? msg.session_id : undefined,
            jobId: typeof msg.job_id === "string" ? msg.job_id : undefined,
            assetEpoch:
              typeof msg.asset_epoch === "number" && Number.isFinite(msg.asset_epoch)
                ? msg.asset_epoch
                : undefined,
            speaker,
            text: String(msg.text ?? ""),
            final: msg.final !== false,
            ts: String(msg.ts ?? new Date().toISOString()),
            citations: citationsRaw
              .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
              .map(normalizeCitation),
          });
        } else if (type === "voice_command") {
          const cmdRaw = String(msg.command ?? "");
          if (
            cmdRaw === "end_call" ||
            cmdRaw === "set_audio_route" ||
            cmdRaw === "email_manual"
          ) {
            const routeRaw = typeof msg.route === "string" ? msg.route : undefined;
            const route: AudioEndpoint | undefined =
              routeRaw === "speaker" || routeRaw === "earpiece" || routeRaw === "bluetooth"
                ? routeRaw
                : undefined;
            const statusRaw = String(msg.status ?? "executed");
            const status: VoiceCommandNotice["status"] =
              statusRaw === "queued_offline" ||
              statusRaw === "sent" ||
              statusRaw === "no_citation"
                ? statusRaw
                : "executed";
            const citRaw =
              msg.citation && typeof msg.citation === "object" && !Array.isArray(msg.citation)
                ? normalizeCitation(msg.citation as Record<string, unknown>)
                : null;
            const defaultMessage =
              cmdRaw === "end_call"
                ? "Ending call by voice command."
                : cmdRaw === "set_audio_route"
                  ? `Audio route set to ${route ?? "speaker"}.`
                  : status === "sent"
                    ? "OEM manual emailed."
                    : status === "queued_offline"
                      ? "Manual email queued for delivery."
                      : "No verified OEM citation available to email.";
            handlers.onVoiceCommand?.({
              jobId: typeof msg.job_id === "string" && msg.job_id ? msg.job_id : undefined,
              sessionId:
                typeof msg.session_id === "string" && msg.session_id ? msg.session_id : undefined,
              assetEpoch:
                typeof msg.asset_epoch === "number" && Number.isFinite(msg.asset_epoch)
                  ? msg.asset_epoch
                  : undefined,
              command: cmdRaw,
              route,
              status,
              citation: citRaw,
              message: typeof msg.message === "string" && msg.message.trim()
                ? msg.message
                : defaultMessage,
              ts: String(msg.ts ?? new Date().toISOString()),
            });
          }
        } else if (type === "photo_analysis") {
          const citationsRaw = Array.isArray(msg.citations) ? msg.citations : [];
          handlers.onPhotoAnalysis?.({
            jobId: String(msg.job_id ?? ""),
            sessionId:
              typeof msg.session_id === "string" && msg.session_id ? msg.session_id : undefined,
            assetEpoch:
              typeof msg.asset_epoch === "number" && Number.isFinite(msg.asset_epoch)
                ? msg.asset_epoch
                : undefined,
            attachmentId: String(msg.attachment_id ?? ""),
            vendor: typeof msg.vendor === "string" && msg.vendor ? msg.vendor : undefined,
            model: typeof msg.model === "string" && msg.model ? msg.model : undefined,
            faultCode:
              typeof msg.fault_code === "string" && msg.fault_code ? msg.fault_code : undefined,
            citations: citationsRaw
              .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
              .map(normalizeCitation),
            spoken: Boolean(msg.spoken),
            conflict: msg.conflict === true,
            reconciliationRequired: msg.reconciliation_required === true,
            ts: String(msg.ts ?? new Date().toISOString()),
          });
        }
      } catch {
        if (!closedIntentionally) {
          handlers.onError?.("Malformed WebSocket frame received");
        }
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      if (closedIntentionally) return;
      handlers.onClose?.(ev.code, ev.reason || "");
    };

    ws.onerror = () => {
      if (closedIntentionally) return;
      handlers.onError?.("Field Sheet WebSocket error");
    };

    return {
      sendSheetAck: (payload: Record<string, unknown>) => {
        if (!closedIntentionally && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "sheet_ack", ...payload }));
        }
      },
      requestSnapshot: () => {
        if (!closedIntentionally && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "request_snapshot" }));
        }
      },
      sendPing: () => {
        if (!closedIntentionally && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      },
      close: () => {
        closedIntentionally = true;
        try {
          ws.close();
        } catch {
          // Ignore close errors on already-closed socket
        }
      },
    };
  }
}
