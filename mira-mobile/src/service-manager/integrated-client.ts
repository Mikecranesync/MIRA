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

import type { AccountScope, HoldTier, VoiceGrant } from "../plugins/service-manager-voice";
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
  type SessionHistoryItem,
} from "./state-machine";

export const KEY_LOCAL_FIXTURE_BASE_URL = "osm.local_fixture_base_url.v1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const LOCAL_FIXTURE_DEVICE_SEED_LABEL = "mira-osm-local-fixture-device-v1";
const textEncoder = new TextEncoder();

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

export interface SheetAckGrantedEvent {
  readonly renewalSeq: number;
  readonly readinessGeneration: number;
  readonly grantedAudioTtlMs: number;
  readonly grantedDisplayTtlMs: number;
  readonly serverLeaseExpiresAtMs: number;
  readonly mediaBoundaryProof: string;
}

export interface FieldSocketHandlers {
  readonly onOpen?: () => void;
  readonly onSnapshot: (frame: FieldSnapshotFrame) => void;
  readonly onSheetAckGranted?: (event: SheetAckGrantedEvent) => void;
  readonly onSheetAckRejected?: (code: string) => void;
  readonly onExternalScopeHold?: (externalLatchVersion: number) => void;
  readonly onSpokenCorrectionDetected?: (candidateId: string, correctionFenceVersion: number) => void;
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
  return { token, identity, expiresAtMonoMs };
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
  return {
    id: String(raw.id ?? raw.citation_id ?? `cit_${Date.now()}`),
    model: String(raw.model ?? raw.equipment_model ?? "Unknown OEM Model"),
    edition: String(raw.edition ?? raw.manual_edition ?? "Verified OEM Edition"),
    documentHash: String(raw.documentHash ?? raw.document_hash ?? "unverified"),
    pageLabel: String(raw.pageLabel ?? raw.page_label ?? raw.page ?? "p. 1"),
    title: String(raw.title ?? raw.section ?? "OEM Reference"),
    available: raw.available !== false,
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt : typeof raw.text === "string" ? raw.text : undefined,
    assetEpoch: Number(raw.assetEpoch ?? raw.asset_epoch ?? 0),
    effectiveFactEpoch: Number(raw.effectiveFactEpoch ?? raw.fact_epoch ?? 0),
  };
}

export function normalizeFieldSnapshotFrame(raw: Record<string, unknown>): FieldSnapshotFrame {
  const obsRaw = Array.isArray(raw.observations) ? raw.observations : undefined;
  const citRaw = Array.isArray(raw.citations) ? raw.citations : undefined;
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
  readonly localFixtureIdentity?: LocalFixtureIdentity;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => WebSocket;
}

export class HttpIntegratedServiceManagerClient implements IntegratedServiceManagerClient {
  readonly baseUrl: string;
  readonly isLocalFixture: boolean;
  private readonly identity: LocalFixtureIdentity;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private nonceCounter = 0;

  constructor(options: HttpIntegratedClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.isLocalFixture = normalizeLoopbackFixtureBaseUrl(this.baseUrl) !== null;
    this.identity = options.localFixtureIdentity ?? DEFAULT_LOCAL_FIXTURE_IDENTITY;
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

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts?: {
      readonly body?: Record<string, unknown>;
      readonly extraHeaders?: Record<string, string>;
    },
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
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: opts?.body ? rawBody : undefined,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { message: text };
      }
    }

    if (!res.ok) {
      throw new IntegratedApiError(
        res.status,
        String(parsed.detail ?? "HTTP_ERROR"),
        String(parsed.message ?? parsed.detail ?? `Request failed (${res.status})`),
      );
    }

    return {
      status: res.status,
      data: parsed as T,
      etag: res.headers.get("etag"),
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
      preferredAudioRoute: "earpiece",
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
      return {
        jobId: String(row.job_id ?? ""),
        sessionId: String(row.session_id ?? row.job_id ?? ""),
        assetLabel: String(row.asset_id ?? "Unassigned"),
        startedAtIso: String(row.created_at ?? new Date().toISOString()),
        effectiveHold: hold,
        status: hold !== "NONE" ? "held" : "settled",
      };
    });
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

  openFieldSocket(wsTicket: string, handlers: FieldSocketHandlers): FieldSocketHandle {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    // Spec §4: NEVER pass credentials in URL query string — authenticate via first frame!
    const ws = this.webSocketFactory(`${wsBase}/integrated/field`);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", ticket: wsTicket }));
      handlers.onOpen?.();
    };

    ws.onmessage = (ev: MessageEvent) => {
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
        }
      } catch {
        handlers.onError?.("Malformed WebSocket frame received");
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      handlers.onClose?.(ev.code, ev.reason || "");
    };

    ws.onerror = () => {
      handlers.onError?.("Field Sheet WebSocket error");
    };

    return {
      sendSheetAck: (payload: Record<string, unknown>) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "sheet_ack", ...payload }));
        }
      },
      requestSnapshot: () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "request_snapshot" }));
        }
      },
      sendPing: () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      },
      close: () => {
        try {
          ws.close();
        } catch {
          // Ignore close errors on already-closed socket
        }
      },
    };
  }
}
