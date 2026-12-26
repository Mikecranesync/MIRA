/**
 * Local fail-closed storage, canonical domain-separated length-prefixed HMAC keys,
 * recovery receipts, crash sentinels, per-tenant device fences, per-job correction
 * markers, ordinary private notes, and independent monotonic safety escalations
 * (Spec §4 & §5).
 */

import type { AccountScope, HoldTier } from "../plugins/service-manager-voice";

// ---------------------------------------------------------------------------
// Canonical domain-separated length-prefixed HMAC (prevents tuple collisions
// such as ("ab","c","12") vs ("a","bc","12")).
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();

export function encodeLengthPrefixedTuple(domainTag: string, parts: readonly string[]): Uint8Array {
  const encodedParts = [textEncoder.encode(domainTag), ...parts.map((p) => textEncoder.encode(p))];
  let totalBytes = 0;
  for (const buf of encodedParts) {
    totalBytes += 4 + buf.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const buf of encodedParts) {
    view.setUint32(offset, buf.byteLength, false); // uint32be
    offset += 4;
    out.set(buf, offset);
    offset += buf.byteLength;
  }
  return out;
}

/**
 * Pure deterministic SHA-256 + HMAC-SHA256 implementation (zero async dependency
 * so synchronous fail-closed storage paths and unit tests work identically in
 * Node, jsdom, and Android WebView without requiring crypto.subtle).
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256(data: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLen = data.byteLength * 8;
  const paddedLen = Math.ceil((data.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j++) {
      w[j] = view.getUint32(i + j * 4, false);
    }
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
      const s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[j] + w[j]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  return sha256(data);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function sha256Hex(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
  return bytesToHex(sha256(bytes));
}

export function hmacSha256BytesHex(keyBytesInput: Uint8Array, payload: Uint8Array): string {
  let keyBytes = keyBytesInput;
  if (keyBytes.byteLength > 64) {
    keyBytes = sha256(keyBytes);
  }
  const blockKey = new Uint8Array(64);
  blockKey.set(keyBytes);
  const oPad = new Uint8Array(64);
  const iPad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    oPad[i] = blockKey[i] ^ 0x5c;
    iPad[i] = blockKey[i] ^ 0x36;
  }
  const inner = new Uint8Array(64 + payload.byteLength);
  inner.set(iPad);
  inner.set(payload, 64);
  const innerHash = sha256(inner);

  const outer = new Uint8Array(64 + 32);
  outer.set(oPad);
  outer.set(innerHash, 64);
  return bytesToHex(sha256(outer));
}

export function hmacSha256Hex(keyStr: string, payload: Uint8Array): string {
  return hmacSha256BytesHex(textEncoder.encode(keyStr), payload);
}

export function deriveCanonicalHmacKey(
  devicePepper: string,
  domainTag: string,
  parts: readonly string[],
): string {
  return hmacSha256Hex(devicePepper, encodeLengthPrefixedTuple(domainTag, parts));
}

// ---------------------------------------------------------------------------
// Storage Types
// ---------------------------------------------------------------------------

export interface StorageBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class InMemoryStorageBackend implements StorageBackend {
  private readonly map = new Map<string, string>();
  /** Set true in tests to simulate full-disk / Keystore write failure. */
  simulateWriteFailure = false;
  simulateReadCorruptKeys = new Set<string>();

  getItem(key: string): string | null {
    if (this.simulateReadCorruptKeys.has(key)) {
      return "{corrupt-json";
    }
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.simulateWriteFailure) {
      throw new Error("ENOSPC: simulated full disk");
    }
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    if (this.simulateWriteFailure) {
      throw new Error("ENOSPC: simulated delete failure");
    }
    this.map.delete(key);
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.map.entries());
  }
}

export class PersistentStorageBackend implements StorageBackend {
  private readonly fallback = new Map<string, string>();
  private readonly mirrorPrefix: string;

  constructor(mirrorPrefix = "flm_osm:") {
    this.mirrorPrefix = mirrorPrefix;
  }

  private getWebStorage(): Storage | null {
    try {
      if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
        return globalThis.localStorage;
      }
    } catch {
      // Storage unavailable (private mode / restricted WebView) -> fallback map
    }
    return null;
  }

  getItem(key: string): string | null {
    const store = this.getWebStorage();
    if (store) {
      try {
        return store.getItem(`${this.mirrorPrefix}${key}`);
      } catch {
        // Fall through to memory cache
      }
    }
    return this.fallback.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.fallback.set(key, value);
    const store = this.getWebStorage();
    if (store) {
      store.setItem(`${this.mirrorPrefix}${key}`, value);
    }
  }

  removeItem(key: string): void {
    this.fallback.delete(key);
    const store = this.getWebStorage();
    if (store) {
      store.removeItem(`${this.mirrorPrefix}${key}`);
    }
  }
}

export interface CleanShutdownReceipt {
  readonly sessionBootEpoch: number;
  readonly savedAtMs: number;
}

export interface ActiveSessionSentinel {
  readonly active: boolean;
  readonly opaqueTenantHmac: string;
  readonly sessionInstanceId: string;
  readonly opaqueSessionFenceId?: string;
  readonly opaqueOriginatingAccountHmac?: string;
  readonly sessionBootEpoch?: number;
}

export interface UnresolvedTenantFenceEntry {
  readonly opaqueSessionFenceId: string;
  readonly opaqueOriginatingAccountHmac: string;
  readonly sessionBootEpoch: number;
  readonly promotedAtMs: number;
}

export type CorrectionSlotStatus =
  | "armed"
  | "saving"
  | "pending"
  | "failed"
  | "conflict_409"
  | "unresolved_offline_correction";

export interface UnresolvedCorrectionSlot {
  readonly baseRev: number;
  readonly baseFactEpoch: number;
  readonly status: CorrectionSlotStatus;
}

export interface PendingPrivateNote {
  readonly operationId: string;
  readonly jobId: string;
  readonly text: string;
  readonly createdAtMs: number;
  readonly saveStatus: "saving" | "pending" | "saved" | "failed";
}

export interface PendingSafetyEscalationEntry {
  readonly escalationSeq: number;
  readonly reportedSiteId: string | null;
  readonly reportedAssetId: string | null;
  readonly reportedAssetEpoch: number | null;
  readonly scopeProvenance: "exact" | "reconstruct_all_historical_scopes";
  readonly holdTier: HoldTier;
  readonly createdAtMs: number;
}

export interface ReconciliationSubmission {
  readonly tenantId: string;
  readonly userId: string;
  readonly priorBootEpoch: number;
  readonly recoveryGeneration: number;
  readonly confirmedClean: boolean;
  readonly reportedHazards: readonly {
    readonly jobIds: readonly string[] | "all_plausible_window_jobs";
    readonly scopeProvenance: "exact" | "reconstruct_all_historical_scopes";
    readonly escalationSeq?: number;
    readonly details: string;
  }[];
  readonly reportedCorrections: readonly {
    readonly jobIds: readonly string[] | "all_plausible_window_jobs";
    readonly details: string;
  }[];
  readonly submittedSafetyEventSeq: number;
}

export interface SessionBootEvaluation {
  readonly allowedToWork: boolean;
  readonly reconciliationRequired: boolean;
  readonly tenantFenceBlocked: boolean;
  readonly deviceFenceCorrupt: boolean;
  readonly reason: string | null;
}

const MAX_CORRECTION_SLOTS = 32;
const KEY_ACTIVE_SENTINEL = "osm.active_session_sentinel.v1";
const KEY_TENANT_FENCES = "osm.unresolved_device_tenant_fences.v1";
const KEY_CORRECTION_TABLE = "osm.unresolved_correction_flags.v1";
const KEY_PRIVATE_NOTES = "osm.pending_private_notes.v1";
const KEY_SAFETY_ESCALATIONS = "osm.pending_safety_escalation.v1";
const KEY_DEVICE_SCOPE_INDEX = "osm.device_scope_hold_index.v1";
const KEY_RECEIPTS = "osm.clean_shutdown_receipts.v1";
const KEY_ACCOUNT_INIT = "osm.account_session_initialized.v1";
const KEY_META = "osm.safety_meta.v1";

interface SafetyMeta {
  localSafetyEventSeq: number;
  unverifiedSafetyWriteOccurred: boolean;
  reconciliationRequired: boolean;
  deviceFenceCorrupt: boolean;
}

/**
 * Local fail-closed store implementing Spec §4 and §5 invariants:
 * - Domain-separated length-prefixed HMAC keys for every account/job/tenant tuple
 * - Separate `active_session_sentinel` vs `unresolved_device_tenant_fences`
 * - Separate `unresolved_correction_flags` vs `pending_private_notes`
 * - Independent `pending_safety_escalation` keyed by monotonic `escalation_seq` (`localSafetyEventSeq`)
 * - Opaque device-local scope hold index (zero user_id, zero job_id, zero PII)
 */
export class ServiceManagerLocalStore {
  private readonly backend: StorageBackend;
  private readonly devicePepper: string;
  private readonly sessionInstanceId: string;
  private meta: SafetyMeta = {
    localSafetyEventSeq: 0,
    unverifiedSafetyWriteOccurred: false,
    reconciliationRequired: false,
    deviceFenceCorrupt: false,
  };

  constructor(
    backend: StorageBackend,
    devicePepper = "flm-keystore-device-pepper-v1",
    sessionInstanceId = `proc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
  ) {
    this.backend = backend;
    this.devicePepper = devicePepper;
    this.sessionInstanceId = sessionInstanceId;
    this.loadMeta();
  }

  private loadMeta(): void {
    try {
      const raw = this.backend.getItem(KEY_META);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SafetyMeta>;
        this.meta = {
          localSafetyEventSeq: typeof parsed.localSafetyEventSeq === "number" ? parsed.localSafetyEventSeq : 0,
          unverifiedSafetyWriteOccurred: Boolean(parsed.unverifiedSafetyWriteOccurred),
          reconciliationRequired: Boolean(parsed.reconciliationRequired),
          deviceFenceCorrupt: Boolean(parsed.deviceFenceCorrupt),
        };
      }
    } catch {
      this.meta.deviceFenceCorrupt = true;
      this.meta.reconciliationRequired = true;
    }
  }

  private persistMeta(): boolean {
    try {
      this.backend.setItem(KEY_META, JSON.stringify(this.meta));
      return true;
    } catch {
      this.meta.localSafetyEventSeq += 1;
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.meta.reconciliationRequired = true;
      return false;
    }
  }

  private readJsonRecord<T>(key: string): { ok: true; data: Record<string, T> } | { ok: false } {
    try {
      const raw = this.backend.getItem(key);
      if (!raw) return { ok: true, data: {} };
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false };
      }
      return { ok: true, data: parsed as Record<string, T> };
    } catch {
      return { ok: false };
    }
  }

  private writeJsonRecord<T>(key: string, data: Record<string, T>): boolean {
    try {
      const serialized = JSON.stringify(data);
      this.backend.setItem(key, serialized);
      // Verify read-back
      const verify = this.backend.getItem(key);
      return verify === serialized;
    } catch {
      return false;
    }
  }

  // ---- Canonical HMAC Key Helpers ----

  receiptKey(scope: AccountScope): string {
    return deriveCanonicalHmacKey(this.devicePepper, "clean_shutdown_receipt:v1", [
      scope.tenantId,
      scope.userId,
    ]);
  }

  tenantFenceKey(tenantId: string): string {
    return deriveCanonicalHmacKey(this.devicePepper, "device_dirty_tenant:v1", [tenantId]);
  }

  correctionMarkerKey(scope: AccountScope, jobId: string): string {
    return deriveCanonicalHmacKey(this.devicePepper, "unresolved_correction_marker:v1", [
      scope.tenantId,
      scope.userId,
      jobId,
    ]);
  }

  safetyEscalationKey(scope: AccountScope, jobId: string): string {
    return deriveCanonicalHmacKey(this.devicePepper, "pending_safety_escalation:v1", [
      scope.tenantId,
      scope.userId,
      jobId,
    ]);
  }

  deviceScopeHoldKey(
    tenantId: string,
    siteId?: string | null,
    assetId?: string | null,
  ): string {
    if (siteId && assetId) {
      return deriveCanonicalHmacKey(this.devicePepper, "device_scope_hold:asset:v1", [
        tenantId,
        siteId,
        assetId,
      ]);
    }
    if (siteId) {
      return deriveCanonicalHmacKey(this.devicePepper, "device_scope_hold:site:v1", [
        tenantId,
        siteId,
      ]);
    }
    return deriveCanonicalHmacKey(this.devicePepper, "device_scope_hold:tenant:v1", [tenantId]);
  }

  // ---- State Inspection ----

  getLocalSafetyEventSeq(): number {
    return this.meta.localSafetyEventSeq;
  }

  isUnverifiedSafetyWriteOccurred(): boolean {
    return this.meta.unverifiedSafetyWriteOccurred;
  }

  isReconciliationRequired(): boolean {
    return this.meta.reconciliationRequired;
  }

  isDeviceFenceCorrupt(): boolean {
    return this.meta.deviceFenceCorrupt;
  }

  // ---- Startup Crash Promotion & Boot Receipt Verification ----

  /**
   * Step (a) of session start: if a prior process (or same-process dirty account switch)
   * left `active_session_sentinel.active === true`, atomically promote a per-session
   * fence entry bound to `(opaqueSessionFenceId, opaqueOriginatingAccountHmac, sessionBootEpoch)`
   * into `unresolved_device_tenant_fences` before reuse.
   */
  promoteCrashedSentinelIfAny(opts?: { readonly forcePromoteActiveForScope?: AccountScope }): boolean {
    try {
      const raw = this.backend.getItem(KEY_ACTIVE_SENTINEL);
      if (!raw) return true;
      const sentinel = JSON.parse(raw) as ActiveSessionSentinel;
      const originatingAccountHmac =
        sentinel.opaqueOriginatingAccountHmac ?? sentinel.opaqueTenantHmac;
      const switchingAccountDirty =
        opts?.forcePromoteActiveForScope !== undefined &&
        originatingAccountHmac !== this.receiptKey(opts.forcePromoteActiveForScope);
      if (
        sentinel.active &&
        (sentinel.sessionInstanceId !== this.sessionInstanceId || switchingAccountDirty)
      ) {
        const fences = this.readJsonRecord<UnresolvedTenantFenceEntry[] | boolean>(KEY_TENANT_FENCES);
        if (!fences.ok) {
          this.meta.deviceFenceCorrupt = true;
          this.meta.reconciliationRequired = true;
          this.persistMeta();
          return false;
        }
        const existingRaw = fences.data[sentinel.opaqueTenantHmac];
        const list: UnresolvedTenantFenceEntry[] = Array.isArray(existingRaw)
          ? [...existingRaw]
          : [];
        const fenceId =
          sentinel.opaqueSessionFenceId ??
          `fence_${sentinel.sessionInstanceId}_${sentinel.sessionBootEpoch ?? 0}`;
        if (!list.some((entry) => entry.opaqueSessionFenceId === fenceId)) {
          list.push({
            opaqueSessionFenceId: fenceId,
            opaqueOriginatingAccountHmac: originatingAccountHmac,
            sessionBootEpoch: sentinel.sessionBootEpoch ?? 0,
            promotedAtMs: Date.now(),
          });
        }
        fences.data[sentinel.opaqueTenantHmac] = list;
        if (!this.writeJsonRecord(KEY_TENANT_FENCES, fences.data)) {
          this.meta.deviceFenceCorrupt = true;
          this.meta.reconciliationRequired = true;
          this.persistMeta();
          return false;
        }
      }
      return true;
    } catch {
      this.meta.deviceFenceCorrupt = true;
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return false;
    }
  }

  listUnresolvedTenantFences(tenantId: string): readonly UnresolvedTenantFenceEntry[] {
    if (this.meta.deviceFenceCorrupt) return [];
    const fences = this.readJsonRecord<UnresolvedTenantFenceEntry[] | boolean>(KEY_TENANT_FENCES);
    if (!fences.ok) {
      this.meta.deviceFenceCorrupt = true;
      return [];
    }
    const val = fences.data[this.tenantFenceKey(tenantId)];
    if (Array.isArray(val)) return val;
    if (val === true) {
      return [
        {
          opaqueSessionFenceId: "legacy_boolean_fence",
          opaqueOriginatingAccountHmac: this.tenantFenceKey(tenantId),
          sessionBootEpoch: 0,
          promotedAtMs: 0,
        },
      ];
    }
    return [];
  }

  hasUnresolvedTenantFence(tenantId: string): boolean {
    if (this.meta.deviceFenceCorrupt) return true;
    const fences = this.readJsonRecord<UnresolvedTenantFenceEntry[] | boolean>(KEY_TENANT_FENCES);
    if (!fences.ok) {
      this.meta.deviceFenceCorrupt = true;
      return true;
    }
    const val = fences.data[this.tenantFenceKey(tenantId)];
    if (Array.isArray(val)) return val.length > 0;
    return Boolean(val);
  }

  /**
   * Clears unresolved tenant fence entries authorized for the caller:
   * - Supervisor/admin (`isSupervisor: true`) may clear all or a targeted fence entry.
   * - Non-supervisor caller (`callerScope`) may ONLY clear entries originated by their own
   *   `opaqueOriginatingAccountHmac` (Spec §4: Operator 2 cannot clear Operator 1's fence!).
   */
  clearTenantFence(
    tenantId: string,
    opts?: {
      readonly callerScope?: AccountScope;
      readonly isSupervisor?: boolean;
      readonly opaqueSessionFenceId?: string;
    },
  ): boolean {
    const fences = this.readJsonRecord<UnresolvedTenantFenceEntry[] | boolean>(KEY_TENANT_FENCES);
    if (!fences.ok) return false;
    const tKey = this.tenantFenceKey(tenantId);
    const val = fences.data[tKey];
    if (!val) return true;

    const isSupervisor = opts?.isSupervisor ?? (opts?.callerScope === undefined);
    if (isSupervisor && !opts?.opaqueSessionFenceId) {
      delete fences.data[tKey];
      return this.writeJsonRecord(KEY_TENANT_FENCES, fences.data);
    }

    const entries: UnresolvedTenantFenceEntry[] = Array.isArray(val)
      ? val
      : [
          {
            opaqueSessionFenceId: "legacy_boolean_fence",
            opaqueOriginatingAccountHmac: tKey,
            sessionBootEpoch: 0,
            promotedAtMs: 0,
          },
        ];
    const callerHmac = opts?.callerScope ? this.receiptKey(opts.callerScope) : null;
    const remaining = entries.filter((entry) => {
      if (opts?.opaqueSessionFenceId && entry.opaqueSessionFenceId !== opts.opaqueSessionFenceId) {
        return true;
      }
      if (isSupervisor) return false;
      if (callerHmac && entry.opaqueOriginatingAccountHmac === callerHmac) return false;
      return true;
    });

    if (remaining.length === entries.length) {
      return false;
    }
    if (remaining.length === 0) {
      delete fences.data[tKey];
    } else {
      fences.data[tKey] = remaining;
    }
    return this.writeJsonRecord(KEY_TENANT_FENCES, fences.data);
  }

  /**
   * Evaluates session start (Spec §4):
   * - Promotes any crashed prior sentinel into `unresolved_device_tenant_fences`
   * - Checks tenant fence & corrupt state
   * - Verifies single-use `clean_shutdown_receipt` against `expectedServerBootEpoch`
   *   (unless `firstBootVerified === true` AND no local prior initialization)
   * - Consumes the local receipt and sets `active_session_sentinel = { active: true, ... }`
   */
  beginAuthenticatedSession(opts: {
    readonly scope: AccountScope;
    readonly expectedServerBootEpoch: number;
    readonly firstBootVerified: boolean;
  }): SessionBootEvaluation {
    this.promoteCrashedSentinelIfAny({ forcePromoteActiveForScope: opts.scope });

    if (this.meta.deviceFenceCorrupt) {
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return {
        allowedToWork: false,
        reconciliationRequired: true,
        tenantFenceBlocked: true,
        deviceFenceCorrupt: true,
        reason: "device_fence_corrupt",
      };
    }

    if (this.hasUnresolvedTenantFence(opts.scope.tenantId)) {
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return {
        allowedToWork: false,
        reconciliationRequired: true,
        tenantFenceBlocked: true,
        deviceFenceCorrupt: false,
        reason: "unresolved_device_tenant_fence",
      };
    }

    const rKey = this.receiptKey(opts.scope);
    const receipts = this.readJsonRecord<CleanShutdownReceipt>(KEY_RECEIPTS);
    const initRecs = this.readJsonRecord<boolean>(KEY_ACCOUNT_INIT);
    if (!receipts.ok || !initRecs.ok) {
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return {
        allowedToWork: false,
        reconciliationRequired: true,
        tenantFenceBlocked: false,
        deviceFenceCorrupt: true,
        reason: "receipt_store_corrupt",
      };
    }

    const hadPriorInit = Boolean(initRecs.data[rKey]);
    const receipt = receipts.data[rKey];
    const isVerifiedFirstBoot = opts.firstBootVerified && !hadPriorInit && !receipt;

    if (!isVerifiedFirstBoot) {
      if (!receipt || receipt.sessionBootEpoch !== opts.expectedServerBootEpoch) {
        this.meta.reconciliationRequired = true;
        this.persistMeta();
        return {
          allowedToWork: false,
          reconciliationRequired: true,
          tenantFenceBlocked: false,
          deviceFenceCorrupt: false,
          reason: receipt ? "boot_epoch_mismatch" : "missing_clean_shutdown_receipt",
        };
      }
      // Atomically consume single-use receipt
      delete receipts.data[rKey];
      if (!this.writeJsonRecord(KEY_RECEIPTS, receipts.data)) {
        this.meta.localSafetyEventSeq += 1;
        this.meta.unverifiedSafetyWriteOccurred = true;
        this.meta.reconciliationRequired = true;
        this.persistMeta();
        return {
          allowedToWork: false,
          reconciliationRequired: true,
          tenantFenceBlocked: false,
          deviceFenceCorrupt: false,
          reason: "receipt_consume_failed",
        };
      }
    }

    initRecs.data[rKey] = true;
    if (!this.writeJsonRecord(KEY_ACCOUNT_INIT, initRecs.data)) {
      this.meta.localSafetyEventSeq += 1;
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return {
        allowedToWork: false,
        reconciliationRequired: true,
        tenantFenceBlocked: false,
        deviceFenceCorrupt: false,
        reason: "account_init_persist_failed",
      };
    }

    // Set active_session_sentinel (does NOT block healthy in-session report previews/disclosures!)
    const sentinel: ActiveSessionSentinel = {
      active: true,
      opaqueTenantHmac: this.tenantFenceKey(opts.scope.tenantId),
      sessionInstanceId: this.sessionInstanceId,
      opaqueSessionFenceId: `fence_${this.sessionInstanceId}_${opts.expectedServerBootEpoch}`,
      opaqueOriginatingAccountHmac: this.receiptKey(opts.scope),
      sessionBootEpoch: opts.expectedServerBootEpoch,
    };
    try {
      const serialized = JSON.stringify(sentinel);
      this.backend.setItem(KEY_ACTIVE_SENTINEL, serialized);
      if (this.backend.getItem(KEY_ACTIVE_SENTINEL) !== serialized) {
        throw new Error("sentinel verify failed");
      }
    } catch {
      this.meta.localSafetyEventSeq += 1;
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.meta.reconciliationRequired = true;
      this.persistMeta();
      return {
        allowedToWork: false,
        reconciliationRequired: true,
        tenantFenceBlocked: false,
        deviceFenceCorrupt: false,
        reason: "active_sentinel_persist_failed",
      };
    }

    return {
      allowedToWork: !this.meta.reconciliationRequired && !this.meta.unverifiedSafetyWriteOccurred,
      reconciliationRequired: this.meta.reconciliationRequired,
      tenantFenceBlocked: false,
      deviceFenceCorrupt: false,
      reason: this.meta.reconciliationRequired ? "reconciliation_already_required" : null,
    };
  }

  /**
   * Graceful shutdown / logout (Spec §4 & §5):
   * Writes `clean_shutdown_receipt` and clears `active_session_sentinel` ONLY when:
   *  1. !reconciliationRequired
   *  2. zero unresolved authoritative correction slots for this account
   *  3. zero pending_safety_escalation entries for this account
   *  4. !unverifiedSafetyWriteOccurred
   * Always erases ordinary non-factual private notes cleanly on logout while preserving
   * opaque authoritative correction markers (`unresolved_offline_correction`) and
   * device-local scope hold indices.
   */
  gracefulShutdownOrLogout(
    scope: AccountScope,
    nextServerBootEpoch: number,
    opts: { readonly isLogout: boolean; readonly jobIdsForAccount?: readonly string[] },
  ): { readonly cleanReceiptWritten: boolean; readonly blockedReason: string | null } {
    if (opts.isLogout) {
      // Erase ordinary non-factual private notes cleanly — zero post-logout block
      this.clearPrivateNotesForAccount(scope);
      // Convert any active authoritative correction slots for this account into opaque post-logout markers
      if (opts.jobIdsForAccount) {
        this.preserveOpaqueCorrectionMarkersOnLogout(scope, opts.jobIdsForAccount);
      }
    }

    const hasUnresolvedCorrections = this.hasAnyUnresolvedCorrectionForAccount(
      scope,
      opts.jobIdsForAccount ?? [],
    );
    const hasPendingSafety = this.hasAnyPendingSafetyEscalationForAccount(
      scope,
      opts.jobIdsForAccount ?? [],
    );

    if (this.meta.reconciliationRequired) {
      return { cleanReceiptWritten: false, blockedReason: "reconciliation_required" };
    }
    if (this.meta.unverifiedSafetyWriteOccurred) {
      return { cleanReceiptWritten: false, blockedReason: "unverified_safety_write_occurred" };
    }
    if (hasPendingSafety) {
      return { cleanReceiptWritten: false, blockedReason: "pending_safety_escalation" };
    }
    if (hasUnresolvedCorrections) {
      return { cleanReceiptWritten: false, blockedReason: "unresolved_correction_flags" };
    }

    const receipts = this.readJsonRecord<CleanShutdownReceipt>(KEY_RECEIPTS);
    if (!receipts.ok) {
      return { cleanReceiptWritten: false, blockedReason: "receipt_store_corrupt" };
    }
    receipts.data[this.receiptKey(scope)] = {
      sessionBootEpoch: nextServerBootEpoch,
      savedAtMs: Date.now(),
    };
    if (!this.writeJsonRecord(KEY_RECEIPTS, receipts.data)) {
      this.meta.localSafetyEventSeq += 1;
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.persistMeta();
      return { cleanReceiptWritten: false, blockedReason: "receipt_write_failed" };
    }

    const clearedSentinel: ActiveSessionSentinel = {
      active: false,
      opaqueTenantHmac: this.tenantFenceKey(scope.tenantId),
      sessionInstanceId: this.sessionInstanceId,
    };
    try {
      this.backend.setItem(KEY_ACTIVE_SENTINEL, JSON.stringify(clearedSentinel));
    } catch {
      return { cleanReceiptWritten: false, blockedReason: "sentinel_clear_failed" };
    }

    return { cleanReceiptWritten: true, blockedReason: null };
  }

  // ---- Authoritative Correction Markers (strictly separate from private notes) ----

  armAuthoritativeCorrection(
    scope: AccountScope,
    jobId: string,
    baseRev: number,
    baseFactEpoch: number,
    status: CorrectionSlotStatus = "armed",
  ): { readonly ok: boolean; readonly error?: string } {
    const table = this.readJsonRecord<UnresolvedCorrectionSlot>(KEY_CORRECTION_TABLE);
    if (!table.ok) {
      return { ok: false, error: "correction_table_corrupt" };
    }
    const key = this.correctionMarkerKey(scope, jobId);
    if (!(key in table.data) && Object.keys(table.data).length >= MAX_CORRECTION_SLOTS) {
      return { ok: false, error: "correction_table_full" };
    }
    table.data[key] = { baseRev, baseFactEpoch, status };
    if (!this.writeJsonRecord(KEY_CORRECTION_TABLE, table.data)) {
      return { ok: false, error: "correction_persist_failed" };
    }
    return { ok: true };
  }

  getUnresolvedCorrectionSlot(scope: AccountScope, jobId: string): UnresolvedCorrectionSlot | null {
    const table = this.readJsonRecord<UnresolvedCorrectionSlot>(KEY_CORRECTION_TABLE);
    if (!table.ok) return null;
    return table.data[this.correctionMarkerKey(scope, jobId)] ?? null;
  }

  resolveAuthoritativeCorrection(scope: AccountScope, jobId: string): boolean {
    const table = this.readJsonRecord<UnresolvedCorrectionSlot>(KEY_CORRECTION_TABLE);
    if (!table.ok) return false;
    delete table.data[this.correctionMarkerKey(scope, jobId)];
    return this.writeJsonRecord(KEY_CORRECTION_TABLE, table.data);
  }

  private preserveOpaqueCorrectionMarkersOnLogout(
    scope: AccountScope,
    jobIds: readonly string[],
  ): void {
    const table = this.readJsonRecord<UnresolvedCorrectionSlot>(KEY_CORRECTION_TABLE);
    if (!table.ok) return;
    let changed = false;
    for (const jobId of jobIds) {
      const k = this.correctionMarkerKey(scope, jobId);
      if (table.data[k]) {
        table.data[k] = {
          baseRev: table.data[k].baseRev,
          baseFactEpoch: table.data[k].baseFactEpoch,
          status: "unresolved_offline_correction",
        };
        changed = true;
      }
    }
    if (changed) {
      this.writeJsonRecord(KEY_CORRECTION_TABLE, table.data);
    }
  }

  private hasAnyUnresolvedCorrectionForAccount(
    scope: AccountScope,
    jobIds: readonly string[],
  ): boolean {
    const table = this.readJsonRecord<UnresolvedCorrectionSlot>(KEY_CORRECTION_TABLE);
    if (!table.ok) return true;
    for (const jobId of jobIds) {
      if (table.data[this.correctionMarkerKey(scope, jobId)]) return true;
    }
    return false;
  }

  // ---- Ordinary Non-Factual Private Notes (never blocks procedural guidance) ----

  savePrivateNote(scope: AccountScope, note: PendingPrivateNote): boolean {
    const all = this.readJsonRecord<PendingPrivateNote[]>(KEY_PRIVATE_NOTES);
    if (!all.ok) return false;
    const key = this.receiptKey(scope);
    const list = all.data[key] ?? [];
    const idx = list.findIndex((n) => n.operationId === note.operationId);
    if (idx >= 0) {
      list[idx] = note;
    } else {
      list.push(note);
    }
    all.data[key] = list;
    return this.writeJsonRecord(KEY_PRIVATE_NOTES, all.data);
  }

  listPrivateNotes(scope: AccountScope, jobId?: string): readonly PendingPrivateNote[] {
    const all = this.readJsonRecord<PendingPrivateNote[]>(KEY_PRIVATE_NOTES);
    if (!all.ok) return [];
    const list = all.data[this.receiptKey(scope)] ?? [];
    return jobId ? list.filter((n) => n.jobId === jobId) : list;
  }

  clearPrivateNotesForAccount(scope: AccountScope): void {
    const all = this.readJsonRecord<PendingPrivateNote[]>(KEY_PRIVATE_NOTES);
    if (!all.ok) return;
    delete all.data[this.receiptKey(scope)];
    this.writeJsonRecord(KEY_PRIVATE_NOTES, all.data);
  }

  // ---- Unconditional Monotonic Safety Escalations (by escalation_seq) ----

  recordLocalSafetyEscalation(
    scope: AccountScope,
    jobId: string,
    opts: {
      readonly reportedSiteId: string | null;
      readonly reportedAssetId: string | null;
      readonly reportedAssetEpoch: number | null;
      readonly holdTier?: HoldTier;
    },
  ): { readonly escalationSeq: number; readonly persisted: boolean } {
    this.meta.localSafetyEventSeq += 1;
    const escalationSeq = this.meta.localSafetyEventSeq;

    const entry: PendingSafetyEscalationEntry = {
      escalationSeq,
      reportedSiteId: opts.reportedSiteId,
      reportedAssetId: opts.reportedAssetId,
      reportedAssetEpoch: opts.reportedAssetEpoch,
      scopeProvenance:
        opts.reportedSiteId && opts.reportedAssetId
          ? "exact"
          : "reconstruct_all_historical_scopes",
      holdTier: opts.holdTier ?? "HAZARD_TERMINAL",
      createdAtMs: Date.now(),
    };

    const table = this.readJsonRecord<PendingSafetyEscalationEntry[]>(KEY_SAFETY_ESCALATIONS);
    const scopeIdx = this.readJsonRecord<number[]>(KEY_DEVICE_SCOPE_INDEX);

    let persisted = false;
    if (table.ok && scopeIdx.ok) {
      const k = this.safetyEscalationKey(scope, jobId);
      const list = table.data[k] ?? [];
      list.push(entry);
      table.data[k] = list;

      const dKey = this.deviceScopeHoldKey(
        scope.tenantId,
        opts.reportedSiteId,
        opts.reportedAssetId,
      );
      const seqs = scopeIdx.data[dKey] ?? [];
      seqs.push(escalationSeq);
      scopeIdx.data[dKey] = seqs;

      const wroteEscalation = this.writeJsonRecord(KEY_SAFETY_ESCALATIONS, table.data);
      const wroteScope = this.writeJsonRecord(KEY_DEVICE_SCOPE_INDEX, scopeIdx.data);
      persisted = wroteEscalation && wroteScope;
    }

    if (!persisted) {
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.meta.reconciliationRequired = true;
    }
    this.persistMeta();
    return { escalationSeq, persisted };
  }

  listPendingSafetyEscalations(
    scope: AccountScope,
    jobId: string,
  ): readonly PendingSafetyEscalationEntry[] {
    const table = this.readJsonRecord<PendingSafetyEscalationEntry[]>(KEY_SAFETY_ESCALATIONS);
    if (!table.ok) return [];
    return table.data[this.safetyEscalationKey(scope, jobId)] ?? [];
  }

  /**
   * Clears ONLY the exact matching `escalationSeq` entry (preserving any newer or
   * overlapping escalation on another scope, e.g., Asset B after A -> B).
   */
  acknowledgeSafetyEscalation(
    scope: AccountScope,
    jobId: string,
    escalationSeq: number,
  ): boolean {
    const table = this.readJsonRecord<PendingSafetyEscalationEntry[]>(KEY_SAFETY_ESCALATIONS);
    const scopeIdx = this.readJsonRecord<number[]>(KEY_DEVICE_SCOPE_INDEX);
    if (!table.ok || !scopeIdx.ok) return false;

    const k = this.safetyEscalationKey(scope, jobId);
    const list = table.data[k] ?? [];
    const target = list.find((e) => e.escalationSeq === escalationSeq);
    if (!target) return false;

    const remaining = list.filter((e) => e.escalationSeq !== escalationSeq);
    if (remaining.length === 0) {
      delete table.data[k];
    } else {
      table.data[k] = remaining;
    }

    const dKey = this.deviceScopeHoldKey(
      scope.tenantId,
      target.reportedSiteId,
      target.reportedAssetId,
    );
    const seqs = (scopeIdx.data[dKey] ?? []).filter((s) => s !== escalationSeq);
    if (seqs.length === 0) {
      delete scopeIdx.data[dKey];
    } else {
      scopeIdx.data[dKey] = seqs;
    }

    return (
      this.writeJsonRecord(KEY_SAFETY_ESCALATIONS, table.data) &&
      this.writeJsonRecord(KEY_DEVICE_SCOPE_INDEX, scopeIdx.data)
    );
  }

  private hasAnyPendingSafetyEscalationForAccount(
    scope: AccountScope,
    jobIds: readonly string[],
  ): boolean {
    const table = this.readJsonRecord<PendingSafetyEscalationEntry[]>(KEY_SAFETY_ESCALATIONS);
    if (!table.ok) return true;
    for (const jobId of jobIds) {
      const list = table.data[this.safetyEscalationKey(scope, jobId)];
      if (list && list.length > 0) return true;
    }
    return false;
  }

  /**
   * Checks the opaque device-local tenant/site/asset suppression index (keyed WITHOUT user_id)
   * so same-tenant Account B on a shared phone is conservatively suppressed on matching scopes
   * with zero leakage of Account A's identity, job_id, or notes.
   */
  hasOpaqueDeviceScopeHold(
    tenantId: string,
    siteId?: string | null,
    assetId?: string | null,
  ): boolean {
    const scopeIdx = this.readJsonRecord<number[]>(KEY_DEVICE_SCOPE_INDEX);
    if (!scopeIdx.ok) return true; // fail closed
    const keysToCheck = [this.deviceScopeHoldKey(tenantId, null, null)];
    if (siteId) {
      keysToCheck.push(this.deviceScopeHoldKey(tenantId, siteId, null));
    }
    if (siteId && assetId) {
      keysToCheck.push(this.deviceScopeHoldKey(tenantId, siteId, assetId));
    }
    return keysToCheck.some((k) => (scopeIdx.data[k]?.length ?? 0) > 0);
  }

  // ---- Reconciliation Submission & Same-Generation localSafetyEventSeq Fence ----

  validateReconciliationSubmission(
    submission: ReconciliationSubmission,
    pendingEscalationsForAccount: readonly PendingSafetyEscalationEntry[],
  ): { readonly valid: boolean; readonly error?: string } {
    if (submission.confirmedClean) {
      if (pendingEscalationsForAccount.length > 0) {
        return {
          valid: false,
          error: "CONFIRMED_CLEAN_PROHIBITED_WITH_PENDING_ESCALATIONS",
        };
      }
      if (
        submission.reportedHazards.length > 0 ||
        submission.reportedCorrections.length > 0
      ) {
        return {
          valid: false,
          error: "CONFIRMED_CLEAN_CONFLICTS_WITH_REPORTS",
        };
      }
    }
    return { valid: true };
  }

  /**
   * Applies server acknowledgement of a reconciliation response.
   * Enforces the same-generation `localSafetyEventSeq` fence: if any new local hazard
   * or failed write occurred while awaiting the response, `reconciliationRequired` and
   * `unverifiedSafetyWriteOccurred` stay true until the newer event is reconciled.
   */
  applyReconciliationAcknowledgement(opts: {
    readonly tenantId: string;
    readonly submittedSafetyEventSeq: number;
    readonly callerScope?: AccountScope;
    readonly isSupervisor?: boolean;
  }): { readonly cleared: boolean; readonly reason: string } {
    if (this.meta.localSafetyEventSeq !== opts.submittedSafetyEventSeq) {
      this.meta.reconciliationRequired = true;
      this.meta.unverifiedSafetyWriteOccurred = true;
      this.persistMeta();
      return { cleared: false, reason: "newer_local_safety_event_occurred" };
    }
    if (this.hasUnresolvedTenantFence(opts.tenantId)) {
      const fenceCleared = this.clearTenantFence(opts.tenantId, {
        callerScope: opts.callerScope,
        isSupervisor: opts.isSupervisor,
      });
      if (!fenceCleared || this.hasUnresolvedTenantFence(opts.tenantId)) {
        this.meta.reconciliationRequired = true;
        this.persistMeta();
        return { cleared: false, reason: "unresolved_device_tenant_fence_requires_originator_or_supervisor" };
      }
    }
    this.meta.reconciliationRequired = false;
    this.meta.unverifiedSafetyWriteOccurred = false;
    this.meta.deviceFenceCorrupt = false;
    this.persistMeta();
    return { cleared: true, reason: "reconciled" };
  }

  /**
   * Determines whether report disclosure (`share_shift` / `approve_management_report`)
   * is locally blocked. Note: a healthy in-session technician with `active_session_sentinel`
   * is NEVER blocked by the sentinel itself!
   */
  isDisclosureLocallyBlocked(
    scope: AccountScope,
    jobId: string,
    siteId?: string | null,
    assetId?: string | null,
  ): { readonly blocked: boolean; readonly reason: string | null } {
    if (this.meta.reconciliationRequired) {
      return { blocked: true, reason: "reconciliation_required" };
    }
    if (this.meta.deviceFenceCorrupt) {
      return { blocked: true, reason: "device_fence_corrupt" };
    }
    if (this.hasUnresolvedTenantFence(scope.tenantId)) {
      return { blocked: true, reason: "unresolved_device_tenant_fence" };
    }
    if (this.meta.unverifiedSafetyWriteOccurred) {
      return { blocked: true, reason: "unverified_safety_write_occurred" };
    }
    if (this.listPendingSafetyEscalations(scope, jobId).length > 0) {
      return { blocked: true, reason: "pending_safety_escalation" };
    }
    if (this.hasOpaqueDeviceScopeHold(scope.tenantId, siteId, assetId)) {
      return { blocked: true, reason: "device_scope_hold_active" };
    }
    return { blocked: false, reason: null };
  }
}
