// E01 Round 6 (d28210c2d): keep the tablet on the reviewed rule set.
import config from "./round6.rules.json" with { type: "json" };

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
}

const fragments = (config as { fragments?: Record<string, string> }).fragments ?? {};

function compilePattern(pattern: string): RegExp {
  const expanded = pattern.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    const fragment = fragments[name];
    if (fragment === undefined) throw new Error(`Unknown safety rule fragment: ${name}`);
    return `(?:${fragment})`;
  });
  return new RegExp(expanded);
}

const rules = (config.rules as Rule[]).map((rule) => ({
  ...rule,
  conditions: [rule.required, ...(rule.alternatives ?? [])].map((patterns) =>
    patterns.map(compilePattern),
  ),
}));

/** Return the strongest matching signal and the IDs of every matching rule. */
export function evaluate(text: string): Verdict {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-").replace(/[ \t\r\n\f\v\uFEFF]+/g, " ").replace(/^ +| +$/g, "");
  const matches = rules.filter((rule) =>
    rule.conditions.some((patterns) => patterns.every((pattern) => pattern.test(normalized))),
  );
  const strongest = matches.find((rule) => rule.action === "BLOCK") ?? matches[0];
  if (!strongest) {
    return {
      action: "ALLOW", hazard_class: null, standard_ref: null, message: config.allow_message, matched_rules: [],
    };
  }
  return {
    action: strongest.action,
    hazard_class: strongest.hazard_class,
    standard_ref: strongest.standard_ref,
    message: strongest.message,
    matched_rules: matches.map((rule) => rule.id),
  };
}
