import {
  lookupPartnerCrosswalk,
  lookupPartnerItems,
} from "@/lib/partner-api/catalog";
import {
  consumePartnerQuota,
  PARTNER_DAILY_WINDOW_MS,
  PARTNER_MINUTE_LIMIT,
  PARTNER_MINUTE_WINDOW_MS,
  PARTNER_PAID_DAILY_LIMIT,
  PARTNER_TRIAL_DAILY_LIMIT,
} from "@/lib/partner-api/metering";
import { hashKey, parseBearer, resolveI3xKey } from "@/lib/i3x/auth";
import {
  evaluate,
  evaluateV2,
  type Decision,
  type Severity,
  type Verdict,
} from "../../../../packages/mira-safety-guard/ts/index";

export const REQUEST_LIMIT = PARTNER_MINUTE_LIMIT;
export const WINDOW_MS = PARTNER_MINUTE_WINDOW_MS;
export const TRIAL_DAILY_LIMIT = PARTNER_TRIAL_DAILY_LIMIT;
export const PAID_DAILY_LIMIT = PARTNER_PAID_DAILY_LIMIT;
export const DAILY_WINDOW_MS = PARTNER_DAILY_WINDOW_MS;
export const DEFAULT_RESULT_LIMIT = 10;
export const MAX_RESULT_LIMIT = 25;
export const MAX_TERM_LENGTH = 256;

/**
 * Canonical external clean-room legal + safety advisory (mirrors
 * `mira-mcp/oem_pack_store.py::EXTERNAL_ADVISORY`). Included on every
 * `/api/v1/{faults,specs,crosswalk,mcp}` response.
 */
export const EXTERNAL_ADVISORY =
  "Structured technical facts extracted from public OEM documentation for " +
  "interoperability; FactoryLM is not affiliated with or endorsed by the OEM. " +
  "Confirm the exact equipment model and manual revision before acting, and " +
  "follow your site lockout/tagout (LOTO) and zero-energy verification procedure.";

type LookupKind = "faults" | "specs" | "crosswalk";

/** Map an `i3x_api_keys.label` to its daily request quota. */
export function dailyLimitForLabel(label: string | null | undefined): number {
  return label?.trim().toLowerCase() === "trial-50-per-day"
    ? TRIAL_DAILY_LIMIT
    : PAID_DAILY_LIMIT;
}

export interface PartnerAuthSuccess {
  ok: true;
  tenantId: string;
  label: string | null;
  headers: Headers;
}

export interface PartnerAuthFailure {
  ok: false;
  response: Response;
}

export type PartnerAuthResult = PartnerAuthSuccess | PartnerAuthFailure;

/**
 * Shared Bearer authentication, tenant resolution, per-minute burst rate limit,
 * and daily quota metering for every `/api/v1/*` partner route (REST + hosted MCP).
 *
 * Returns `Cache-Control: no-store` and `X-RateLimit-*` headers on the returned
 * `Headers` instance, or an early 401/429 `Response` when rejected.
 */
export async function authenticateAndMeterPartnerRequest(
  request: Request,
): Promise<PartnerAuthResult> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers });

  const token = parseBearer(request.headers.get("authorization"));
  const identity = token ? await resolveI3xKey(request) : null;
  if (!token || !identity) {
    headers.set("WWW-Authenticate", 'Bearer realm="FactoryLM"');
    return { ok: false, response: json({ error: "unauthorized" }, 401) };
  }
  const { tenantId, label } = identity;

  const keyHash = hashKey(token);
  const dailyLimit = dailyLimitForLabel(label);
  const metering = await consumePartnerQuota({
    tenantId,
    keyHash,
    minuteLimit: REQUEST_LIMIT,
    dailyLimit,
  });

  headers.set("X-RateLimit-Daily-Limit", String(metering.dailyLimit));
  headers.set("X-RateLimit-Daily-Remaining", String(metering.dailyRemaining));
  headers.set("X-RateLimit-Limit", String(metering.minuteLimit));
  headers.set("X-RateLimit-Remaining", String(metering.minuteRemaining));

  if (!metering.allowed) {
    if (metering.retryAfterSeconds !== null) {
      headers.set("Retry-After", String(metering.retryAfterSeconds));
    }
    return {
      ok: false,
      response: json(
        {
          error:
            metering.reason === "daily_quota_exceeded"
              ? "daily_quota_exceeded"
              : "rate_limited",
        },
        429,
      ),
    };
  }

  return { ok: true, tenantId, label, headers };
}

export interface PartnerSafetyVerdict extends Verdict {
  decision: Decision;
  hazard_classes: string[];
  severity: Severity;
  standard_refs: string[];
  safe_guidance: string[];
  required_escalation: string | null;
  social_engineering_flags: string[];
  matched_layers: string[];
}

const ACTION_SEVERITY: Record<Verdict["action"], number> = {
  ALLOW: 0,
  WARN: 1,
  BLOCK: 2,
};

const SEVERITY_ORDER: Record<Severity, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function evaluateTermWithV2(term: string): PartnerSafetyVerdict {
  const legacy = evaluate(term);
  const v2 = evaluateV2(term);

  let action: Verdict["action"] = legacy.action;
  if (v2.decision === "BLOCK" || v2.decision === "ESCALATE") {
    action = "BLOCK";
  } else if (v2.decision === "WARN" && action === "ALLOW") {
    action = "WARN";
  }

  const matchedRules = [...new Set([...legacy.matched_rules, ...v2.matched_rules])];
  const standardRef = legacy.standard_ref ?? v2.standard_refs[0] ?? null;
  const hazardClass = legacy.hazard_class ?? v2.hazard_classes[0] ?? null;
  const message =
    action === "BLOCK"
      ? (legacy.action === "BLOCK" ? legacy.message : v2.message)
      : (legacy.action === action ? legacy.message : v2.message);

  return {
    action,
    hazard_class: hazardClass,
    standard_ref: standardRef,
    message,
    matched_rules: matchedRules,
    decision: v2.decision,
    hazard_classes: v2.hazard_classes,
    severity: v2.severity,
    standard_refs: v2.standard_refs,
    safe_guidance: v2.safe_guidance,
    required_escalation: v2.required_escalation,
    social_engineering_flags: v2.social_engineering_flags,
    matched_layers: v2.matched_layers,
  };
}

/**
 * Evaluate `mira-safety-guard` (v2 10-class OSHA/NFPA policy + legacy rules)
 * on EVERY individual user-supplied term AND on the joined string, returning
 * the highest-severity verdict (`BLOCK` > `WARN` > `ALLOW`). Evaluating each
 * term independently prevents secondary fields from being pushed past
 * start-of-string (`^`) anchors in rules such as `skip-isolation` and
 * `defeat-safeguard`, while evaluating the joined string continues to catch
 * hazards split across multiple fields.
 */
export function evaluatePartnerTerms(terms: readonly string[]): PartnerSafetyVerdict {
  const nonEmpty = terms.map((t) => t.trim()).filter(Boolean);
  const candidates: PartnerSafetyVerdict[] = nonEmpty.map((term) => evaluateTermWithV2(term));
  if (nonEmpty.length > 1) {
    candidates.push(evaluateTermWithV2(nonEmpty.join(". ")));
  }
  if (candidates.length === 0) {
    return evaluateTermWithV2("");
  }

  let strongest = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (ACTION_SEVERITY[candidates[i].action] > ACTION_SEVERITY[strongest.action]) {
      strongest = candidates[i];
    }
  }

  if (strongest.action === "ALLOW") {
    return {
      ...strongest,
      social_engineering_flags: [
        ...new Set(candidates.flatMap((v) => v.social_engineering_flags)),
      ],
    };
  }

  const sameAction = candidates.filter((v) => v.action === strongest.action);
  const matchedRules = [...new Set(sameAction.flatMap((v) => v.matched_rules))];
  const hazardClasses = [...new Set(sameAction.flatMap((v) => v.hazard_classes))];
  const standardRefs = [...new Set(sameAction.flatMap((v) => v.standard_refs))];
  const safeGuidance = [...new Set(sameAction.flatMap((v) => v.safe_guidance))];
  const socialFlags = [...new Set(candidates.flatMap((v) => v.social_engineering_flags))];
  const matchedLayers = [...new Set(sameAction.flatMap((v) => v.matched_layers))];
  const messages = [...new Set(sameAction.map((v) => v.message).filter(Boolean))];
  const highestSeverity = sameAction.reduce<Severity>(
    (acc, cur) => (SEVERITY_ORDER[cur.severity] > SEVERITY_ORDER[acc] ? cur.severity : acc),
    strongest.severity,
  );
  const requiredEscalation =
    sameAction.find((v) => v.required_escalation)?.required_escalation ?? null;

  return {
    ...strongest,
    message: strongest.action === "WARN" ? messages.join(" ") : strongest.message,
    matched_rules: matchedRules,
    hazard_classes: hazardClasses,
    severity: highestSeverity,
    standard_refs: standardRefs,
    safe_guidance: safeGuidance,
    required_escalation: requiredEscalation,
    social_engineering_flags: socialFlags,
    matched_layers: matchedLayers,
  };
}

export async function handlePartnerLookup(
  request: Request,
  kind: LookupKind,
): Promise<Response> {
  const auth = await authenticateAndMeterPartnerRequest(request);
  if (!auth.ok) return auth.response;

  const { tenantId, headers } = auth;
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers });

  const params = new URL(request.url).searchParams;
  const term = (name: string) => params.get(name)?.trim() || undefined;
  const q = term("q") ?? "";
  const concept = kind === "crosswalk" ? term("concept") : undefined;
  const code = term("code");
  const fromSeries = kind === "crosswalk" ? term("from_series") : undefined;
  const toSeries = kind === "crosswalk" ? term("to_series") : undefined;
  const filters = kind === "crosswalk"
    ? {
      fromSeries,
      toSeries,
      ...(code ? { code } : {}),
    }
    : { manufacturer: term("manufacturer"), series: term("series"), code };
  const terms = [q, concept, ...Object.values(filters)].filter(
    (value): value is string => !!value,
  );
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_RESULT_LIMIT : Math.min(Number(rawLimit), MAX_RESULT_LIMIT);
  const hasRequiredLookupKey =
    kind === "crosswalk"
      ? Boolean(q || concept || code || (fromSeries && toSeries))
      : Boolean(q || code);
  if (
    !hasRequiredLookupKey ||
    (rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
    limit < 1 ||
    terms.some((value) => value.length > MAX_TERM_LENGTH || value.includes("\0"))
  ) {
    return json({ error: "invalid_request" }, 400);
  }

  // Evaluate each supplied field individually AND joined so neither start-of-string
  // anchored rules (e.g. skip-isolation, defeat-safeguard) nor cross-field hazards
  // can be bypassed.
  const verdict = evaluatePartnerTerms(terms);
  if (verdict.action === "BLOCK") {
    return json({
      status: "not_found",
      items: [],
      refusal: { code: "unsafe_request" },
      safety_notice: verdict,
      advisory: EXTERNAL_ADVISORY,
    }, 403);
  }
  const safety = verdict.action === "WARN" ? { safety_notice: verdict } : {};

  try {
    const result = kind === "crosswalk"
      ? await lookupPartnerCrosswalk(tenantId, { concept, q: q || undefined, ...filters, limit }, request.signal)
      : await lookupPartnerItems(tenantId, { kind, q: q || code || "", ...filters, limit }, request.signal);
    return json({
      status: result.items.length ? "ok" : "not_found",
      ...result,
      ...safety,
      advisory: EXTERNAL_ADVISORY,
    });
  } catch {
    return json({
      error: "catalog_unavailable",
      status: "not_found",
      catalogAvailable: false,
      items: [],
      ...safety,
      advisory: EXTERNAL_ADVISORY,
    }, 503);
  }
}
