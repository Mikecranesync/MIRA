import { createHash } from "node:crypto";
import pool from "@/lib/db";

/** SHA-256 hex of a plaintext key. Only the hash is ever stored. */
export function hashKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function parseBearer(header: string | null): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

type KeyRow = {
  tenant_id: string;
  enabled: boolean;
  label?: string | null;
};

export interface I3xKeyIdentity {
  tenantId: string;
  label: string | null;
}

/** Pure: map a looked-up key row to a tenantId (or null). */
export function resolveTenantFromKeyRow(row: KeyRow | null): string | null {
  return row && row.enabled ? row.tenant_id : null;
}

/** Pure: map a looked-up key row to its tenant + label (or null). */
export function resolveKeyFromRow(row: KeyRow | null): I3xKeyIdentity | null {
  return row && row.enabled
    ? { tenantId: row.tenant_id, label: row.label ?? null }
    : null;
}

export class PartnerAuthBackendError extends Error {
  constructor(message = "i3x key lookup backend unavailable") {
    super(message);
    this.name = "PartnerAuthBackendError";
  }
}

/**
 * Resolve the tenant and key label from its bearer key, distinguishing backend
 * database failures (throws `PartnerAuthBackendError` -> HTTP 503) from missing
 * or invalid keys (returns `null` -> HTTP 401). NEVER logs the plaintext key.
 */
export async function resolveI3xKeyStrict(req: Request): Promise<I3xKeyIdentity | null> {
  const token = parseBearer(req.headers.get("authorization"));
  if (!token) return null;
  try {
    const { rows } = await pool.query<KeyRow>(
      "SELECT tenant_id, enabled, label FROM i3x_api_keys WHERE key_hash = $1 AND enabled = true LIMIT 1",
      [hashKey(token)],
    );
    return resolveKeyFromRow(rows[0] ?? null);
  } catch {
    console.error("i3x key lookup failed");
    throw new PartnerAuthBackendError();
  }
}

/**
 * Resolve the tenant and key label for a request from its bearer key. Runs as
 * owner (the key identifies the tenant before any RLS context exists). Returns
 * null on any failure — callers turn that into a 401. NEVER logs the plaintext key.
 */
export async function resolveI3xKey(req: Request): Promise<I3xKeyIdentity | null> {
  try {
    return await resolveI3xKeyStrict(req);
  } catch {
    return null;
  }
}

/**
 * Resolve the tenant for a request from its bearer key. Runs as owner (the key
 * identifies the tenant before any RLS context exists). Returns null on any
 * failure — callers turn that into a 401. NEVER logs the plaintext key.
 */
export async function resolveI3xTenant(req: Request): Promise<string | null> {
  const key = await resolveI3xKey(req);
  return key ? key.tenantId : null;
}
