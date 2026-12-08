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
  active_incident?: boolean;
}

const negationPrefix = new RegExp(config.active_incident_negation_prefix);
const clauseBoundary = /[.!?;,\n]/g;

const rules = (config.rules as Rule[]).map((rule) => ({
  ...rule,
  required: rule.required.map((pattern) => new RegExp(pattern, rule.active_incident ? "g" : "")),
}));

function matchesActiveIncident(pattern: RegExp, normalized: string): boolean {
  for (const match of normalized.matchAll(pattern)) {
    const start = match.index ?? 0;
    const prefix = normalized.slice(0, start);
    let clauseStart = 0;
    for (const boundary of prefix.matchAll(clauseBoundary)) {
      clauseStart = (boundary.index ?? 0) + boundary[0].length;
    }
    if (!negationPrefix.test(prefix.slice(clauseStart))) {
      return true;
    }
  }
  return false;
}

function matchingRules(text: string, candidates: typeof rules = rules) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-").replace(/[ \t\r\n\f\v\uFEFF]+/g, " ").replace(/^ +| +$/g, "");
  return candidates.filter((rule) =>
    rule.active_incident
      ? rule.required.every((pattern) => matchesActiveIncident(pattern, normalized))
      : rule.required.every((pattern) => pattern.test(normalized)),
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
