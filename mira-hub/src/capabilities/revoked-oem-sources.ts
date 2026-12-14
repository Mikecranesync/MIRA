/**
 * Reusable, injection-free SQL predicate that excludes `knowledge_entries` rows
 * whose source belongs to a revoked OEM pack approval (`oem_pack_approvals.revoked_at
 * IS NOT NULL` with no active unrevoked approval for the same `doc_id`).
 *
 * Matches safely without casting `oem_pack_manifests.source_file` to JSONB (so
 * malformed `source_file` strings never error) and without `LIKE` wildcard
 * interpretation (`POSITION(...)` treats `%` and `_` in URLs literally).
 * Uses `LEFT JOIN oem_pack_manifests` so revocations remain enforced even after
 * `sync_oem_packs_to_neon.py` removes a revoked pack from `oem_pack_manifests`
 * while retaining the revocation audit row in `oem_pack_approvals`.
 */

const VALID_SQL_ALIAS_RE = /^[a-z_][a-z0-9_]*$/i;

/**
 * Known revoked/quarantined legacy OEM PDF filename tied to `DEMAG_OTHER` in the
 * canonical registry, checked ONLY while `DEMAG_OTHER` is actively revoked in
 * `oem_pack_approvals` (automatically cleared if a future revision is approved).
 */
export const REVOKED_DEMAG_OTHER_PDF_FILENAME = "21115144_100331_2.pdf";

export function revokedOemSourceExclusionSql(tableAlias = "ke"): string {
  if (!VALID_SQL_ALIAS_RE.test(tableAlias)) {
    throw new Error(`Invalid SQL table alias: ${tableAlias}`);
  }
  const col = (name: string) => `${tableAlias}.${name}`;
  return `(NOT EXISTS (
    SELECT 1
    FROM oem_pack_approvals a
    LEFT JOIN oem_pack_manifests m ON m.doc_id = a.doc_id
    WHERE a.revoked_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM oem_pack_approvals active
        WHERE active.doc_id = a.doc_id
          AND active.revoked_at IS NULL
      )
      AND (
        (
          COALESCE(${col("source_url")}, '') <> ''
          AND m.source_file IS NOT NULL
          AND (
            POSITION('"url":"' || ${col("source_url")} || '"' IN m.source_file) > 0
            OR POSITION('"url": "' || ${col("source_url")} || '"' IN m.source_file) > 0
          )
        )
        OR (
          COALESCE(${col("metadata")}->>'doc_id', '') <> ''
          AND lower(btrim(${col("metadata")}->>'doc_id')) = lower(btrim(a.doc_id))
        )
        OR (
          COALESCE(${col("metadata")}->>'pdf_sha256', '') <> ''
          AND lower(btrim(${col("metadata")}->>'pdf_sha256')) = lower(btrim(a.pdf_sha256))
        )
        OR (
          upper(btrim(a.doc_id)) = 'DEMAG_OTHER'
          AND POSITION('${REVOKED_DEMAG_OTHER_PDF_FILENAME}' IN lower(COALESCE(${col("source_url")}, ''))) > 0
        )
      )
  ))`;
}

/**
 * True when a Postgres error indicates the optional OEM pack catalog tables
 * (migrations 121/122) have not been provisioned in a minimal test schema.
 */
export function isMissingRevokedOemSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const pgErr = err as { code?: unknown; message?: unknown };
  if (pgErr.code !== "42P01" && pgErr.code !== "42703") return false;
  const msg = typeof pgErr.message === "string" ? pgErr.message.toLowerCase() : "";
  return (
    msg.includes("oem_pack_approvals") ||
    msg.includes("oem_pack_manifests") ||
    msg.includes("revoked_at")
  );
}

/**
 * Run a single auto-commit `knowledge_entries` query with the revoked-OEM
 * exclusion predicate, falling back cleanly ONLY if migrations 121/122 have
 * not been applied in a minimal schema (`42P01`/`42703` on the OEM tables).
 * Issues ZERO extra queries on the normal path.
 */
export async function queryWithRevokedOemExclusion<T>(
  run: (exclusionPredicate: string) => Promise<T>,
  tableAlias = "ke",
): Promise<T> {
  try {
    return await run(revokedOemSourceExclusionSql(tableAlias));
  } catch (err) {
    if (isMissingRevokedOemSchemaError(err)) {
      return run("TRUE");
    }
    throw err;
  }
}
