import type { QueryConfig } from "pg";
import pool from "@/lib/db";

export interface OemBulletinCard {
  label: "Active OEM Advisory / Recall";
  title: string;
  official_url: string;
  published_at: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
}

type AdvisoryRow = Omit<OemBulletinCard, "label" | "published_at"> & {
  published_at: Date | string;
};

const TTL_MS = 15 * 60_000;
const MAX_KEYS = 256;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMPTY: readonly OemBulletinCard[] = Object.freeze([]);

async function readBulletins(slug: string): Promise<AdvisoryRow[]> {
  if (!process.env.NEON_DATABASE_URL) return [];
  const query: QueryConfig & { query_timeout: number } = {
    text: `SELECT title, official_url, published_at, severity
           FROM oem_bulletins
           WHERE is_active AND matched_slugs @> ARRAY[$1]::text[]
           ORDER BY published_at DESC, bulletin_id
           LIMIT 5`,
    values: [slug],
    query_timeout: 750,
  };
  const { rows } = await pool.query<AdvisoryRow>(query);
  return rows;
}

export function createOemBulletinCards(
  read: (slug: string) => Promise<AdvisoryRow[]> = readBulletins,
  now = Date.now,
) {
  const cache = new Map<string, {
    expires: number;
    pending: Promise<readonly OemBulletinCard[]>;
  }>();
  return async (slug: string): Promise<readonly OemBulletinCard[]> => {
    if (slug.length > 80 || !SLUG.test(slug)) return EMPTY;
    const entry = cache.get(slug);
    if (entry && entry.expires > now()) return entry.pending;

    cache.delete(slug);
    if (cache.size >= MAX_KEYS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    const pending = Promise.resolve()
      .then(() => read(slug))
      .then((rows) => Object.freeze(rows.flatMap(({ title, official_url, published_at, severity }) => {
        const published = new Date(published_at);
        if (!official_url.startsWith("https://") || !Number.isFinite(published.getTime())) return [];
        return [Object.freeze({
          label: "Active OEM Advisory / Recall" as const,
          title,
          official_url,
          published_at: published.toISOString(),
          severity,
        })];
      })))
      .catch(() => EMPTY);
    cache.set(slug, { expires: now() + TTL_MS, pending });
    return pending;
  };
}

export const getOemBulletinCards = createOemBulletinCards();
