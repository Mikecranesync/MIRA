/**
 * CRA-298 (AC01, AC06, AC07, D5): Screen/session state machine, single-flight open guard,
 * 8-field session-scope isolation, authorized replay boundary, reconnect- & cross-tab-persistent
 * holds, owner-scoped local silence holds, and teardown purge.
 */
import {
  CV101_CANONICAL_ASSET_ID,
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

export interface DurableHoldRecord {
  readonly tenantId: string;
  readonly assetId: string;
  readonly jobId: string;
  readonly holdKind: Exclude<HoldKind, "none">;
  readonly banner: string;
  /** Initiating user ID (required for owner-scoped local_stop clearance — F8). */
  readonly ownerUserId?: string;
  /** Monotonic version for concurrent cross-tab writes/clearances (F4). */
  readonly version?: number;
  readonly updatedAt?: string;
}

export interface HoldPersistenceResult {
  readonly ok: boolean;
  readonly error?: "storage_unavailable" | "storage_write_failed" | "downgrade_rejected";
  readonly version?: number;
}

export interface SimpleKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface Cv101ReplayAuthorizationInput {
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
        | "tenant_not_authorized"
        | "tenant_not_authorized_for_trace"
        | "cross_asset_cv200_rejected"
        | "asset_not_cv101";
      readonly denyMessage: string;
    };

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
 * F1: Explicit authorized replay fixture boundary validated before rendering or turn evaluation.
 *
 * - Explicit trace override: caller tenant (when present) must match `explicitTrace.tenantId`
 *   and notebook asset metadata (when present) must not identify another asset.
 * - Authenticated Hub notebook without trace override: requires a non-empty tenantId, passes
 *   any configured tenant allowlist, and requires an explicit CV-101 asset binding (or the
 *   canonical Stage 1 standalone fixture tenant when no asset props were supplied). Returns a
 *   replay fixture scoped to that authenticated tenantId so turns execute cleanly.
 * - Unauthorized or unbound scopes return `authorized: false, trace: null` so the panel
 *   refuses cleanly without ever rendering the CV-101 garage fixture.
 */
export function resolveAuthorizedCv101Replay(
  input: Cv101ReplayAuthorizationInput,
): Cv101ReplayAuthorization {
  const tenantId = typeof input.tenantId === "string" ? input.tenantId.trim() : "";
  const allowedTenants = input.allowedTenantIds ?? [];

  if (isCv200AssetBinding(input.assetTag, input.assetId)) {
    return {
      authorized: false,
      trace: null,
      denyReason: "cross_asset_cv200_rejected",
      denyMessage:
        "CV-101 Stage 1 replay is unavailable for this notebook (bound to CV-200, not CV-101). No fixture data was loaded and no machine command was sent.",
    };
  }

  if (input.explicitTrace) {
    if (tenantId && input.explicitTrace.tenantId !== tenantId) {
      return {
        authorized: false,
        trace: null,
        denyReason: "tenant_not_authorized_for_trace",
        denyMessage:
          "CV-101 replay access denied: authenticated tenant does not match the supplied telemetry trace scope. No fixture data was loaded.",
      };
    }
    const hasAssetProp = input.assetTag !== undefined || input.assetId !== undefined;
    if (
      hasAssetProp &&
      (input.assetTag !== null || input.assetId !== null) &&
      !isCv101AssetBinding(input.assetTag, input.assetId)
    ) {
      return {
        authorized: false,
        trace: null,
        denyReason: "asset_not_cv101",
        denyMessage:
          "CV-101 replay access denied: notebook asset binding does not match CV-101. No fixture data was loaded.",
      };
    }
    return {
      authorized: true,
      trace: input.explicitTrace,
      denyReason: null,
      denyMessage: null,
    };
  }

  if (!tenantId) {
    return {
      authorized: false,
      trace: null,
      denyReason: "missing_tenant_scope",
      denyMessage:
        "CV-101 replay access unavailable: authenticated tenant scope is required. Sign in to an authorized CV-101 notebook.",
    };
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

  const hasAssetProp = input.assetTag !== undefined || input.assetId !== undefined;
  if (hasAssetProp) {
    if (!isCv101AssetBinding(input.assetTag, input.assetId)) {
      return {
        authorized: false,
        trace: null,
        denyReason: "asset_not_cv101",
        denyMessage:
          "CV-101 Stage 1 replay is only available on notebooks bound to CV-101. Bind this notebook to CV-101 to inspect replay evidence.",
      };
    }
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
    holdPersistenceWarning: null,
    scopeRejectionNotice: null,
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
}

function pickStrongestHold(
  scope: HmiSessionScope,
  inMemory: {
    readonly holdKind: HoldKind;
    readonly holdBanner: string | null;
    readonly holdScope: HoldScopeKey | null;
    readonly holdOwnerUserId: string | null;
  },
  durableShared?: DurableHoldRecord | null,
  durableLocal?: DurableHoldRecord | null,
): EffectiveHoldCandidate {
  const scopeKey = scopeToHoldScopeKey(scope);
  const candidates: EffectiveHoldCandidate[] = [];

  // 1. Retained in-memory hold (survives close/reopen when storage is unavailable or fails — F3).
  if (inMemory.holdKind !== "none" && sameHoldScope(inMemory.holdScope, scopeKey)) {
    const localOwnerMatches =
      inMemory.holdKind !== "local_stop" ||
      !inMemory.holdOwnerUserId ||
      inMemory.holdOwnerUserId === scope.userId;
    if (localOwnerMatches) {
      candidates.push({
        holdKind: inMemory.holdKind,
        banner: inMemory.holdBanner ?? defaultHoldBanner(inMemory.holdKind),
        ownerUserId: inMemory.holdOwnerUserId,
      });
    }
  }

  // 2. Shared durable hold (emergency / supervisor apply across users on same tenant/asset/job;
  //    a legacy local_stop record stored under shared key is accepted only if owner matches — F8).
  if (
    durableShared &&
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
    });
  }

  let best: EffectiveHoldCandidate = { holdKind: "none", banner: null, ownerUserId: null };
  for (const c of candidates) {
    if (HOLD_PRECEDENCE[c.holdKind] > HOLD_PRECEDENCE[best.holdKind]) {
      best = c;
    }
  }
  return best;
}

/**
 * Single-flight idempotent open (AC01): rapid double-taps while opening/active return
 * the same single session and never increment openCount or spawn a second session.
 * Reconciles retained in-memory holds (F3), shared durable holds (F4), and owner-scoped
 * local silence holds (F8).
 */
export function openHmiSession(
  state: Cv101HmiSessionState,
  scope: HmiSessionScope,
  durableHold?: DurableHoldRecord | null,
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
    holdPersistenceWarning:
      effective.holdKind !== "none" ? state.holdPersistenceWarning : null,
    scopeRejectionNotice: null,
    openCount: state.openCount + 1,
    queuedTurnCount: 0,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

/**
 * F4: Reconcile an active session against current durable holds (e.g. written by another tab)
 * before processing turns or clearing holds. Always upgrades to a stronger persisted hold
 * without ever losing an active in-memory hold on storage outage.
 */
export function reconcileSessionWithHolds(
  state: Cv101HmiSessionState,
  scope: HmiSessionScope,
  durableShared?: DurableHoldRecord | null,
  durableLocal?: DurableHoldRecord | null,
): Cv101HmiSessionState {
  const effective = pickStrongestHold(scope, state, durableShared, durableLocal);
  if (HOLD_PRECEDENCE[effective.holdKind] > HOLD_PRECEDENCE[state.holdKind]) {
    return {
      ...state,
      phase: state.phase === "closed" || state.phase === "ended" ? state.phase : "held",
      holdKind: effective.holdKind,
      holdBanner: effective.banner,
      holdScope: scopeToHoldScopeKey(scope),
      holdOwnerUserId: effective.ownerUserId,
      queuedTurnCount: 0,
      stopAudioCount: state.stopAudioCount + 1,
      lastAnswer: null,
      selectedMarkerId: null,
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
    holdPersistenceWarning: clearInMemoryHold ? null : state.holdPersistenceWarning,
    scopeRejectionNotice: null,
    queuedTurnCount: 0,
    stopAudioCount: state.stopAudioCount + 1,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

function parseHoldRecord(
  raw: string | null,
  scopeKey: HoldScopeKey,
): DurableHoldRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DurableHoldRecord>;
    if (
      parsed.tenantId === scopeKey.tenantId &&
      parsed.assetId === scopeKey.assetId &&
      parsed.jobId === scopeKey.jobId &&
      (parsed.holdKind === "local_stop" ||
        parsed.holdKind === "supervisor" ||
        parsed.holdKind === "emergency") &&
      typeof parsed.banner === "string"
    ) {
      return parsed as DurableHoldRecord;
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
 */
export function saveDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
  record: DurableHoldRecord | null,
  options?: { readonly expectedVersion?: number },
): HoldPersistenceResult {
  if (!store) return { ok: false, error: "storage_unavailable" };
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    const existing = parseHoldRecord(store.getItem(key), scopeKey);
    if (!record) {
      if (
        options?.expectedVersion !== undefined &&
        existing?.version !== undefined &&
        existing.version !== options.expectedVersion
      ) {
        return { ok: false, error: "downgrade_rejected", version: existing.version };
      }
      store.removeItem(key);
      return { ok: true };
    }
    // Never allow a lower-precedence hold (e.g. local_stop from another tab) to overwrite a stronger shared hold.
    if (existing && HOLD_PRECEDENCE[record.holdKind] < HOLD_PRECEDENCE[existing.holdKind]) {
      return { ok: false, error: "downgrade_rejected", version: existing.version };
    }
    const nextVersion = (existing?.version ?? 0) + 1;
    const toWrite: DurableHoldRecord = {
      ...record,
      banner:
        existing &&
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

export function loadDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: HoldScopeKey,
): DurableHoldRecord | null {
  if (!store) return null;
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    return parseHoldRecord(store.getItem(key), scopeKey);
  } catch {
    return null;
  }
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
    const existing = parseHoldRecord(store.getItem(key), scopeKey);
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
    const rec = parseHoldRecord(store.getItem(key), scopeKey);
    if (rec && rec.holdKind === "local_stop" && rec.ownerUserId === userId) {
      return rec;
    }
    return null;
  } catch {
    return null;
  }
}
