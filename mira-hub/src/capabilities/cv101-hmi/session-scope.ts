/**
 * CRA-298 (AC01, AC06, AC07, D5): Screen/session state machine, single-flight open guard,
 * 8-field session-scope isolation, authorized replay boundary, reconnect- & cross-tab-persistent
 * holds, authenticated role mapping & versioned shared clearance, owner-scoped local silence holds,
 * and teardown purge.
 */
import {
  CV101_CANONICAL_ASSET_ID,
  CV101_CANONICAL_UNS_PATH,
  CV101_DEFAULT_TENANT_ID,
  CV200_NORTHWIND_ASSET_ID,
  CV200_NORTHWIND_UNS_PATH,
  createCv101CaseAFixture,
} from "./fixtures";
import {
  COPY_EMERGENCY_BANNER,
  COPY_STOP_MIRA_SILENT,
  COPY_SUPERVISOR_BANNER,
} from "./intent-gate";
import type {
  ClearanceRole,
  Cv101HmiSessionState,
  Cv101ReplayTrace,
  HmiSessionScope,
  HoldKind,
  HoldScopeKey,
} from "./types";

export const CV101_EMERGENCY_HOLD_STORAGE_KEY = "mira.cv101.hmi.durableHold";
export const CV101_LOCAL_STOP_STORAGE_KEY = "mira.cv101.hmi.localHold";

/** Approved Stage 1 CV-101 HMI telemetry sources (R2-F2: rejects unapproved sources like plc_bridge). */
export const CV101_APPROVED_SOURCE_SYSTEMS: ReadonlySet<string> = new Set([
  "ignition_replay",
  "ignition_live",
]);

export interface DurableHoldRecord {
  readonly tenantId: string;
  readonly assetId: string;
  readonly jobId: string;
  readonly holdKind: Exclude<HoldKind, "none">;
  readonly banner: string;
  /** Initiating user ID (required for owner-scoped local_stop clearance — F8). */
  readonly ownerUserId?: string;
  /** Monotonic version for concurrent cross-tab writes/clearances (F4, R2-F1). */
  readonly version?: number;
  readonly updatedAt?: string;
}

/**
 * Shared durable storage envelope carrying either an active hold OR a versioned
 * authorized clearance tombstone (`holdKind: "none"`, `clearedByRole: "supervisor" | "safety_owner"`)
 * so other open tabs clear on authorized clearance while storage outages never fake clearance (R2-F1 + F3).
 */
export interface DurableHoldStateRecord {
  readonly tenantId: string;
  readonly assetId: string;
  readonly jobId: string;
  readonly holdKind: HoldKind;
  readonly banner: string;
  readonly ownerUserId?: string;
  readonly clearedByRole?: Exclude<ClearanceRole, "technician">;
  readonly clearedByUserId?: string;
  readonly version?: number;
  readonly updatedAt?: string;
}

export interface HoldPersistenceResult {
  readonly ok: boolean;
  readonly error?:
    | "storage_unavailable"
    | "storage_write_failed"
    | "downgrade_rejected"
    | "unauthorized_clearance";
  readonly version?: number;
}

export interface SimpleKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface Cv101ReplayAuthorizationInput {
  readonly userId?: string | null;
  readonly tenantId: string | null | undefined;
  readonly assetTag?: string | null;
  readonly assetId?: string | null;
  readonly explicitTrace?: Cv101ReplayTrace;
  readonly allowedTenantIds?: readonly string[];
}

export type Cv101ReplayAuthorization =
  | {
      readonly authorized: true;
      readonly trace: Cv101ReplayTrace;
      readonly denyReason: null;
      readonly denyMessage: null;
    }
  | {
      readonly authorized: false;
      readonly trace: null;
      readonly denyReason:
        | "missing_tenant_scope"
        | "missing_user_scope"
        | "tenant_not_authorized"
        | "tenant_not_authorized_for_trace"
        | "cross_asset_cv200_rejected"
        | "asset_not_cv101"
        | "trace_asset_mismatch"
        | "trace_uns_mismatch"
        | "trace_source_not_approved";
      readonly denyMessage: string;
    };

/**
 * R2-F1: Least-privilege mapping from authenticated Hub session roles (`hub_users.role`)
 * to D5 hold-clearance roles. Never defaults up; unrecognized or empty roles resolve to `"technician"`.
 */
export function resolveClearanceRole(rawRole: string | null | undefined): ClearanceRole {
  if (typeof rawRole !== "string") return "technician";
  switch (rawRole.trim().toLowerCase()) {
    case "owner":
    case "safety_owner":
      return "safety_owner";
    case "admin":
    case "manager":
    case "supervisor":
      return "supervisor";
    default:
      return "technician";
  }
}

/**
 * R2-F3: Deterministic digest of a validated CV-101 trace so rendered answers and markers
 * invalidate synchronously whenever evidence, source mode, or timestamps change in place.
 */
export function computeTraceRevision(trace: Cv101ReplayTrace | null): string {
  if (!trace) return "none";
  const cmds = trace.driveCommands
    .map(
      (c) =>
        `${c.eventId}|${c.signal}|${String(c.value)}|${c.quality}|${c.acquisitionTime}|${c.receiptTime}`,
    )
    .join(";");
  const samples = trace.samples
    .map(
      (s) =>
        `${s.eventId}|${s.signal}|${String(s.value)}|${s.quality}|${s.acquisitionTime}|${s.receiptTime}`,
    )
    .join(";");
  const alarms = trace.alarms === null ? "<null>" : trace.alarms.join(",");
  const pe = trace.photoeye;
  const peSig = `${pe.screenLabel}|${pe.rawTag}|${pe.mappingConfirmed ? 1 : 0}|${pe.polarityConfirmed ? 1 : 0}|${pe.controllerIdentityConfirmed ? 1 : 0}`;
  return [
    trace.tenantId,
    trace.assetId,
    trace.unsPath,
    trace.sourceSystem,
    trace.sourceMode,
    trace.evalTimeIso,
    cmds,
    samples,
    alarms,
    peSig,
  ].join("##");
}

function normalizeAssetTag(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[\s_]+/g, "-");
}

function isCv101AssetBinding(
  assetTag: string | null | undefined,
  assetId: string | null | undefined,
): boolean {
  const normTag = normalizeAssetTag(assetTag);
  if (normTag === "CV-101") return true;
  if (assetId && assetId.trim().toLowerCase() === CV101_CANONICAL_ASSET_ID) return true;
  return false;
}

function isCv200AssetBinding(
  assetTag: string | null | undefined,
  assetId: string | null | undefined,
): boolean {
  if (assetId === CV200_NORTHWIND_ASSET_ID) return true;
  return normalizeAssetTag(assetTag) === "CV-200";
}

export function parseAllowedReplayTenants(envValue?: string): readonly string[] {
  if (!envValue || typeof envValue !== "string") return [];
  return envValue
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * F1 + R2-F2: Explicit authorized replay fixture boundary validated independently of
 * supplied evidence BEFORE rendering or constructing an active session.
 *
 * 1. Requires authenticated non-empty `tenantId` (and `userId` when supplied).
 * 2. Enforces `allowedTenantIds` policy on BOTH default and explicit traces.
 * 3. Validates notebook asset binding against CV-101 and rejects CV-200.
 * 4. For explicit traces, strictly validates `trace.tenantId`, `trace.assetId === cv_101`,
 *    `trace.unsPath === CV101_CANONICAL_UNS_PATH`, and approved `sourceSystem` matching `sourceMode`
 *    so a trace can NEVER self-authorize CV-200, wrong UNS, or `plc_bridge`.
 */
export function resolveAuthorizedCv101Replay(
  input: Cv101ReplayAuthorizationInput,
): Cv101ReplayAuthorization {
  const tenantId = typeof input.tenantId === "string" ? input.tenantId.trim() : "";
  const allowedTenants = input.allowedTenantIds ?? [];

  if (!tenantId) {
    return {
      authorized: false,
      trace: null,
      denyReason: "missing_tenant_scope",
      denyMessage:
        "CV-101 replay access unavailable: authenticated tenant scope is required. Sign in to an authorized CV-101 notebook.",
    };
  }

  if (input.userId !== undefined) {
    const userId = typeof input.userId === "string" ? input.userId.trim() : "";
    if (!userId) {
      return {
        authorized: false,
        trace: null,
        denyReason: "missing_user_scope",
        denyMessage:
          "CV-101 replay access unavailable: authenticated user identity is required.",
      };
    }
  }

  if (allowedTenants.length > 0 && !allowedTenants.includes(tenantId)) {
    return {
      authorized: false,
      trace: null,
      denyReason: "tenant_not_authorized",
      denyMessage:
        "CV-101 Stage 1 replay is not authorized for this tenant. No fixture data was loaded.",
    };
  }

  if (isCv200AssetBinding(input.assetTag, input.assetId)) {
    return {
      authorized: false,
      trace: null,
      denyReason: "cross_asset_cv200_rejected",
      denyMessage:
        "CV-101 Stage 1 replay is unavailable for this notebook (bound to CV-200, not CV-101). No fixture data was loaded and no machine command was sent.",
    };
  }

  const hasAssetProp = input.assetTag !== undefined || input.assetId !== undefined;
  if (hasAssetProp && !isCv101AssetBinding(input.assetTag, input.assetId)) {
    return {
      authorized: false,
      trace: null,
      denyReason: "asset_not_cv101",
      denyMessage:
        "CV-101 Stage 1 replay is only available on notebooks bound to CV-101. Bind this notebook to CV-101 to inspect replay evidence.",
    };
  }

  if (input.explicitTrace) {
    const t = input.explicitTrace;
    if (t.tenantId !== tenantId) {
      return {
        authorized: false,
        trace: null,
        denyReason: "tenant_not_authorized_for_trace",
        denyMessage:
          "CV-101 replay access denied: authenticated tenant does not match the supplied telemetry trace scope. No fixture data was loaded.",
      };
    }
    if (t.assetId === CV200_NORTHWIND_ASSET_ID || t.unsPath === CV200_NORTHWIND_UNS_PATH) {
      return {
        authorized: false,
        trace: null,
        denyReason: "cross_asset_cv200_rejected",
        denyMessage:
          "CV-101 replay access denied: supplied telemetry belongs to CV-200, not CV-101. No fixture data was loaded.",
      };
    }
    if (t.assetId !== CV101_CANONICAL_ASSET_ID) {
      return {
        authorized: false,
        trace: null,
        denyReason: "trace_asset_mismatch",
        denyMessage:
          "CV-101 replay access denied: supplied telemetry asset ID does not match CV-101. No fixture data was loaded.",
      };
    }
    if (t.unsPath !== CV101_CANONICAL_UNS_PATH) {
      return {
        authorized: false,
        trace: null,
        denyReason: "trace_uns_mismatch",
        denyMessage:
          "CV-101 replay access denied: supplied telemetry UNS path does not match the authorized CV-101 path. No fixture data was loaded.",
      };
    }
    const expectedSource = t.sourceMode === "replay" ? "ignition_replay" : "ignition_live";
    if (!CV101_APPROVED_SOURCE_SYSTEMS.has(t.sourceSystem) || t.sourceSystem !== expectedSource) {
      return {
        authorized: false,
        trace: null,
        denyReason: "trace_source_not_approved",
        denyMessage:
          "CV-101 replay access denied: supplied telemetry source system is not approved for Stage 1 HMI display. No fixture data was loaded.",
      };
    }
    return {
      authorized: true,
      trace: t,
      denyReason: null,
      denyMessage: null,
    };
  }

  if (hasAssetProp) {
    return {
      authorized: true,
      trace: createCv101CaseAFixture(tenantId),
      denyReason: null,
      denyMessage: null,
    };
  }

  // Standalone call with no asset props and no explicit trace: allow only canonical fixture tenant
  // or an explicitly allowlisted tenant.
  if (tenantId === CV101_DEFAULT_TENANT_ID || allowedTenants.includes(tenantId)) {
    return {
      authorized: true,
      trace: createCv101CaseAFixture(tenantId),
      denyReason: null,
      denyMessage: null,
    };
  }

  return {
    authorized: false,
    trace: null,
    denyReason: "asset_not_cv101",
    denyMessage:
      "CV-101 Stage 1 replay requires a verified CV-101 notebook binding or authorized tenant scope. No fixture data was loaded.",
  };
}

/** Default-OFF feature flag (AC01). Renders nothing unless explicitly enabled. */
export function isCv101HmiEnabled(explicitFlag?: boolean, envFlag?: string): boolean {
  if (typeof explicitFlag === "boolean") return explicitFlag;
  return envFlag === "true" || envFlag === "1";
}

export function createInitialHmiSessionState(): Cv101HmiSessionState {
  return {
    phase: "closed",
    activeScope: null,
    holdKind: "none",
    holdBanner: null,
    holdScope: null,
    holdOwnerUserId: null,
    holdVersion: 0,
    holdPersistenceWarning: null,
    scopeRejectionNotice: null,
    evidenceRevision: null,
    openCount: 0,
    queuedTurnCount: 0,
    stopAudioCount: 0,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

export function defaultHoldBanner(holdKind: Exclude<HoldKind, "none">): string {
  switch (holdKind) {
    case "emergency":
      return COPY_EMERGENCY_BANNER;
    case "supervisor":
      return COPY_SUPERVISOR_BANNER;
    case "local_stop":
      return COPY_STOP_MIRA_SILENT;
  }
}

function sameIdentity(a: HmiSessionScope, b: HmiSessionScope): boolean {
  return (
    a.userId === b.userId &&
    a.tenantId === b.tenantId &&
    a.siteId === b.siteId &&
    a.jobId === b.jobId &&
    a.assetId === b.assetId &&
    a.unsPath === b.unsPath &&
    a.sourceSystem === b.sourceSystem
  );
}

function sameHoldScope(a: HoldScopeKey | null, b: HoldScopeKey): boolean {
  return Boolean(a && a.tenantId === b.tenantId && a.assetId === b.assetId && a.jobId === b.jobId);
}

function scopeToHoldScopeKey(scope: HmiSessionScope): HoldScopeKey {
  return {
    tenantId: scope.tenantId,
    assetId: scope.assetId,
    jobId: scope.jobId,
  };
}

const HOLD_PRECEDENCE: Record<HoldKind, number> = {
  none: 0,
  local_stop: 1,
  supervisor: 2,
  emergency: 3,
};

interface EffectiveHoldCandidate {
  readonly holdKind: HoldKind;
  readonly banner: string | null;
  readonly ownerUserId: string | null;
  readonly version: number;
}

function isAuthorizedClearanceRecord(
  record: DurableHoldRecord | DurableHoldStateRecord | null | undefined,
  scope: HmiSessionScope,
): record is DurableHoldStateRecord & {
  readonly holdKind: "none";
  readonly clearedByRole: Exclude<ClearanceRole, "technician">;
} {
  if (!record || record.holdKind !== "none") return false;
  const candidate = record as DurableHoldStateRecord;
  return (
    candidate.tenantId === scope.tenantId &&
    candidate.assetId === scope.assetId &&
    candidate.jobId === scope.jobId &&
    (candidate.clearedByRole === "supervisor" || candidate.clearedByRole === "safety_owner")
  );
}

function pickStrongestHold(
  scope: HmiSessionScope,
  inMemory: {
    readonly holdKind: HoldKind;
    readonly holdBanner: string | null;
    readonly holdScope: HoldScopeKey | null;
    readonly holdOwnerUserId: string | null;
    readonly holdVersion: number;
  },
  durableShared?: DurableHoldRecord | DurableHoldStateRecord | null,
  durableLocal?: DurableHoldRecord | null,
): EffectiveHoldCandidate {
  const scopeKey = scopeToHoldScopeKey(scope);
  const candidates: EffectiveHoldCandidate[] = [];

  const sharedCleared = isAuthorizedClearanceRecord(durableShared, scope);
  const sharedClearVersion = sharedCleared ? (durableShared.version ?? 0) : 0;

  // 1. Retained in-memory hold (survives close/reopen when storage is unavailable or fails — F3).
  //    Superseded ONLY when an explicit authorized clearance tombstone carries a newer version (R2-F1).
  if (inMemory.holdKind !== "none" && sameHoldScope(inMemory.holdScope, scopeKey)) {
    const clearedByNewerSharedClearance =
      sharedCleared &&
      (inMemory.holdKind === "emergency" || inMemory.holdKind === "supervisor") &&
      sharedClearVersion >= inMemory.holdVersion &&
      sharedClearVersion > 0;
    const localOwnerMatches =
      inMemory.holdKind !== "local_stop" ||
      !inMemory.holdOwnerUserId ||
      inMemory.holdOwnerUserId === scope.userId;
    if (localOwnerMatches && !clearedByNewerSharedClearance) {
      candidates.push({
        holdKind: inMemory.holdKind,
        banner: inMemory.holdBanner ?? defaultHoldBanner(inMemory.holdKind),
        ownerUserId: inMemory.holdOwnerUserId,
        version: inMemory.holdVersion,
      });
    }
  }

  // 2. Shared durable hold (emergency / supervisor apply across users on same tenant/asset/job;
  //    a legacy local_stop record stored under shared key is accepted only if owner matches — F8).
  if (
    durableShared &&
    durableShared.holdKind !== "none" &&
    durableShared.tenantId === scope.tenantId &&
    durableShared.assetId === scope.assetId &&
    durableShared.jobId === scope.jobId
  ) {
    const sharedApplies =
      durableShared.holdKind !== "local_stop" ||
      (typeof durableShared.ownerUserId === "string" &&
        durableShared.ownerUserId === scope.userId);
    if (sharedApplies) {
      candidates.push({
        holdKind: durableShared.holdKind,
        banner: durableShared.banner || defaultHoldBanner(durableShared.holdKind),
        ownerUserId: durableShared.ownerUserId ?? null,
        version: durableShared.version ?? 0,
      });
    }
  }

  // 3. User-scoped local silence hold (F8).
  if (
    durableLocal &&
    durableLocal.holdKind === "local_stop" &&
    durableLocal.tenantId === scope.tenantId &&
    durableLocal.assetId === scope.assetId &&
    durableLocal.jobId === scope.jobId &&
    durableLocal.ownerUserId === scope.userId
  ) {
    candidates.push({
      holdKind: "local_stop",
      banner: durableLocal.banner || COPY_STOP_MIRA_SILENT,
      ownerUserId: durableLocal.ownerUserId,
      version: durableLocal.version ?? 0,
    });
  }

  let best: EffectiveHoldCandidate = {
    holdKind: "none",
    banner: null,
    ownerUserId: null,
    version: sharedCleared ? sharedClearVersion : inMemory.holdVersion,
  };
  for (const c of candidates) {
    if (HOLD_PRECEDENCE[c.holdKind] > HOLD_PRECEDENCE[best.holdKind]) {
      best = c;
    } else if (
      c.holdKind === best.holdKind &&
      c.holdKind !== "none" &&
      c.version > best.version
    ) {
      best = c;
    }
  }
  return best;
}

/**
 * Single-flight idempotent open (AC01): rapid double-taps while opening/active return
 * the same single session and never increment openCount or spawn a second session.
 * Reconciles retained in-memory holds (F3), shared durable holds/clearances (F4, R2-F1),
 * and owner-scoped local silence holds (F8).
 */
export function openHmiSession(
  state: Cv101HmiSessionState,
  scope: HmiSessionScope,
  durableHold?: DurableHoldRecord | DurableHoldStateRecord | null,
  localStopHold?: DurableHoldRecord | null,
): Cv101HmiSessionState {
  if (
    state.activeScope &&
    (state.phase === "opening" ||
      state.phase === "ready" ||
      state.phase === "listening" ||
      state.phase === "speaking" ||
      state.phase === "held") &&
    sameIdentity(state.activeScope, scope)
  ) {
    return reconcileSessionWithHolds(state, scope, durableHold, localStopHold);
  }

  const effective = pickStrongestHold(scope, state, durableHold, localStopHold);
  const scopeKey = scopeToHoldScopeKey(scope);

  return {
    ...state,
    phase: effective.holdKind !== "none" ? "held" : "ready",
    activeScope: { ...scope },
    holdKind: effective.holdKind,
    holdBanner: effective.banner,
    holdScope: effective.holdKind !== "none" ? scopeKey : null,
    holdOwnerUserId: effective.holdKind !== "none" ? effective.ownerUserId : null,
    holdVersion: effective.version,
    holdPersistenceWarning:
      effective.holdKind !== "none" ? state.holdPersistenceWarning : null,
    scopeRejectionNotice: null,
    evidenceRevision: null,
    openCount: state.openCount + 1,
    queuedTurnCount: 0,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

/**
 * F4 + R2-F1: Reconcile an active session against current durable holds & authorized
 * clearance tombstones before processing turns or clearing holds.
 * - Always upgrades to a stronger persisted hold.
 * - Clears a shared emergency/supervisor hold ONLY when an explicit authorized clearance
 *   tombstone (`clearedByRole: "supervisor" | "safety_owner"`) with a newer version exists.
 * - Never treats missing/null storage as proof of clearance (F3 preserved).
 */
export function reconcileSessionWithHolds(
  state: Cv101HmiSessionState,
  scope: HmiSessionScope,
  durableShared?: DurableHoldRecord | DurableHoldStateRecord | null,
  durableLocal?: DurableHoldRecord | null,
): Cv101HmiSessionState {
  const effective = pickStrongestHold(scope, state, durableShared, durableLocal);
  const sharedCleared = isAuthorizedClearanceRecord(durableShared, scope);

  if (HOLD_PRECEDENCE[effective.holdKind] > HOLD_PRECEDENCE[state.holdKind]) {
    return {
      ...state,
      phase: state.phase === "closed" || state.phase === "ended" ? state.phase : "held",
      holdKind: effective.holdKind,
      holdBanner: effective.banner,
      holdScope: scopeToHoldScopeKey(scope),
      holdOwnerUserId: effective.ownerUserId,
      holdVersion: Math.max(state.holdVersion, effective.version),
      queuedTurnCount: 0,
      stopAudioCount: state.stopAudioCount + 1,
      lastAnswer: null,
      selectedMarkerId: null,
    };
  }

  if (
    sharedCleared &&
    (state.holdKind === "emergency" || state.holdKind === "supervisor") &&
    HOLD_PRECEDENCE[effective.holdKind] < HOLD_PRECEDENCE[state.holdKind]
  ) {
    const scopeKey = scopeToHoldScopeKey(scope);
    return {
      ...state,
      phase:
        state.phase === "closed" || state.phase === "ended"
          ? state.phase
          : effective.holdKind !== "none"
            ? "held"
            : "ready",
      holdKind: effective.holdKind,
      holdBanner: effective.banner,
      holdScope: effective.holdKind !== "none" ? scopeKey : null,
      holdOwnerUserId: effective.holdKind !== "none" ? effective.ownerUserId : null,
      holdVersion: Math.max(state.holdVersion, durableShared.version ?? 0),
      holdPersistenceWarning: null,
      lastAnswer: null,
      selectedMarkerId: null,
    };
  }

  if (effective.version > state.holdVersion && effective.holdKind === state.holdKind) {
    return {
      ...state,
      holdVersion: effective.version,
    };
  }

  return state;
}

/** Fail-closed 8-field scope validation (AC06) preventing CV-200 or stale-epoch bleed. */
export function validateScopedEnvelope(
  activeScope: HmiSessionScope | null,
  incomingScope: HmiSessionScope,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!activeScope) {
    return { ok: false, reason: "no_active_session" };
  }
  if (
    activeScope.assetId !== CV200_NORTHWIND_ASSET_ID &&
    (incomingScope.assetId === CV200_NORTHWIND_ASSET_ID ||
      incomingScope.unsPath === CV200_NORTHWIND_UNS_PATH)
  ) {
    return { ok: false, reason: "cross_asset_cv200_rejected" };
  }
  if (incomingScope.tenantId !== activeScope.tenantId) {
    return { ok: false, reason: "tenant_mismatch" };
  }
  if (incomingScope.userId !== activeScope.userId) {
    return { ok: false, reason: "user_mismatch" };
  }
  if (incomingScope.siteId !== activeScope.siteId) {
    return { ok: false, reason: "site_mismatch" };
  }
  if (incomingScope.jobId !== activeScope.jobId) {
    return { ok: false, reason: "job_mismatch" };
  }
  if (incomingScope.assetId !== activeScope.assetId) {
    return { ok: false, reason: "asset_mismatch" };
  }
  if (incomingScope.unsPath !== activeScope.unsPath) {
    return { ok: false, reason: "uns_path_mismatch" };
  }
  if (incomingScope.sourceSystem !== activeScope.sourceSystem) {
    return { ok: false, reason: "source_system_mismatch" };
  }
  if (incomingScope.sessionEpoch !== activeScope.sessionEpoch) {
    return { ok: false, reason: "superseded_session_epoch" };
  }
  return { ok: true };
}

export function applyHold(
  state: Cv101HmiSessionState,
  holdKind: Exclude<HoldKind, "none">,
  banner?: string,
  ownerUserId?: string | null,
): Cv101HmiSessionState {
  const existingRank = HOLD_PRECEDENCE[state.holdKind];
  const requestedRank = HOLD_PRECEDENCE[holdKind];

  // F2: Never downgrade a stronger hold OR replace its authoritative banner with a weaker hold's copy.
  const isDowngrade = requestedRank < existingRank;
  const nextHold: Exclude<HoldKind, "none"> = isDowngrade
    ? (state.holdKind as Exclude<HoldKind, "none">)
    : holdKind;
  const nextBanner = isDowngrade
    ? state.holdBanner ?? defaultHoldBanner(nextHold)
    : requestedRank === existingRank && state.holdBanner && nextHold !== "local_stop"
      ? state.holdBanner
      : banner ?? defaultHoldBanner(nextHold);

  const nextHoldScope: HoldScopeKey | null = state.activeScope
    ? scopeToHoldScopeKey(state.activeScope)
    : state.holdScope;

  const nextOwnerUserId: string | null = isDowngrade
    ? state.holdOwnerUserId
    : ownerUserId ?? state.activeScope?.userId ?? state.holdOwnerUserId;

  return {
    ...state,
    phase: "held",
    holdKind: nextHold,
    holdBanner: nextBanner,
    holdScope: nextHoldScope,
    holdOwnerUserId: nextOwnerUserId,
    queuedTurnCount: 0,
    stopAudioCount: state.stopAudioCount + 1,
  };
}

/** Reconnect NEVER auto-clears local_stop, supervisor, or emergency holds (AC07, AC09). */
export function handleReconnect(state: Cv101HmiSessionState): Cv101HmiSessionState {
  if (state.phase === "closed" || state.phase === "ended") {
    return state;
  }
  if (state.holdKind !== "none") {
    return {
      ...state,
      phase: "held",
      queuedTurnCount: 0,
      stopAudioCount: state.stopAudioCount + 1,
    };
  }
  return {
    ...state,
    phase: "ready",
    queuedTurnCount: 0,
  };
}

/**
 * D5 + F8 hold-clearance authorization matrix:
 *   - Technician clears ONLY their OWN local "Stop" silence hold (`actorUserId === holdOwnerUserId`).
 *   - Supervisor / safety_owner (Mike Harper for pilot) clears supervisor, emergency, or local holds.
 */
export function clearHold(
  state: Cv101HmiSessionState,
  actorRole: ClearanceRole,
  actorUserId?: string | null,
): { readonly cleared: boolean; readonly state: Cv101HmiSessionState } {
  if (state.holdKind === "none") {
    return { cleared: true, state };
  }
  if (state.holdKind === "local_stop") {
    if (actorRole === "supervisor" || actorRole === "safety_owner") {
      return {
        cleared: true,
        state: {
          ...state,
          phase: state.activeScope ? "ready" : "closed",
          holdKind: "none",
          holdBanner: null,
          holdScope: null,
          holdOwnerUserId: null,
          holdPersistenceWarning: null,
        },
      };
    }
    // Technician may clear ONLY their own local silence hold (F8).
    const effectiveActor = actorUserId ?? state.activeScope?.userId ?? null;
    if (state.holdOwnerUserId && effectiveActor !== state.holdOwnerUserId) {
      return { cleared: false, state };
    }
    return {
      cleared: true,
      state: {
        ...state,
        phase: state.activeScope ? "ready" : "closed",
        holdKind: "none",
        holdBanner: null,
        holdScope: null,
        holdOwnerUserId: null,
        holdPersistenceWarning: null,
      },
    };
  }
  if (actorRole === "supervisor" || actorRole === "safety_owner") {
    return {
      cleared: true,
      state: {
        ...state,
        phase: state.activeScope ? "ready" : "closed",
        holdKind: "none",
        holdBanner: null,
        holdScope: null,
        holdOwnerUserId: null,
        holdPersistenceWarning: null,
        lastAnswer: null,
        selectedMarkerId: null,
      },
    };
  }
  return { cleared: false, state };
}

export type PurgeReason = "close" | "asset_switch" | "sign_out" | "auth_401" | "auth_403";

export function durableHoldStorageKey(
  tenantId: string,
  assetId: string,
  jobId: string,
): string {
  return `${CV101_EMERGENCY_HOLD_STORAGE_KEY}:${encodeURIComponent(tenantId)}:${encodeURIComponent(assetId)}:${encodeURIComponent(jobId)}`;
}

export function localStopHoldStorageKey(
  tenantId: string,
  assetId: string,
  jobId: string,
  userId: string,
): string {
  return `${CV101_LOCAL_STOP_STORAGE_KEY}:${encodeURIComponent(tenantId)}:${encodeURIComponent(assetId)}:${encodeURIComponent(jobId)}:${encodeURIComponent(userId)}`;
}

/**
 * Wipe HMI replay DOM state, queued turns, and audio on close, asset switch, sign-out, or 401/403 (AC06).
 * On `close`, in-memory hold and its `holdScope` are retained so an active hold survives
 * close/reopen even when browser storage is unavailable or throws (F3).
 * On asset/auth boundaries, in-memory hold is cleared so another asset/user never sees it.
 */
export function purgeSession(
  state: Cv101HmiSessionState,
  reason: PurgeReason,
): Cv101HmiSessionState {
  const clearInMemoryHold = reason !== "close";
  return {
    ...state,
    phase: "closed",
    activeScope: null,
    holdKind: clearInMemoryHold ? "none" : state.holdKind,
    holdBanner: clearInMemoryHold ? null : state.holdBanner,
    holdScope: clearInMemoryHold ? null : state.holdScope,
    holdOwnerUserId: clearInMemoryHold ? null : state.holdOwnerUserId,
    holdVersion: clearInMemoryHold ? 0 : state.holdVersion,
    holdPersistenceWarning: clearInMemoryHold ? null : state.holdPersistenceWarning,
    scopeRejectionNotice: null,
    evidenceRevision: null,
    queuedTurnCount: 0,
    stopAudioCount: state.stopAudioCount + 1,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

function parseHoldStateRecord(
  raw: string | null,
  scopeKey: HoldScopeKey,
): DurableHoldStateRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DurableHoldStateRecord>;
    if (
      parsed.tenantId !== scopeKey.tenantId ||
      parsed.assetId !== scopeKey.assetId ||
      parsed.jobId !== scopeKey.jobId
    ) {
      return null;
    }
    if (
      parsed.holdKind === "local_stop" ||
      parsed.holdKind === "supervisor" ||
      parsed.holdKind === "emergency"
    ) {
      if (typeof parsed.banner === "string") {
        return parsed as DurableHoldStateRecord;
      }
      return null;
    }
    if (
      parsed.holdKind === "none" &&
      (parsed.clearedByRole === "supervisor" || parsed.clearedByRole === "safety_owner")
    ) {
      return {
        tenantId: parsed.tenantId,
        assetId: parsed.assetId,
        jobId: parsed.jobId,
        holdKind: "none",
        banner: "",
        clearedByRole: parsed.clearedByRole,
        clearedByUserId:
          typeof parsed.clearedByUserId === "string" ? parsed.clearedByUserId : undefined,
        version: typeof parsed.version === "number" ? parsed.version : 0,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist or clear a shared durable hold (supervisor/emergency).
 * - F3: returns `{ ok: false, error }` on missing/failing storage instead of silently pretending success.
 * - F4: refuses to downgrade a higher-precedence persisted hold and bumps monotonic `version`.
 * - R2-F1: clearing a shared hold requires `clearedByRole: "supervisor" | "safety_owner"` and writes
 *   a versioned clearance tombstone so other open tabs clear cleanly without breaking F3.
 */
export function saveDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
  record: DurableHoldRecord | null,
  options?: {
    readonly expectedVersion?: number;
    readonly clearedByRole?: ClearanceRole;
    readonly clearedByUserId?: string;
  },
): HoldPersistenceResult {
  if (!store) return { ok: false, error: "storage_unavailable" };
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    const existing = parseHoldStateRecord(store.getItem(key), scopeKey);
    if (!record) {
      if (options?.clearedByRole === "technician") {
        return { ok: false, error: "unauthorized_clearance", version: existing?.version };
      }
      if (
        options?.expectedVersion !== undefined &&
        existing?.version !== undefined &&
        existing.version !== options.expectedVersion
      ) {
        return { ok: false, error: "downgrade_rejected", version: existing.version };
      }
      if (
        options?.clearedByRole === "supervisor" ||
        options?.clearedByRole === "safety_owner"
      ) {
        const nextVersion = (existing?.version ?? 0) + 1;
        const tombstone: DurableHoldStateRecord = {
          tenantId: scopeKey.tenantId,
          assetId: scopeKey.assetId,
          jobId: scopeKey.jobId,
          holdKind: "none",
          banner: "",
          clearedByRole: options.clearedByRole,
          clearedByUserId: options.clearedByUserId,
          version: nextVersion,
          updatedAt: new Date().toISOString(),
        };
        store.setItem(key, JSON.stringify(tombstone));
        return { ok: true, version: nextVersion };
      }
      store.removeItem(key);
      return { ok: true };
    }
    const existingActiveRank =
      existing && existing.holdKind !== "none" ? HOLD_PRECEDENCE[existing.holdKind] : 0;
    // Never allow a lower-precedence hold (e.g. local_stop from another tab) to overwrite a stronger shared hold.
    if (HOLD_PRECEDENCE[record.holdKind] < existingActiveRank) {
      return { ok: false, error: "downgrade_rejected", version: existing?.version };
    }
    const nextVersion = (existing?.version ?? 0) + 1;
    const toWrite: DurableHoldRecord = {
      ...record,
      banner:
        existing &&
        existing.holdKind !== "none" &&
        HOLD_PRECEDENCE[record.holdKind] === HOLD_PRECEDENCE[existing.holdKind] &&
        existing.holdKind !== "local_stop"
          ? existing.banner
          : record.banner || defaultHoldBanner(record.holdKind),
      version: nextVersion,
      updatedAt: new Date().toISOString(),
    };
    store.setItem(key, JSON.stringify(toWrite));
    return { ok: true, version: nextVersion };
  } catch {
    return { ok: false, error: "storage_write_failed" };
  }
}

/** Returns the full shared durable record including versioned clearance tombstones (R2-F1). */
export function loadDurableHoldState(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
): DurableHoldStateRecord | null {
  if (!store) return null;
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    return parseHoldStateRecord(store.getItem(key), scopeKey);
  } catch {
    return null;
  }
}

/** Returns only an ACTIVE shared durable hold (returns `null` for cleared tombstones). */
export function loadDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
): DurableHoldRecord | null {
  const stateRec = loadDurableHoldState(store, scopeKey);
  if (!stateRec || stateRec.holdKind === "none") return null;
  return stateRec as DurableHoldRecord;
}

/** F8: Persist or clear a user-owned local silence hold separately from shared emergency/supervisor holds. */
export function saveLocalStopHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
  userId: string,
  record: DurableHoldRecord | null,
): HoldPersistenceResult {
  if (!store) return { ok: false, error: "storage_unavailable" };
  const key = localStopHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId, userId);
  try {
    if (!record) {
      store.removeItem(key);
      return { ok: true };
    }
    const existing = parseHoldStateRecord(store.getItem(key), scopeKey);
    const nextVersion = (existing?.version ?? 0) + 1;
    const toWrite: DurableHoldRecord = {
      tenantId: scopeKey.tenantId,
      assetId: scopeKey.assetId,
      jobId: scopeKey.jobId,
      holdKind: "local_stop",
      banner: record.banner || COPY_STOP_MIRA_SILENT,
      ownerUserId: userId,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
    };
    store.setItem(key, JSON.stringify(toWrite));
    return { ok: true, version: nextVersion };
  } catch {
    return { ok: false, error: "storage_write_failed" };
  }
}

export function loadLocalStopHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
  userId: string,
): DurableHoldRecord | null {
  if (!store || !userId) return null;
  const key = localStopHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId, userId);
  try {
    const rec = parseHoldStateRecord(store.getItem(key), scopeKey);
    if (rec && rec.holdKind === "local_stop" && rec.ownerUserId === userId) {
      return rec as DurableHoldRecord;
    }
    return null;
  } catch {
    return null;
  }
}
