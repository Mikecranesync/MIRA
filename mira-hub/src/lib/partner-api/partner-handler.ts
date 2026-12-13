import {
  lookupPartnerCrosswalk,
  lookupPartnerItems,
} from "@/lib/partner-api/catalog";
import { hashKey, parseBearer, resolveI3xKey } from "@/lib/i3x/auth";
import { consumeRateLimit } from "@/lib/ip-rate-limit";
import { evaluate } from "../../../../packages/mira-safety-guard/ts/index";

const REQUEST_LIMIT = 60;
const WINDOW_MS = 60_000;
export const TRIAL_DAILY_LIMIT = 50;
export const PAID_DAILY_LIMIT = 1_000;
export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_RESULT_LIMIT = 10;
const MAX_RESULT_LIMIT = 25;
const MAX_TERM_LENGTH = 256;

type LookupKind = "faults" | "specs" | "crosswalk";

/** Map an `i3x_api_keys.label` to its daily request quota. */
export function dailyLimitForLabel(label: string | null | undefined): number {
  return label?.trim().toLowerCase() === "trial-50-per-day"
    ? TRIAL_DAILY_LIMIT
    : PAID_DAILY_LIMIT;
}

export async function handlePartnerLookup(
  request: Request,
  kind: LookupKind,
): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers });

  const token = parseBearer(request.headers.get("authorization"));
  const identity = token ? await resolveI3xKey(request) : null;
  if (!token || !identity) {
    headers.set("WWW-Authenticate", 'Bearer realm="FactoryLM"');
    return json({ error: "unauthorized" }, 401);
  }
  const { tenantId, label } = identity;

  const bucketKey = `${tenantId}:${hashKey(token)}`;
  const dailyLimit = dailyLimitForLabel(label);
  const dailyQuota = consumeRateLimit(
    "factorylm-partner-v1-daily",
    bucketKey,
    dailyLimit,
    DAILY_WINDOW_MS,
  );
  headers.set("X-RateLimit-Daily-Limit", String(dailyLimit));
  headers.set("X-RateLimit-Daily-Remaining", String(dailyQuota.remaining));

  const quota = consumeRateLimit(
    "factorylm-partner-v1",
    bucketKey,
    REQUEST_LIMIT,
    WINDOW_MS,
  );
  headers.set("X-RateLimit-Limit", String(REQUEST_LIMIT));
  headers.set("X-RateLimit-Remaining", String(quota.remaining));

  if (dailyQuota.retryAfterSeconds !== null) {
    headers.set("Retry-After", String(dailyQuota.retryAfterSeconds));
    return json({ error: "daily_quota_exceeded" }, 429);
  }
  if (quota.retryAfterSeconds !== null) {
    headers.set("Retry-After", String(quota.retryAfterSeconds));
    return json({ error: "rate_limited" }, 429);
  }

  const params = new URL(request.url).searchParams;
  const term = (name: string) => params.get(name)?.trim() || undefined;
  const q = term("q") ?? "";
  const concept = kind === "crosswalk" ? term("concept") : undefined;
  const code = term("code");
  const filters = kind === "crosswalk"
    ? {
      fromSeries: term("from_series"),
      toSeries: term("to_series"),
      ...(code ? { code } : {}),
    }
    : { manufacturer: term("manufacturer"), series: term("series"), code };
  const terms = [q, concept, ...Object.values(filters)].filter(
    (value): value is string => !!value,
  );
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_RESULT_LIMIT : Math.min(Number(rawLimit), MAX_RESULT_LIMIT);
  if (
    (!q && !concept && !(kind === "crosswalk" && code)) ||
    (rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
    limit < 1 ||
    terms.some((value) => value.length > MAX_TERM_LENGTH || value.includes("\0"))
  ) {
    return json({ error: "invalid_request" }, 400);
  }

  // Keep unrelated filters from changing the safety context of the query.
  const verdict = evaluate(terms.join(". "));
  if (verdict.action === "BLOCK") {
    return json({
      status: "not_found",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: verdict,
    }, 403);
  }
  const safety = verdict.action === "WARN" ? { safety_notice: verdict } : {};

  try {
    const result = kind === "crosswalk"
      ? await lookupPartnerCrosswalk(tenantId, { concept, q: q || undefined, ...filters, limit }, request.signal)
      : await lookupPartnerItems(tenantId, { kind, q, ...filters, limit }, request.signal);
    return json({
      status: result.items.length ? "ok" : "not_found",
      ...result,
      ...safety,
    });
  } catch {
    return json({
      error: "catalog_unavailable",
      status: "not_found",
      catalogAvailable: false,
      items: [],
      ...safety,
    }, 503);
  }
}
