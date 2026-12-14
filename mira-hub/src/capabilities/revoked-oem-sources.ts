/**
 * Flat, single-query pre-fetch + parameterized SQL filter that excludes
 * `knowledge_entries` rows belonging to revoked OEM pack approvals
 * (`oem_pack_approvals.revoked_at IS NOT NULL`).
 *
 * WHY PRE-FETCH + FLAT PREDICATE (instead of a correlated SubPlan):
 * `knowledge_entries` holds ~175K rows. Evaluating a correlated `NOT EXISTS`
 * against `oem_pack_approvals` + `oem_pack_manifests` per candidate row forces
 * an O(N) SubPlan across full-table aggregates (`/api/knowledge/stats`,
 * `/api/knowledge`, `/api/knowledge/growth`). Instead, each request loads the
 * tiny revoked set (typically 0–2 rows) ONCE via `loadRevokedOemSources()` and
 * applies a flat `= ANY($N::text[])` / `LIKE ANY($M::text[])` predicate (or
 * bare `TRUE` with 0ms overhead when nothing is revoked).
 */

const VALID_SQL_ALIAS_RE = /^[a-z_][a-z0-9_]*$/i;

/**
 * Known revoked/quarantined legacy OEM PDF filename tied to `DEMAG_OTHER` in the
 * canonical registry, enforced whenever `DEMAG_OTHER` has an active revocation
 * in `oem_pack_approvals`.
 */
export const REVOKED_DEMAG_OTHER_PDF_FILENAME = "21115144_100331_2.pdf";

export interface RevokedOemQueryable {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface RevokedOemSources {
  /** Lowercased, trimmed exact `source_url` values parsed from revoked manifests. */
  urls: string[];
  /** Lowercased, trimmed revoked `doc_id`s that have no active replacement revision. */
  docIds: string[];
  /** Lowercased, trimmed revoked `pdf_sha256`s (stays excluded even if a newer PDF revision is approved). */
  pdfShas: string[];
  /** Lowercased literal filename/URL substrings to exclude via escaped `LIKE ANY`. */
  urlSubstrings?: string[];
}

export interface RevokedOemFilter {
  clause: string;
  params: unknown[];
}

export interface LoadRevokedOemOptions {
  /**
   * Wrap the optional OEM catalog read in a `SAVEPOINT` so a missing-table error
   * (`42P01`/`42703`) never aborts an open caller transaction (e.g. inside
   * `withTenantContext` or transactional integration tests). Leave `false` for
   * auto-commit `Pool` callers to avoid unnecessary `25P01` errors.
   */
  useSavepoint?: boolean;
}

export const EMPTY_REVOKED_OEM_SOURCES: RevokedOemSources = Object.freeze({
  urls: [],
  docIds: [],
  pdfShas: [],
  urlSubstrings: [],
});

const LOAD_REVOKED_OEM_SOURCES_SQL = `/* revoked-oem-sources */
SELECT
  a.doc_id,
  a.pdf_sha256,
  m.source_file,
  EXISTS (
    SELECT 1
    FROM oem_pack_approvals active_doc
    WHERE active_doc.doc_id = a.doc_id
      AND active_doc.revoked_at IS NULL
  ) AS has_active_doc_revision
FROM oem_pack_approvals a
LEFT JOIN oem_pack_manifests m
  ON m.doc_id = a.doc_id
 AND m.pdf_sha256 = a.pdf_sha256
WHERE a.revoked_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM oem_pack_approvals active
    WHERE active.doc_id = a.doc_id
      AND active.pdf_sha256 = a.pdf_sha256
      AND active.revoked_at IS NULL
  )`;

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

function extractUrlFromSourceFile(sourceFile: unknown): string | null {
  if (typeof sourceFile !== "string") return null;
  const trimmed = sourceFile.trim();
  if (!trimmed) return null;
  // Manifests may store a bare source URL or its JSON string, as well
  // as the registry's {"url": ...} record. Match it without fetching it.
  const rawUrl = /^https?:\/\/[^\s]+$/i;
  if (rawUrl.test(trimmed)) return trimmed.toLowerCase();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string" && rawUrl.test(parsed.trim())) return parsed.trim().toLowerCase();
    if (
      parsed &&
      typeof parsed === "object" &&
      "url" in parsed &&
      typeof (parsed as { url?: unknown }).url === "string"
    ) {
      const url = (parsed as { url: string }).url.trim().toLowerCase();
      return url || null;
    }
  } catch {
    // Malformed or non-JSON source_file — ignore safely.
  }
  return null;
}

function parseRevokedOemRows(rows: ReadonlyArray<Record<string, unknown>>): RevokedOemSources {
  const urls = new Set<string>();
  const docIds = new Set<string>();
  const pdfShas = new Set<string>();
  const urlSubstrings = new Set<string>();

  for (const row of rows) {
    const rawDocId = typeof row.doc_id === "string" ? row.doc_id.trim() : "";
    const rawPdfSha = typeof row.pdf_sha256 === "string" ? row.pdf_sha256.trim() : "";
    const hasActiveDocRevision = row.has_active_doc_revision === true;

    if (rawPdfSha) {
      pdfShas.add(rawPdfSha.toLowerCase());
    }
    if (rawDocId) {
      // Only exclude by doc_id globally when no replacement revision for that
      // doc_id is currently approved; stale revoked PDF revisions remain
      // blocked by pdf_sha256, manifest URL, and known quarantined filename.
      if (!hasActiveDocRevision) {
        docIds.add(rawDocId.toLowerCase());
      }
      if (rawDocId.toUpperCase() === "DEMAG_OTHER") {
        urlSubstrings.add(REVOKED_DEMAG_OTHER_PDF_FILENAME.toLowerCase());
      }
    }
    const url = extractUrlFromSourceFile(row.source_file);
    if (url) {
      urls.add(url);
    }
  }

  return {
    urls: [...urls],
    docIds: [...docIds],
    pdfShas: [...pdfShas],
    urlSubstrings: [...urlSubstrings],
  };
}

/**
 * Run ONE tiny query against `oem_pack_approvals` + `oem_pack_manifests` to
 * pre-fetch all currently revoked OEM pack identifiers for this request.
 *
 * Gracefully returns an empty set `{ urls: [], docIds: [], pdfShas: [], urlSubstrings: [] }`
 * when migrations 121/122 (`oem_pack_approvals` / `oem_pack_manifests` /
 * `revoked_at`) have not been provisioned in a minimal schema.
 */
export async function loadRevokedOemSources(
  queryable: RevokedOemQueryable,
  opts: LoadRevokedOemOptions = {},
): Promise<RevokedOemSources> {
  let savepoint = false;
  if (opts.useSavepoint) {
    try {
      await queryable.query("SAVEPOINT revoked_oem_sources", []);
      savepoint = true;
    } catch {
      savepoint = false;
    }
  }

  try {
    const res = await queryable.query(LOAD_REVOKED_OEM_SOURCES_SQL, []);
    if (savepoint) {
      await queryable.query("RELEASE SAVEPOINT revoked_oem_sources", []);
    }
    return parseRevokedOemRows(res.rows ?? []);
  } catch (err) {
    if (savepoint) {
      try {
        await queryable.query("ROLLBACK TO SAVEPOINT revoked_oem_sources", []);
        await queryable.query("RELEASE SAVEPOINT revoked_oem_sources", []);
      } catch {
        // Ignore rollback failure if the connection itself broke.
      }
    }
    if (isMissingRevokedOemSchemaError(err)) {
      return { urls: [], docIds: [], pdfShas: [], urlSubstrings: [] };
    }
    throw err;
  }
}

function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function normalizeTokens(values: ReadonlyArray<string> | undefined): string[] {
  if (!values || values.length === 0) return [];
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (normalized) out.add(normalized);
  }
  return [...out];
}

/**
 * Build a flat, non-correlated, parameterized SQL predicate that excludes
 * `knowledge_entries` rows matching the pre-fetched `revoked` set.
 *
 * - Empty `revoked` set → `{ clause: "TRUE", params: [] }` (0ms overhead).
 * - Non-empty `revoked` set → flat `NOT (... = ANY($N::text[]) ...)` with ZERO
 *   subqueries or correlated SubPlans.
 */
export function buildRevokedOemFilter(
  revoked: RevokedOemSources,
  tableAlias = "ke",
  nextParamIndex = 1,
): RevokedOemFilter {
  if (!VALID_SQL_ALIAS_RE.test(tableAlias)) {
    throw new Error(`Invalid SQL table alias: ${tableAlias}`);
  }
  if (!Number.isInteger(nextParamIndex) || nextParamIndex < 1) {
    throw new Error(`Invalid SQL parameter index: ${nextParamIndex}`);
  }

  const urls = normalizeTokens(revoked.urls);
  const docIds = normalizeTokens(revoked.docIds);
  const pdfShas = normalizeTokens(revoked.pdfShas);
  const urlSubstrings = normalizeTokens(revoked.urlSubstrings);

  if (
    urls.length === 0 &&
    docIds.length === 0 &&
    pdfShas.length === 0 &&
    urlSubstrings.length === 0
  ) {
    return { clause: "TRUE", params: [] };
  }

  const col = (name: string) => `${tableAlias}.${name}`;
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = nextParamIndex;

  if (urls.length > 0) {
    params.push(urls);
    conditions.push(`lower(btrim(COALESCE(${col("source_url")}, ''))) = ANY($${idx++}::text[])`);
  }
  if (docIds.length > 0) {
    params.push(docIds);
    conditions.push(`lower(btrim(COALESCE(${col("metadata")}->>'doc_id', ''))) = ANY($${idx++}::text[])`);
  }
  if (pdfShas.length > 0) {
    params.push(pdfShas);
    conditions.push(`lower(btrim(COALESCE(${col("metadata")}->>'pdf_sha256', ''))) = ANY($${idx++}::text[])`);
  }
  if (urlSubstrings.length > 0) {
    params.push(urlSubstrings.map((s) => `%${escapeLikeLiteral(s)}%`));
    conditions.push(`lower(COALESCE(${col("source_url")}, '')) LIKE ANY($${idx++}::text[])`);
  }

  return {
    clause: `NOT (${conditions.join(" OR ")})`,
    params,
  };
}
