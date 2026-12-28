/**
 * CRA-298 (R3-F1, R3-F3, R3-F4): Server-authoritative shared hold & clearance registry
 * for CV-101 Stage 1 HMI Replay.
 *
 * Pure in-process singleton registry keyed by `(tenantId, assetId, jobId)` — zero DB schema
 * changes, zero Node built-ins. Every shared hold (`emergency` / `supervisor`) carries a
 * distinct `incidentId` and monotonic `version`; clearance requires DB-fresh supervisor or
 * safety_owner authorization AND exact `(expectedIncidentId, expectedVersion)` match.
 */
import {
  createHoldIncidentId,
  defaultHoldBanner,
  type DurableHoldStateRecord,
} from "./session-scope";
import type { ClearanceRole, HoldKind, HoldScopeKey } from "./types";

export interface ServerHoldRecord extends DurableHoldStateRecord {
  readonly authority: "server";
  readonly version: number;
  readonly updatedAt: string;
}

export type ServerHoldRaiseResult =
  | { readonly ok: true; readonly hold: ServerHoldRecord }
  | {
      readonly ok: false;
      readonly error: "unauthorized_hold" | "downgrade_rejected";
      readonly hold: ServerHoldRecord | null;
    };

export type ServerHoldClearResult =
  | { readonly ok: true; readonly hold: ServerHoldRecord }
  | {
      readonly ok: false;
      readonly error: "unauthorized_clearance" | "invalid_clearance_target" | "version_conflict";
      readonly hold: ServerHoldRecord | null;
    };

const GLOBAL_STORE_KEY = "__MIRA_CV101_HMI_SERVER_HOLDS__";

function getRegistry(): Map<string, ServerHoldRecord> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[GLOBAL_STORE_KEY] instanceof Map)) {
    g[GLOBAL_STORE_KEY] = new Map<string, ServerHoldRecord>();
  }
  return g[GLOBAL_STORE_KEY] as Map<string, ServerHoldRecord>;
}

function registryKey(scopeKey: HoldScopeKey): string {
  return `${encodeURIComponent(scopeKey.tenantId)}:${encodeURIComponent(scopeKey.assetId)}:${encodeURIComponent(scopeKey.jobId)}`;
}

const SHARED_PRECEDENCE: Record<HoldKind, number> = {
  none: 0,
  local_stop: 1,
  supervisor: 2,
  emergency: 3,
};

export function getServerHoldState(scopeKey: HoldScopeKey): ServerHoldRecord | null {
  return getRegistry().get(registryKey(scopeKey)) ?? null;
}

export function raiseServerHold(input: {
  readonly scopeKey: HoldScopeKey;
  readonly holdKind: "emergency" | "supervisor";
  readonly actorUserId: string;
  readonly actorRole: ClearanceRole;
  readonly incidentId?: string | null;
}): ServerHoldRaiseResult {
  const registry = getRegistry();
  const key = registryKey(input.scopeKey);
  const existing = registry.get(key) ?? null;

  if (
    input.holdKind === "supervisor" &&
    input.actorRole !== "supervisor" &&
    input.actorRole !== "safety_owner"
  ) {
    return { ok: false, error: "unauthorized_hold", hold: existing };
  }

  const existingActiveRank =
    existing && existing.holdKind !== "none" ? SHARED_PRECEDENCE[existing.holdKind] : 0;

  if (SHARED_PRECEDENCE[input.holdKind] < existingActiveRank) {
    return { ok: false, error: "downgrade_rejected", hold: existing };
  }

  const requestedIncidentId = input.incidentId?.trim() || "";
  // Idempotent sync of the exact same active incident (e.g. client retry/reconcile).
  if (
    existing &&
    existing.holdKind === input.holdKind &&
    requestedIncidentId.length > 0 &&
    existing.incidentId === requestedIncidentId
  ) {
    return { ok: true, hold: existing };
  }
  // Never resurrect an already-cleared incident if a stale client retries raising its old ID.
  if (
    existing &&
    existing.holdKind === "none" &&
    requestedIncidentId.length > 0 &&
    existing.clearedIncidentId === requestedIncidentId
  ) {
    return { ok: true, hold: existing };
  }

  // Distinct incidentId for every new raise (including a second emergency while one is active — R3-F4).
  const reusableIncidentId =
    requestedIncidentId.length > 0 &&
    requestedIncidentId !== existing?.incidentId &&
    requestedIncidentId !== existing?.clearedIncidentId
      ? requestedIncidentId
      : createHoldIncidentId();

  const nextVersion = (existing?.version ?? 0) + 1;
  const next: ServerHoldRecord = {
    tenantId: input.scopeKey.tenantId,
    assetId: input.scopeKey.assetId,
    jobId: input.scopeKey.jobId,
    holdKind: input.holdKind,
    banner: defaultHoldBanner(input.holdKind),
    incidentId: reusableIncidentId,
    ownerUserId: input.actorUserId,
    version: nextVersion,
    authority: "server",
    updatedAt: new Date().toISOString(),
  };
  registry.set(key, next);
  return { ok: true, hold: next };
}

export function clearServerHold(input: {
  readonly scopeKey: HoldScopeKey;
  readonly actorUserId: string;
  readonly actorRole: ClearanceRole;
  readonly expectedIncidentId: string | null | undefined;
  readonly expectedVersion: number | null | undefined;
}): ServerHoldClearResult {
  const registry = getRegistry();
  const key = registryKey(input.scopeKey);
  const existing = registry.get(key) ?? null;

  if (input.actorRole !== "supervisor" && input.actorRole !== "safety_owner") {
    return { ok: false, error: "unauthorized_clearance", hold: existing };
  }

  const expectedIncidentId =
    typeof input.expectedIncidentId === "string" ? input.expectedIncidentId.trim() : "";
  const expectedVersion =
    typeof input.expectedVersion === "number" &&
    Number.isInteger(input.expectedVersion) &&
    input.expectedVersion > 0
      ? input.expectedVersion
      : null;

  if (!expectedIncidentId || expectedVersion === null) {
    return { ok: false, error: "invalid_clearance_target", hold: existing };
  }

  if (!existing) {
    return { ok: false, error: "version_conflict", hold: null };
  }

  if (existing.holdKind === "none") {
    if (existing.clearedIncidentId === expectedIncidentId) {
      return { ok: true, hold: existing };
    }
    return { ok: false, error: "version_conflict", hold: existing };
  }

  // Atomic check against exact incident identity and version (R3-F2 + R3-F4).
  if (existing.incidentId !== expectedIncidentId || existing.version !== expectedVersion) {
    return { ok: false, error: "version_conflict", hold: existing };
  }

  const cleared: ServerHoldRecord = {
    tenantId: input.scopeKey.tenantId,
    assetId: input.scopeKey.assetId,
    jobId: input.scopeKey.jobId,
    holdKind: "none",
    banner: "",
    clearedIncidentId: existing.incidentId,
    clearedByRole: input.actorRole,
    clearedByUserId: input.actorUserId,
    version: existing.version + 1,
    authority: "server",
    updatedAt: new Date().toISOString(),
  };
  registry.set(key, cleared);
  return { ok: true, hold: cleared };
}

export function resetServerHoldsForTests(): void {
  getRegistry().clear();
}
