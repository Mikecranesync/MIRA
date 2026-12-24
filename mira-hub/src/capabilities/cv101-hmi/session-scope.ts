/**
 * CRA-298 (AC01, AC06, AC07, D5): Screen/session state machine, single-flight open guard,
 * 8-field session-scope isolation, reconnect-persistent holds, and teardown purge.
 */
import { CV200_NORTHWIND_ASSET_ID, CV200_NORTHWIND_UNS_PATH } from "./fixtures";
import { COPY_EMERGENCY_BANNER, COPY_STOP_MIRA_SILENT } from "./intent-gate";
import type {
  ClearanceRole,
  Cv101HmiSessionState,
  HmiSessionScope,
  HoldKind,
} from "./types";

export const CV101_EMERGENCY_HOLD_STORAGE_KEY = "mira.cv101.hmi.durableHold";

export interface DurableHoldRecord {
  readonly tenantId: string;
  readonly assetId: string;
  readonly jobId: string;
  readonly holdKind: Exclude<HoldKind, "none">;
  readonly banner: string;
}

export interface SimpleKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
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
    openCount: 0,
    queuedTurnCount: 0,
    stopAudioCount: 0,
    lastAnswer: null,
    selectedMarkerId: null,
  };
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

/**
 * Single-flight idempotent open (AC01): rapid double-taps while opening/active return
 * the same single session and never increment openCount or spawn a second session.
 */
export function openHmiSession(
  state: Cv101HmiSessionState,
  scope: HmiSessionScope,
  durableHold?: DurableHoldRecord | null,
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
    return state;
  }

  const matchingDurable =
    durableHold &&
    durableHold.tenantId === scope.tenantId &&
    durableHold.assetId === scope.assetId &&
    durableHold.jobId === scope.jobId
      ? durableHold
      : null;

  const effectiveHold: HoldKind = matchingDurable ? matchingDurable.holdKind : "none";
  const effectiveBanner = matchingDurable ? matchingDurable.banner : null;

  return {
    ...state,
    phase: effectiveHold !== "none" ? "held" : "ready",
    activeScope: { ...scope },
    holdKind: effectiveHold,
    holdBanner: effectiveBanner,
    openCount: state.openCount + 1,
    queuedTurnCount: 0,
    lastAnswer: null,
    selectedMarkerId: null,
  };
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

const HOLD_PRECEDENCE: Record<HoldKind, number> = {
  none: 0,
  local_stop: 1,
  supervisor: 2,
  emergency: 3,
};

export function applyHold(
  state: Cv101HmiSessionState,
  holdKind: Exclude<HoldKind, "none">,
  banner?: string,
): Cv101HmiSessionState {
  // Never downgrade a stronger hold (e.g. emergency -> local_stop).
  const nextHold: HoldKind =
    HOLD_PRECEDENCE[holdKind] >= HOLD_PRECEDENCE[state.holdKind] ? holdKind : state.holdKind;
  const nextBanner =
    nextHold === "emergency"
      ? banner ?? COPY_EMERGENCY_BANNER
      : nextHold === "supervisor"
        ? banner ?? "Supervisor hold active: MIRA guidance and playback are suspended until authorized clearance."
        : banner ?? COPY_STOP_MIRA_SILENT;

  return {
    ...state,
    phase: "held",
    holdKind: nextHold,
    holdBanner: nextBanner,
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
 * D5 hold-clearance authorization matrix:
 *   - Technician clears own local "Stop" silence hold only.
 *   - Supervisor / safety_owner (Mike Harper for pilot) clears supervisor & emergency holds.
 */
export function clearHold(
  state: Cv101HmiSessionState,
  actorRole: ClearanceRole,
): { readonly cleared: boolean; readonly state: Cv101HmiSessionState } {
  if (state.holdKind === "none") {
    return { cleared: true, state };
  }
  if (state.holdKind === "local_stop") {
    return {
      cleared: true,
      state: {
        ...state,
        phase: state.activeScope ? "ready" : "closed",
        holdKind: "none",
        holdBanner: null,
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

/**
 * Wipe HMI replay DOM state, queued turns, and audio on close, asset switch, sign-out, or 401/403 (AC06).
 * In-memory hold banner is cleared on asset/auth boundaries so another asset/user never sees it,
 * while durable storage keyed per (tenantId, assetId, jobId) preserves active emergency/supervisor holds on reload.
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
    queuedTurnCount: 0,
    stopAudioCount: state.stopAudioCount + 1,
    lastAnswer: null,
    selectedMarkerId: null,
  };
}

export function saveDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: { readonly tenantId: string; readonly assetId: string; readonly jobId: string },
  record: DurableHoldRecord | null,
): void {
  if (!store) return;
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    if (!record) {
      store.removeItem(key);
    } else {
      store.setItem(key, JSON.stringify(record));
    }
  } catch {
    // Storage quota/privacy errors never crash HMI UI; in-memory hold still enforces silence.
  }
}

export function loadDurableHold(
  store: SimpleKeyValueStore | null | undefined,
  scopeKey: { readonly tenantId: string; readonly assetId: string; readonly jobId: string },
): DurableHoldRecord | null {
  if (!store) return null;
  const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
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
