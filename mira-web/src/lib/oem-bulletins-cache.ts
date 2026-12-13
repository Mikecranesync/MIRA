/**
 * Fail-open cached reader and HTML banner renderer for live OEM technical
 * bulletins, recalls, and ICS advisories (`oem_bulletins`, migration 123).
 *
 * Design contract (Equipment Intelligence Handoff Plan — Lane 2 / PR 5C-2):
 *   - Read-only consumer of the shared `oem_bulletins` table.
 *   - 15-minute in-memory TTL cache (bounded size) so public equipment,
 *     parameter, and Rosetta Stone pages never hammer NeonDB.
 *   - Strict fail-open: missing NEON_DATABASE_URL, missing table (`42P01`),
 *     missing column (`42703`), or transient DB errors return `[]` and render
 *     nothing — never 500 a public page.
 *   - Provenance locked to `update_advisory_only`: bulletins NEVER alter
 *     verified OEM manual citations and only link to validated `https://`
 *     official government/manufacturer URLs.
 */

import { neon } from "@neondatabase/serverless";

export const DEFAULT_BULLETIN_TTL_MS = 15 * 60 * 1000;
export const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
export const MAX_BULLETIN_CACHE_ENTRIES = 256;
export const DEFAULT_BULLETIN_LIMIT = 5;
export const MAX_BULLETIN_LIMIT = 20;

export const BULLETIN_ADVISORY_NOTICE =
  "Official Source Advisory (update_advisory_only). Sourced from official OEM or government feeds; does not override verified OEM manual citations or site lockout/tagout procedures.";

export type BulletinAdvisoryType =
  | "recall"
  | "safety_bulletin"
  | "firmware_advisory"
  | "security_advisory";

export type BulletinSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface OemBulletin {
  bulletinId: string;
  sourceFeed: string;
  externalId: string;
  advisoryType: BulletinAdvisoryType;
  severity: BulletinSeverity;
  manufacturer: string;
  matchedSlugs: string[];
  title: string;
  summary: string;
  officialUrl: string;
  publishedAt: string;
}

export type BulletinQueryFn = (
  slug: string,
  limit: number
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export interface BulletinLookupOptions {
  limit?: number;
  ttlMs?: number;
  nowMs?: () => number;
  queryFn?: BulletinQueryFn;
  databaseUrl?: string;
}

interface CacheEntry {
  expiresAt: number;
  items: OemBulletin[];
}

const VALID_ADVISORY_TYPES = new Set<BulletinAdvisoryType>([
  "recall",
  "safety_bulletin",
  "firmware_advisory",
  "security_advisory",
]);

const VALID_SEVERITIES = new Set<BulletinSeverity>([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

const FEED_LABELS: Record<string, string> = {
  cisa_ics: "CISA ICS-CERT",
  siemens_cert: "Siemens ProductCERT",
  schneider_csaf: "Schneider Electric Security",
  cpsc_industrial: "U.S. CPSC Recalls",
  rockwell_advisory: "Rockwell Automation",
  abb_advisory: "ABB Cyber Security",
};

const ADVISORY_TYPE_LABELS: Record<BulletinAdvisoryType, string> = {
  recall: "RECALL",
  safety_bulletin: "SAFETY BULLETIN",
  firmware_advisory: "FIRMWARE ADVISORY",
  security_advisory: "SECURITY ADVISORY",
};

const bulletinCache = new Map<string, CacheEntry>();

export function clearBulletinCache(): void {
  bulletinCache.clear();
}

export function getBulletinCacheSize(): number {
  return bulletinCache.size;
}

/** Validate that a URL is strictly an `https://` URL with a non-empty host and no userinfo. */
export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clampString(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function normalizeSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const slug = item.trim().toLowerCase();
    if (VALID_SLUG_RE.test(slug) && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/** Convert a Postgres snake_case or JS camelCase record into a validated OemBulletin. */
export function normalizeBulletinRow(
  row: Record<string, unknown>
): OemBulletin | null {
  if (!row || typeof row !== "object") return null;

  const bulletinId = clampString(row.bulletin_id ?? row.bulletinId, 128);
  const sourceFeed = clampString(row.source_feed ?? row.sourceFeed, 64);
  const externalId = clampString(row.external_id ?? row.externalId, 256);
  const manufacturer = clampString(row.manufacturer, 120);
  const title = clampString(row.title, 240);
  const summary = clampString(row.summary, 480);
  const officialUrl = sanitizeHttpsUrl(row.official_url ?? row.officialUrl);
  const publishedAt = normalizeIsoTimestamp(
    row.published_at ?? row.publishedAt
  );

  const rawType = String(
    row.advisory_type ?? row.advisoryType ?? ""
  ).trim() as BulletinAdvisoryType;
  const rawSeverity = String(
    row.severity ?? "info"
  ).trim() as BulletinSeverity;

  if (
    !bulletinId ||
    !sourceFeed ||
    !manufacturer ||
    !title ||
    !officialUrl ||
    !publishedAt
  ) {
    return null;
  }

  if (!VALID_ADVISORY_TYPES.has(rawType)) return null;
  const severity: BulletinSeverity = VALID_SEVERITIES.has(rawSeverity)
    ? rawSeverity
    : "info";

  return {
    bulletinId,
    sourceFeed,
    externalId: externalId || bulletinId,
    advisoryType: rawType,
    severity,
    manufacturer,
    matchedSlugs: normalizeSlugs(row.matched_slugs ?? row.matchedSlugs),
    title,
    summary,
    officialUrl,
    publishedAt,
  };
}

/** Detect missing-table/column Postgres errors (`42P01` / `42703`) that must fail open quietly. */
export function isMissingSchemaError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
}

function setBoundedCache(key: string, entry: CacheEntry): void {
  if (bulletinCache.has(key)) {
    bulletinCache.delete(key);
  } else if (bulletinCache.size >= MAX_BULLETIN_CACHE_ENTRIES) {
    const oldestKey = bulletinCache.keys().next().value;
    if (oldestKey !== undefined) {
      bulletinCache.delete(oldestKey);
    }
  }
  bulletinCache.set(key, entry);
}

async function defaultNeonQuery(
  databaseUrl: string,
  slug: string,
  limit: number
): Promise<ReadonlyArray<Record<string, unknown>>> {
  const db = neon(databaseUrl);
  const rows = await db`
    SELECT
      bulletin_id,
      source_feed,
      external_id,
      advisory_type,
      severity,
      manufacturer,
      matched_slugs,
      title,
      summary,
      official_url,
      published_at
    FROM oem_bulletins
    WHERE is_active = TRUE
      AND matched_slugs @> ARRAY[${slug}]::text[]
    ORDER BY published_at DESC, bulletin_id ASC
    LIMIT ${limit}
  `;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

/**
 * Fetch active OEM technical bulletins matched to a canonical equipment slug.
 * Uses a bounded 15-minute in-memory TTL cache and strictly fails open (`[]`)
 * when NEON_DATABASE_URL is absent, `oem_bulletins` does not exist yet
 * (`42P01`), or the DB query fails.
 */
export async function getOemBulletinsForSlug(
  slug: string,
  opts: BulletinLookupOptions = {}
): Promise<OemBulletin[]> {
  const normalizedSlug = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (!VALID_SLUG_RE.test(normalizedSlug)) return [];

  const rawLimit = opts.limit ?? DEFAULT_BULLETIN_LIMIT;
  const limit = Math.max(
    1,
    Math.min(MAX_BULLETIN_LIMIT, Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_BULLETIN_LIMIT))
  );
  const ttlMs = Math.max(1_000, opts.ttlMs ?? DEFAULT_BULLETIN_TTL_MS);
  const now = (opts.nowMs ?? Date.now)();
  const cacheKey = `${normalizedSlug}:${limit}`;

  const cached = bulletinCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return cached.items.map((item) => ({
      ...item,
      matchedSlugs: [...item.matchedSlugs],
    }));
  }

  let rows: ReadonlyArray<Record<string, unknown>>;
  try {
    if (opts.queryFn) {
      rows = await opts.queryFn(normalizedSlug, limit);
    } else {
      const databaseUrl = (
        opts.databaseUrl ?? process.env.NEON_DATABASE_URL ?? ""
      ).trim();
      if (!databaseUrl) {
        return [];
      }
      rows = await defaultNeonQuery(databaseUrl, normalizedSlug, limit);
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) {
      console.warn(
        `[oem-bulletins] fail-open lookup error for ${normalizedSlug}`
      );
    }
    setBoundedCache(cacheKey, {
      expiresAt: now + Math.min(ttlMs, NEGATIVE_CACHE_TTL_MS),
      items: [],
    });
    return [];
  }

  const normalized: OemBulletin[] = [];
  for (const row of rows) {
    const item = normalizeBulletinRow(row);
    if (item) normalized.push(item);
    if (normalized.length >= limit) break;
  }

  setBoundedCache(cacheKey, {
    expiresAt: now + ttlMs,
    items: normalized,
  });

  return normalized.map((item) => ({
    ...item,
    matchedSlugs: [...item.matchedSlugs],
  }));
}

/**
 * Compute the freshest `YYYY-MM-DD` UTC date across `fallbackIso` and any
 * active bulletins for sitemap `<lastmod>` freshness without fabricating dates.
 */
export function latestBulletinDate(
  bulletins: ReadonlyArray<Pick<OemBulletin, "publishedAt">>,
  fallbackIso: string
): string {
  let latestMs = Number.NaN;
  const fallbackMs = Date.parse(fallbackIso);
  if (!Number.isNaN(fallbackMs)) {
    latestMs = fallbackMs;
  }
  for (const item of bulletins) {
    const parsed = Date.parse(item.publishedAt);
    if (!Number.isNaN(parsed) && (Number.isNaN(latestMs) || parsed > latestMs)) {
      latestMs = parsed;
    }
  }
  if (Number.isNaN(latestMs)) return "";
  return new Date(latestMs).toISOString().slice(0, 10);
}

function formatFeedLabel(sourceFeed: string): string {
  return Object.hasOwn(FEED_LABELS, sourceFeed)
    ? FEED_LABELS[sourceFeed]
    : sourceFeed;
}

/**
 * Render the approved amber "LIVE OEM ADVISORY" banner HTML for public
 * equipment, parameter, and Rosetta Stone pages. Returns `""` when there are
 * no valid bulletins with `https://` official URLs.
 */
export function renderBulletinBannerHtml(
  bulletins: ReadonlyArray<OemBulletin>,
  modelLabel: string
): string {
  const safeItems = bulletins
    .map((b) => {
      const safeUrl = sanitizeHttpsUrl(b.officialUrl);
      if (!safeUrl || !b.title.trim()) return null;
      return { ...b, officialUrl: safeUrl };
    })
    .filter((item): item is OemBulletin => item !== null);

  if (safeItems.length === 0) return "";

  const hasRecallOrCritical = safeItems.some(
    (item) => item.advisoryType === "recall" || item.severity === "critical"
  );
  const badgeText = hasRecallOrCritical
    ? "LIVE OEM RECALL / CRITICAL ADVISORY"
    : "LIVE OEM ADVISORY";
  const escapedLabel = escapeHtml(modelLabel.trim() || "this equipment");
  const countLabel =
    safeItems.length === 1
      ? "1 active official advisory"
      : `${safeItems.length} active official advisories`;

  const listHtml = safeItems
    .map((item) => {
      const dateStr = item.publishedAt.slice(0, 10);
      const typeLabel = Object.hasOwn(ADVISORY_TYPE_LABELS, item.advisoryType)
        ? ADVISORY_TYPE_LABELS[item.advisoryType]
        : "SECURITY ADVISORY";
      const sourceLabel = escapeHtml(formatFeedLabel(item.sourceFeed));
      const severityAttr = escapeHtml(item.severity);
      const titleHtml = escapeHtml(item.title);
      const summaryHtml = item.summary
        ? `<p class="oem-bulletin-summary">${escapeHtml(item.summary)}</p>`
        : "";
      const href = escapeHtml(item.officialUrl);

      return `<li class="oem-bulletin-item" data-severity="${severityAttr}">
      <div class="oem-bulletin-meta">
        <span class="oem-bulletin-type">${escapeHtml(typeLabel)}</span>
        <span class="oem-bulletin-source">${sourceLabel}</span>
        <time datetime="${escapeHtml(dateStr)}">${escapeHtml(dateStr)}</time>
      </div>
      <div class="oem-bulletin-title">${titleHtml}</div>
      ${summaryHtml}
      <a class="oem-bulletin-link" href="${href}" target="_blank" rel="noopener noreferrer" data-cta="bulletin_link_clicked">Read official source advisory &rarr;</a>
    </li>`;
    })
    .join("\n");

  return `<aside class="oem-bulletin-banner" role="note" aria-label="Live OEM advisory for ${escapedLabel}" data-advisory-policy="update_advisory_only">
  <div class="oem-bulletin-header">
    <span class="oem-bulletin-badge">${escapeHtml(badgeText)}</span>
    <span class="oem-bulletin-count">${escapeHtml(countLabel)} for ${escapedLabel}</span>
  </div>
  <ul class="oem-bulletin-list">
${listHtml}
  </ul>
  <p class="oem-bulletin-disclaimer">${escapeHtml(BULLETIN_ADVISORY_NOTICE)}</p>
</aside>`;
}
