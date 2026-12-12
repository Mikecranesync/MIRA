import { neon } from "@neondatabase/serverless";

export interface OemBulletin {
  title: string;
  official_url: string;
  published_at: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  source_feed: string;
  external_id: string;
}

type AdvisoryRow = Omit<OemBulletin, "published_at"> & { published_at: Date | string };

const TTL_MS = 15 * 60_000;
const MAX_KEYS = 256;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMPTY: readonly OemBulletin[] = Object.freeze([]);

async function readBulletins(slug: string): Promise<AdvisoryRow[]> {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) return [];

  const sql = neon(url, { fetchOptions: { signal: AbortSignal.timeout(750) } });
  return (await sql`
    SELECT title, official_url, published_at, severity, source_feed, external_id
    FROM oem_bulletins
    WHERE is_active AND matched_slugs @> ARRAY[${slug}]::text[]
    ORDER BY published_at DESC, bulletin_id
    LIMIT 5
  `) as AdvisoryRow[];
}

export function createOemBulletinsCache(
  read: (slug: string) => Promise<AdvisoryRow[]> = readBulletins,
  now = Date.now,
) {
  const cache = new Map<string, {
    expires: number;
    pending: Promise<readonly OemBulletin[]>;
  }>();
  return async (slug: string): Promise<readonly OemBulletin[]> => {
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
      .then((rows) => Object.freeze(rows.flatMap(
        ({ title, official_url, published_at, severity, source_feed, external_id }) => {
          const published = new Date(published_at);
          if (!official_url.startsWith("https://") || !Number.isFinite(published.getTime())) return [];
          return [Object.freeze({ title, official_url, published_at: published.toISOString(), severity, source_feed, external_id })];
        },
      )))
      .catch(() => EMPTY);
    cache.set(slug, { expires: now() + TTL_MS, pending });
    return pending;
  };
}

export const getBulletinsForModel = createOemBulletinsCache();
