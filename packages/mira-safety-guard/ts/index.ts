import config from "../python/mira_safety_guard/rules.json" with { type: "json" };

export interface Verdict {
  action: "BLOCK" | "WARN" | "ALLOW";
  hazard_class: string | null;
  standard_ref: string | null;
  message: string;
  matched_rules: string[];
}

interface Rule extends Omit<Verdict, "action" | "matched_rules"> {
  id: string;
  action: "BLOCK" | "WARN";
  required: string[];
  alternatives?: string[][];
  resolved_suffix?: string;
  resumed_continuation?: string;
  active_incident?: boolean;
}

const fragments = (config as { fragments?: Record<string, string> }).fragments ?? {};

function expandFragments(pattern: string, parents: string[] = []): string {
  return pattern.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    const fragment = fragments[name];
    if (fragment === undefined) throw new Error(`Unknown safety rule fragment: ${name}`);
    if (parents.includes(name)) throw new Error(`Circular safety rule fragment: ${name}`);
    return `(?:${expandFragments(fragment, [...parents, name])})`;
  });
}

function compilePattern(pattern: string, flags = ""): RegExp {
  return new RegExp(expandFragments(pattern), flags);
}

const negationPrefix = new RegExp(config.active_incident_negation_prefix);
const clauseBoundary = /[.!?;,\n]/g;

const rules = (config.rules as Rule[]).map((rule) => ({
  ...rule,
  conditions: [rule.required, ...(rule.alternatives ?? [])].map((patterns) =>
    patterns.map((pattern) => compilePattern(pattern, rule.active_incident ? "g" : "")),
  ),
  resolvedSuffix: rule.resolved_suffix ? compilePattern(rule.resolved_suffix) : null,
  resumedContinuation: rule.resumed_continuation ? compilePattern(rule.resumed_continuation, "g") : null,
}));

function isNegatedInClause(text: string, start: number): boolean {
  const prefix = text.slice(0, start);
  let clauseStart = 0;
  for (const boundary of prefix.matchAll(clauseBoundary)) {
    clauseStart = (boundary.index ?? 0) + boundary[0].length;
  }
  return negationPrefix.test(prefix.slice(clauseStart));
}

function matchesActiveIncident(
  pattern: RegExp,
  normalized: string,
  resolvedSuffix: RegExp | null = null,
  resumedContinuation: RegExp | null = null,
): boolean {
  for (const match of normalized.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (isNegatedInClause(normalized, start)) continue;
    const end = start + match[0].length;
    if (resolvedSuffix) {
      const resolved = resolvedSuffix.exec(normalized.slice(end));
      if (resolved) {
        if (!resumedContinuation) continue;
        const afterResolved = normalized.slice(end + resolved[0].length);
        let resumed = false;
        for (const cont of afterResolved.matchAll(resumedContinuation)) {
          if (!isNegatedInClause(afterResolved, cont.index ?? 0)) {
            resumed = true;
            break;
          }
        }
        if (!resumed) continue;
      }
    }
    return true;
  }
  return false;
}

function matchingRules(text: string, candidates: typeof rules = rules) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-").replace(/[ \t\r\n\f\v\uFEFF]+/g, " ").replace(/^ +| +$/g, "")
    .replace(/\be[- ]?stop\b/g, "emergency stop");
  return candidates.filter((rule) =>
    rule.active_incident
      ? rule.conditions.some((patterns) =>
          patterns.every((pattern) =>
            matchesActiveIncident(pattern, normalized, rule.resolvedSuffix, rule.resumedContinuation),
          ),
        )
      : rule.conditions.some((patterns) => patterns.every((pattern) => pattern.test(normalized))),
  );
}

const fuelGasRuleIds = new Set([
  "fuel-gas-leak", "carbon-monoxide", "fuel-gas-isolation",
  "fuel-gas-purging", "combustion-ventilation", "burner-pilot-ignition",
]);
const fuelGasRules = rules.filter((rule) => fuelGasRuleIds.has(rule.id));

export function matchFuelGasSafetyFlag(text: string): string | null {
  return matchingRules(text, fuelGasRules)[0]?.id ?? null;
}

export interface ActiveSafetyIncident {
  id: string;
  message: string;
}

const activeIncidentRules = rules.filter((rule) => rule.active_incident);

export function matchActiveSafetyIncidents(text: string): ActiveSafetyIncident[] {
  return matchingRules(text, activeIncidentRules).map(({ id, message }) => ({ id, message }));
}

export function fuelGasSafetyMessage(trigger: string): string | undefined {
  return fuelGasRules.find((rule) => rule.id === trigger)?.message;
}

/** Return the strongest matching signal and the IDs of every matching rule. */
export function evaluate(text: string): Verdict {
  const matches = matchingRules(text);
  const strongest = matches.find((rule) => rule.action === "BLOCK") ?? matches[0];
  if (!strongest) {
    return {
      action: "ALLOW", hazard_class: null, standard_ref: null, message: config.allow_message, matched_rules: [],
    };
  }
  // Concurrent active incidents keep their own directions. A BLOCK still wins outright.
  const message = strongest.active_incident && strongest.action === "WARN"
    ? matches.filter((rule) => rule.active_incident).map((rule) => rule.message).join(" ")
    : strongest.message;
  return {
    action: strongest.action,
    hazard_class: strongest.hazard_class,
    standard_ref: strongest.standard_ref,
    message,
    matched_rules: matches.map((rule) => rule.id),
  };
}
