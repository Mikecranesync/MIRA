/**
 * Fail-open OEM technical bulletin lookup and MIRA chat advisory card
 * formatter (`oem_bulletins`, migration 123).
 *
 * Design contract (Equipment Intelligence Handoff Plan — Lane 2 / PR 5C-2):
 *   - Read-only advisory surface: never blocks a technician's MIRA turn,
 *     never alters manual-grounded citations, and never acts as a safety stop.
 *   - Strict fail-open: missing NEON_DATABASE_URL, missing table (`42P01`),
 *     missing column (`42703`), or transient DB errors return `[]`.
 *   - Bounded 15-minute TTL cache with short 60s negative cache on DB errors.
 *   - Enforces `update_advisory_only` provenance and `https://`-only official
 *     government/OEM links.
 */

import pool from "@/lib/db";

export const DEFAULT_HUB_BULLETIN_TTL_MS = 15 * 60 * 1000;
export const NEGATIVE_HUB_BULLETIN_TTL_MS = 60 * 1000;
export const MAX_HUB_BULLETIN_CACHE_ENTRIES = 256;
export const DEFAULT_HUB_BULLETIN_LIMIT = 5;
export const MAX_HUB_BULLETIN_LIMIT = 20;

export const HUB_BULLETIN_POLICY = "update_advisory_only" as const;
export const HUB_BULLETIN_NOTICE =
  "Official Source Advisory (update_advisory_only). Sourced from official OEM or government feeds; does not replace verified manual citations or site lockout/tagout procedures.";

export type HubBulletinAdvisoryType =
  | "recall"
  | "safety_bulletin"
  | "firmware_advisory"
  | "security_advisory";

export type HubBulletinSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface HubOemBulletin {
  bulletinId: string;
  sourceFeed: string;
  externalId: string;
  advisoryType: HubBulletinAdvisoryType;
  severity: HubBulletinSeverity;
  manufacturer: string;
  matchedSlugs: string[];
  title: string;
  summary: string;
  officialUrl: string;
  publishedAt: string;
}

export interface HubBulletinWarningCardItem {
  bulletinId: string;
  sourceFeed: string;
  advisoryType: HubBulletinAdvisoryType;
  severity: HubBulletinSeverity;
  title: string;
  summary: string;
  officialUrl: string;
  publishedAt: string;
}

export interface HubBulletinWarningCard {
  kind: "oem_bulletin_advisory";
  advisoryOnly: true;
  policy: typeof HUB_BULLETIN_POLICY;
  equipmentLabel: string;
  severity: HubBulletinSeverity;
  headline: string;
  items: HubBulletinWarningCardItem[];
  notice: string;
  markdown: string;
}

export type HubBulletinQueryFn = (
  slug: string,
  limit: number
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export interface HubBulletinLookupOptions {
  limit?: number;
  ttlMs?: number;
  nowMs?: () => number;
  queryFn?: HubBulletinQueryFn;
  hasDatabaseUrl?: boolean;
}

interface CacheEntry {
  expiresAt: number;
  items: HubOemBulletin[];
}

const VALID_ADVISORY_TYPES = new Set<HubBulletinAdvisoryType>([
  "recall",
  "safety_bulletin",
  "firmware_advisory",
  "security_advisory",
]);

const VALID_SEVERITIES = new Set<HubBulletinSeverity>([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

const SEVERITY_RANK: Record<HubBulletinSeverity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

const hubBulletinCache = new Map<string, CacheEntry>();

export function clearHubBulletinCache(): void {
  hubBulletinCache.clear();
}

export function getHubBulletinCacheSize(): number {
  return hubBulletinCache.size;
}

/** Validate that an official bulletin URL is strictly `https://` with a non-empty host and no userinfo. */
export function sanitizeHubBulletinUrl(raw: unknown): string | null {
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

function clampText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

function escapeMarkdownText(input: string): string {
  return input
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([\\[\]()*_`<>#~!|])/g, "\\$1");
}

function escapeMarkdownHref(url: string): string {
  return url
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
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

export function normalizeHubBulletinRow(
  row: Record<string, unknown>
): HubOemBulletin | null {
  if (!row || typeof row !== "object") return null;

  const bulletinId = clampText(row.bulletin_id ?? row.bulletinId, 128);
  const sourceFeed = clampText(row.source_feed ?? row.sourceFeed, 64);
  const externalId = clampText(row.external_id ?? row.externalId, 256);
  const manufacturer = clampText(row.manufacturer, 120);
  const title = clampText(row.title, 240);
  const summary = clampText(row.summary, 480);
  const officialUrl = sanitizeHubBulletinUrl(row.official_url ?? row.officialUrl);
  const publishedAt = normalizeIsoTimestamp(row.published_at ?? row.publishedAt);

  const rawType = String(
    row.advisory_type ?? row.advisoryType ?? ""
  ).trim() as HubBulletinAdvisoryType;
  const rawSeverity = String(row.severity ?? "info").trim() as HubBulletinSeverity;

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
  const severity: HubBulletinSeverity = VALID_SEVERITIES.has(rawSeverity)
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

export function isHubMissingSchemaError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
}

function setBoundedCache(key: string, entry: CacheEntry): void {
  if (hubBulletinCache.has(key)) {
    hubBulletinCache.delete(key);
  } else if (hubBulletinCache.size >= MAX_HUB_BULLETIN_CACHE_ENTRIES) {
    const oldestKey = hubBulletinCache.keys().next().value;
    if (oldestKey !== undefined) {
      hubBulletinCache.delete(oldestKey);
    }
  }
  hubBulletinCache.set(key, entry);
}

async function defaultPoolQuery(
  slug: string,
  limit: number
): Promise<ReadonlyArray<Record<string, unknown>>> {
  const res = await pool.query<Record<string, unknown>>(
    `SELECT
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
       AND matched_slugs @> ARRAY[$1]::text[]
     ORDER BY published_at DESC, bulletin_id ASC
     LIMIT $2`,
    [slug, limit]
  );
  return Array.isArray(res.rows) ? res.rows : [];
}

/**
 * Look up active OEM technical bulletins for a canonical equipment slug.
 * Strictly fail-open: returns `[]` when DB is unconfigured, table is missing
 * (`42P01`), or any query error occurs.
 */
export async function lookupOemBulletinsForSlug(
  slug: string,
  opts: HubBulletinLookupOptions = {}
): Promise<HubOemBulletin[]> {
  const normalizedSlug = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (!VALID_SLUG_RE.test(normalizedSlug)) return [];

  const rawLimit = opts.limit ?? DEFAULT_HUB_BULLETIN_LIMIT;
  const limit = Math.max(
    1,
    Math.min(
      MAX_HUB_BULLETIN_LIMIT,
      Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_HUB_BULLETIN_LIMIT)
    )
  );
  const ttlMs = Math.max(1_000, opts.ttlMs ?? DEFAULT_HUB_BULLETIN_TTL_MS);
  const now = (opts.nowMs ?? Date.now)();
  const cacheKey = `${normalizedSlug}:${limit}`;

  const cached = hubBulletinCache.get(cacheKey);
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
      const configured =
        opts.hasDatabaseUrl ?? Boolean(process.env.NEON_DATABASE_URL?.trim());
      if (!configured) {
        return [];
      }
      rows = await defaultPoolQuery(normalizedSlug, limit);
    }
  } catch (err) {
    if (!isHubMissingSchemaError(err)) {
      console.warn(
        `[mira-hub:oem-bulletins] fail-open lookup error for ${normalizedSlug}`
      );
    }
    setBoundedCache(cacheKey, {
      expiresAt: now + Math.min(ttlMs, NEGATIVE_HUB_BULLETIN_TTL_MS),
      items: [],
    });
    return [];
  }

  const normalized: HubOemBulletin[] = [];
  for (const row of rows) {
    const item = normalizeHubBulletinRow(row);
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

function highestSeverity(items: ReadonlyArray<HubOemBulletin>): HubBulletinSeverity {
  let best: HubBulletinSeverity = "info";
  for (const item of items) {
    if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[best]) {
      best = item.severity;
    }
  }
  return best;
}

/**
 * Format active OEM bulletins into a structured, advisory-only MIRA chat
 * warning card. Returns `null` when there are no valid `https://` bulletins.
 */
export function formatBulletinWarningCard(
  bulletins: ReadonlyArray<HubOemBulletin>,
  equipmentLabel: string
): HubBulletinWarningCard | null {
  const safeItems: HubOemBulletin[] = [];
  for (const b of bulletins) {
    const safeUrl = sanitizeHubBulletinUrl(b.officialUrl);
    if (!safeUrl || !b.title.trim()) continue;
    safeItems.push({ ...b, officialUrl: safeUrl });
  }
  if (safeItems.length === 0) return null;

  const cleanLabel = clampText(equipmentLabel, 120) || "this equipment";
  const severity = highestSeverity(safeItems);
  const hasRecall = safeItems.some((item) => item.advisoryType === "recall");
  const countWord =
    safeItems.length === 1
      ? "1 active official advisory"
      : `${safeItems.length} active official advisories`;
  const headline = hasRecall
    ? `Active OEM recall / official advisory (${countWord}) for ${cleanLabel}`
    : `Official OEM / ICS advisory (${countWord}) for ${cleanLabel}`;

  const cardItems: HubBulletinWarningCardItem[] = safeItems.map((item) => ({
    bulletinId: item.bulletinId,
    sourceFeed: item.sourceFeed,
    advisoryType: item.advisoryType,
    severity: item.severity,
    title: item.title,
    summary: item.summary,
    officialUrl: item.officialUrl,
    publishedAt: item.publishedAt,
  }));

  const bulletLines = cardItems.map((item) => {
    const dateStr = item.publishedAt.slice(0, 10);
    const titleSafe = escapeMarkdownText(item.title);
    const hrefSafe = escapeMarkdownHref(item.officialUrl);
    const tagSafe = escapeMarkdownText(
      `${item.advisoryType.toUpperCase()} · ${item.severity.toUpperCase()} · ${dateStr}`
    );
    return `- **${tagSafe}** — [${titleSafe}](${hrefSafe})`;
  });

  const markdown = [
    `> **${escapeMarkdownText(headline)}**`,
    ...bulletLines.map((line) => `> ${line}`),
    `> _${HUB_BULLETIN_NOTICE}_`,
  ].join("\n");

  return {
    kind: "oem_bulletin_advisory",
    advisoryOnly: true,
    policy: HUB_BULLETIN_POLICY,
    equipmentLabel: cleanLabel,
    severity,
    headline,
    items: cardItems,
    notice: HUB_BULLETIN_NOTICE,
    markdown,
  };
}
