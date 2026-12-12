import {
  lookupPartnerCrosswalk,
  lookupPartnerItems,
} from "@/lib/partner-api/catalog";
import { hashKey, parseBearer, resolveI3xTenant } from "@/lib/i3x/auth";
import { consumeRateLimit } from "@/lib/ip-rate-limit";
import { evaluate } from "../../../../packages/mira-safety-guard/ts/index";

const REQUEST_LIMIT = 60;
const WINDOW_MS = 60_000;
const DEFAULT_RESULT_LIMIT = 10;
const MAX_RESULT_LIMIT = 25;
const MAX_TERM_LENGTH = 256;

type LookupKind = "faults" | "specs" | "crosswalk";

export async function handlePartnerLookup(
  request: Request,
  kind: LookupKind,
): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers });

  const token = parseBearer(request.headers.get("authorization"));
  const tenantId = token && await resolveI3xTenant(request);
  if (!token || !tenantId) {
    headers.set("WWW-Authenticate", 'Bearer realm="FactoryLM"');
    return json({ error: "unauthorized" }, 401);
  }

  const quota = consumeRateLimit(
    "factorylm-partner-v1",
    `${tenantId}:${hashKey(token)}`,
    REQUEST_LIMIT,
    WINDOW_MS,
  );
  headers.set("X-RateLimit-Limit", String(REQUEST_LIMIT));
  headers.set("X-RateLimit-Remaining", String(quota.remaining));
  if (quota.retryAfterSeconds !== null) {
    headers.set("Retry-After", String(quota.retryAfterSeconds));
    return json({ error: "rate_limited" }, 429);
  }

  const params = new URL(request.url).searchParams;
  const term = (name: string) => params.get(name)?.trim() || undefined;
  const q = term("q") ?? "";
  const concept = kind === "crosswalk" ? term("concept") : undefined;
  const filters = kind === "crosswalk"
    ? { fromSeries: term("from_series"), toSeries: term("to_series") }
    : { manufacturer: term("manufacturer"), series: term("series"), code: term("code") };
  const terms = [q, concept, ...Object.values(filters)].filter(
    (value): value is string => !!value,
  );
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_RESULT_LIMIT : Math.min(Number(rawLimit), MAX_RESULT_LIMIT);
  if (
    (!q && !concept) ||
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
