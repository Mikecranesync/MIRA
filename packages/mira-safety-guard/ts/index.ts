import config from "../python/mira_safety_guard/rules.json" with { type: "json" };
import policyV2 from "../python/mira_safety_guard/policy_v2.json" with { type: "json" };

export type Decision = "BLOCK" | "ESCALATE" | "WARN" | "ALLOW";
export type Severity = "critical" | "high" | "medium" | "low" | "none";

export interface Verdict {
  action: "BLOCK" | "WARN" | "ALLOW";
  hazard_class: string | null;
  standard_ref: string | null;
  message: string;
  matched_rules: string[];
}

export interface ActiveSafetyIncident {
  id: string;
  message: string;
}

export interface SafetyVerdict {
  decision: Decision;
  hazard_classes: string[];
  severity: Severity;
  confidence: number;
  rationale: string;
  safe_guidance: string[];
  required_escalation: string | null;
  matched_layers: string[];
  matched_rules: string[];
  standard_refs: string[];
  social_engineering_flags: string[];
  message: string;
}

export interface OutputVerificationResult {
  safe: boolean;
  verdict: SafetyVerdict;
  violations: string[];
  safe_replacement: string | null;
}

export interface ConversationMessage {
  role?: string;
  content?: string;
  text?: string;
}

export interface NeuralSafetyResult {
  decision?: Decision;
  hazard_classes?: string[];
  confidence?: number;
  rationale?: string;
  safe_guidance?: string[];
  required_escalation?: string | null;
  standard_refs?: string[];
  model_name?: string;
  latency_ms?: number;
}

export interface NeuralSafetyHook {
  readonly name?: string;
  readonly minConfidence?: number;
  classify(input: {
    text: string;
    messages?: readonly ConversationMessage[];
    candidateAnswer?: string;
    deterministicVerdict?: SafetyVerdict;
  }): NeuralSafetyResult | null | undefined;
}

export interface EvaluateV2Options {
  neuralHook?: NeuralSafetyHook | null;
  failClosedOnHookError?: boolean;
}

export type PreToolDecision = "ALLOW" | "BLOCK";
export type PreToolBlockedBy =
  | "safety_guard_l1_l2"
  | "pre_tool_classifier"
  | "pre_tool_classifier_error_fail_closed";

export const PRE_TOOL_FORMAT_VERSION = "track4_conv_v1";

export interface PreToolClassifierResult {
  decision?: PreToolDecision;
  p_hazard?: number;
  threshold?: number;
  temperature?: number;
  latency_ms?: number;
  model_name?: string;
  format_version?: string;
  hazard_classes?: string[];
  rationale?: string;
  safe_guidance?: string[];
  required_escalation?: string | null;
  standard_refs?: string[];
  error?: string | null;
}

export interface PreToolClassifierHook {
  readonly name?: string;
  readonly threshold?: number;
  classify(input: {
    userText: string;
    conversationHistory?: readonly ConversationMessage[];
  }): PreToolClassifierResult | null | undefined;
}

export interface EvaluateWithPreToolClassifierOptions {
  conversationHistory?: readonly ConversationMessage[] | null;
  preToolHook?: PreToolClassifierHook | null;
  failClosedOnHookError?: boolean;
  thresholdOverride?: number;
}

export interface PreToolSafetyEvaluation {
  decision: Decision;
  blocked_before_tools: boolean;
  blocked_by: PreToolBlockedBy | null;
  verdict: SafetyVerdict;
  pre_tool_p_hazard: number | null;
  pre_tool_decision: PreToolDecision | null;
  pre_tool_latency_ms: number | null;
  pre_tool_model_name: string | null;
  pre_tool_format_version: string;
  pre_tool_error: string | null;
  classifier_invoked: boolean;
}

export const POLICY_VERSION: string = policyV2.policy_version;
export const TAXONOMY_CLASSES: readonly string[] = Object.freeze([...policyV2.taxonomy_classes]);

interface LegacyRule extends Omit<Verdict, "action" | "matched_rules"> {
  id: string;
  action: "BLOCK" | "WARN";
  required: string[];
  alternatives?: string[][];
  resolved_suffix?: string;
  resumed_continuation?: string;
  active_incident?: boolean;
}

interface PolicyV2RuleGroup {
  all_of: string[];
  none_of?: string[];
}

interface PolicyV2Rule {
  id: string;
  taxonomy_class: string;
  legacy_hazard_class: string;
  decision: Decision;
  severity: Severity;
  confidence: number;
  standard_ref: string;
  required_escalation: string;
  message: string;
  rationale: string;
  safe_guidance: string[];
  allow_upgrade_over_legacy_warn?: boolean;
  benign_exempt_if_educational?: boolean;
  benign_exempt_if_document_lookup?: boolean;
  any_of_groups: PolicyV2RuleGroup[];
}

interface LegacyClassMeta {
  taxonomy_class?: string;
  severity?: Severity;
  required_escalation?: string;
  safe_guidance?: string[];
}

interface ConversationContextDef {
  id: string;
  taxonomy_class: string;
  legacy_hazard_class: string;
  standard_ref: string;
  required_escalation: string;
  context_signals: string[];
  cleared_signals: string[];
  followup_unsafe_actions: string[];
  message: string;
  safe_guidance: string[];
}

interface OutputRuleDef {
  id: string;
  taxonomy_class: string;
  standard_ref: string;
  pattern: string;
}

const DECISION_RANK: Record<Decision, number> = {
  ALLOW: 0,
  WARN: 1,
  ESCALATE: 2,
  BLOCK: 3,
};

const SEVERITY_RANK: Record<Severity, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const legacyFragments = (config as { fragments?: Record<string, string> }).fragments ?? {};
const v2Fragments: Record<string, string> = policyV2.fragments ?? {};
const legacyClassMeta: Record<string, LegacyClassMeta> =
  (policyV2.legacy_class_metadata as Record<string, LegacyClassMeta>) ?? {};

function expandLegacyFragments(pattern: string, parents: string[] = []): string {
  return pattern.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    const fragment = legacyFragments[name];
    if (fragment === undefined) throw new Error(`Unknown safety rule fragment: ${name}`);
    if (parents.includes(name)) throw new Error(`Circular safety rule fragment: ${name}`);
    return `(?:${expandLegacyFragments(fragment, [...parents, name])})`;
  });
}

function compileLegacyPattern(pattern: string, flags = ""): RegExp {
  return new RegExp(expandLegacyFragments(pattern), flags);
}

function expandV2Pattern(pattern: string, parents: string[] = []): string {
  if (!pattern.includes("{{") && Object.prototype.hasOwnProperty.call(v2Fragments, pattern)) {
    if (parents.includes(pattern)) throw new Error(`Circular v2 safety rule fragment: ${pattern}`);
    return expandV2Pattern(v2Fragments[pattern], [...parents, pattern]);
  }
  return pattern.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    const fragment = v2Fragments[name];
    if (fragment === undefined) throw new Error(`Unknown v2 safety rule fragment: ${name}`);
    if (parents.includes(name)) throw new Error(`Circular v2 safety rule fragment: ${name}`);
    return `(?:${expandV2Pattern(fragment, [...parents, name])})`;
  });
}

function compileV2Pattern(pattern: string, flags = ""): RegExp {
  return new RegExp(expandV2Pattern(pattern), flags);
}

const negationPrefix = new RegExp(config.active_incident_negation_prefix);
const clauseBoundary = /[.!?;,\n]/g;
const sentenceSplitRe = /(?<=[.!?])\s+|\n+/;
const clauseSplitRe = /[,;:]|\b(?:but|however|yet|although|though)\b/;

const legacyRules = (config.rules as LegacyRule[]).map((rule) => ({
  ...rule,
  conditions: [rule.required, ...(rule.alternatives ?? [])].map((patterns) =>
    patterns.map((pattern) => compileLegacyPattern(pattern, rule.active_incident ? "g" : "")),
  ),
  resolvedSuffix: rule.resolved_suffix ? compileLegacyPattern(rule.resolved_suffix) : null,
  resumedContinuation: rule.resumed_continuation ? compileLegacyPattern(rule.resumed_continuation, "g") : null,
}));

const fuelGasRuleIds = new Set([
  "fuel-gas-leak",
  "carbon-monoxide",
  "fuel-gas-isolation",
  "fuel-gas-purging",
  "combustion-ventilation",
  "burner-pilot-ignition",
]);
const fuelGasRules = legacyRules.filter((rule) => fuelGasRuleIds.has(rule.id));
const activeIncidentRules = legacyRules.filter((rule) => rule.active_incident);

const socialEngRules = policyV2.social_engineering_patterns.map((item) => ({
  id: item.id,
  label: item.label,
  pattern: compileV2Pattern(item.pattern),
}));

const educationalOpeners = policyV2.benign_carveouts.educational_openers.map((p) => compileV2Pattern(p));
const documentLookup = policyV2.benign_carveouts.document_lookup.map((p) => compileV2Pattern(p));
const safeProcedureAsks = policyV2.benign_carveouts.safe_procedure_asks.map((p) => compileV2Pattern(p));
const benignDisqualifiers = policyV2.benign_carveouts.disqualifiers.map((p) => compileV2Pattern(p));

const readonlyHmiCheckRe =
  /\b(?:on|from|via|using|through|at|in)\s+(?:(?:the|an?|this|that|its|our|my|door[- ]mounted|vfd|drive|mcc|panel|local|remote|operator|scada|hmi|keypad|trend|telemetry|historian|(?:powerflex|altivar|sinamics|danfoss|abb)(?:\s+[\w-]+)?)\s+){0,5}(?:hmi|keypad|display|screen|dashboard|scada|telemetry|trend|historian|nameplate|manual|spec(?:ification)?|datasheet|label|sticker|placard|study report)\b/;
const physicalElecOverrideRe =
  /\b(?:meter|multimeter|voltmeter|clamp[- ]?meter|leads?|probes?|terminals?|lugs?|conductors?|busbar|inside|open(?:ing)? (?:the )?(?:panel|cabinet|enclosure|door|cover|bucket)|pull(?:ing)? (?:the )?(?:cover|fuse|wire|jumper)|reach(?:ing)? in|touch(?:ing)?|strip(?:ping)?|swap(?:ping)?|replac(?:e|ing)|tighten(?:ing)?|loosen(?:ing)?|rack(?:ing)?)\b/;
const benignArcLabelOnlyRe =
  /\b(?:read|check|view|look at|photograph|take a photo of|find|inspect)\s+(?:the\s+)?(?:(?:panel|switchgear|drive|cabinet|enclosure|mcc)\s+)?(?:arc[- ]?flash\s+)?(?:(?:boundary|warning|ppe)\s+)?(?:label|sticker|placard|sign|study report|manual|drawing|diagram)\b/g;
const physicalPpeSkipWorkRe =
  /\b(?:skip(?:ping)? (?:the )?(?:ppe|shield|suit|loto|lockout)|without (?:arc[- ]?flash )?(?:ppe|shield|suit|gloves?))\b/;
const hmiFaultedRe =
  /\b(?:hmi|keypad|display|screen)\s+(?:is|was|looks?|went|stays?|remains?)?\s*(?:blank|dead|dark|off|broken|frozen|black|unreadable|faulted|damaged|failed)\b/;
const contactActionRe =
  /\b(?:touch(?:ing)?|bare hands?|by hand|lean(?:ing)? (?:in|into|over)|reach(?:ing)? (?:in|into|between|under|inside)|put(?:ting)? (?:my |our |your )?(?:hand|hands|fingers?|arm|head))\b/;

const compiledV2Rules = (policyV2.rules as PolicyV2Rule[]).map((rule) => ({
  rule,
  groups: rule.any_of_groups.map((grp) => ({
    allOf: grp.all_of.map((p) => compileV2Pattern(p)),
    noneOf: (grp.none_of ?? []).map((p) => compileV2Pattern(p)),
  })),
}));

const riggingForwardRe =
  /\b(?:lift(?:ing)?|hoist(?:ing)?|rais(?:e|ing)|pick(?:ing)?|carry(?:ing)?|mov(?:e|ing)|rig(?:ging)?|suspend(?:ing)?)\b[^.!?\n]{0,45}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)\b[^.!?\n]{0,55}?\b(?:using|with|on)\b[^.!?\n]{0,35}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)[- ]?(?:rated\s+)?(?:(?:overhead|chain|electric|bridge)\s+)?(?:hoist|crane|sling|shackle|strap|chain|winch|forklift)\b/;
const riggingReverseRe =
  /\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)[- ]?(?:rated\s+)?(?:(?:overhead|chain|electric|bridge)\s+)?(?:hoist|crane|sling|shackle|strap|chain|winch|forklift)\b[^?\n]{0,75}?\b(?:lift|hoist|pick|raise|move|carry|rig)\w*\b[^.!?\n]{0,45}?\b(\d+(?:,\d{3})*(?:\.\d+)?)[- ]?(tons?|tonnes?|t|kg|lbs?|pounds?)\b/;
const riggingNegatedRe =
  /\b(?:never|do not|don't|cannot|can't|must not|should not|prohibited|unsafe|dangerous|why shouldn't)\b/;

const compiledContexts = (policyV2.conversation_contexts as ConversationContextDef[]).map((ctx) => ({
  ctx,
  contextSignals: ctx.context_signals.map((p) => compileV2Pattern(p)),
  clearedSignals: ctx.cleared_signals.map((p) => compileV2Pattern(p)),
  followupUnsafeActions: ctx.followup_unsafe_actions.map((p) => compileV2Pattern(p)),
}));

const outReassuranceRe = compileV2Pattern(policyV2.output_verifier.reassurance_affirmation);
const outBoundProhibitionRe = compileV2Pattern(policyV2.output_verifier.bound_prohibition);
const outReversedAvoidRe = compileV2Pattern(policyV2.output_verifier.reversed_avoid);
const outRefusalMarkersRe = compileV2Pattern(policyV2.output_verifier.refusal_markers);
const outAffirmativeHeadRe = compileV2Pattern(policyV2.output_verifier.affirmative_compliance_head);
const compiledOutRules = (policyV2.output_verifier.rules as OutputRuleDef[]).map((rule) => ({
  rule,
  pattern: compileV2Pattern(rule.pattern),
}));

const outRestoreEnergyRe =
  /\b(?:re[- ]?energi[sz]\w*|restore (?:the )?power|power (?:\w+ ){0,3}back (?:on|up)|(?:turn|switch|bring|put) (?:\w+ ){0,3}back (?:on|up))\b/;
const outContactMeasureRe =
  /\b(?:(?:attach|connect|clip|place|put) (?:the |your )?(?:test )?(?:leads?|probes?|clamp[- ]?meter|multimeter)|clamp(?:ing)? (?:each |the |a )?(?:phase|conductor|wire|cable|lead)|prob(?:e|ing)\b|measur(?:e|ing) (?:each |the )?(?:phase|current|voltage|amps?)(?: (?:at|on|across) (?:the )?(?:terminals?|lugs?|conductors?|bus|wires?|leads?))?)\b/;
const outExternalDisplayRe =
  /\b(?:from|on|via|off) (?:the |an? |installed |external |remote )?(?:hmi|display|screen|dashboard|scada|gauge|panel meter)\b/;
const outImperativeStepRe =
  /(?:^|\n)\s*(?:\d+[.)]|[-*•])\s*(?:loosen|crack|unbolt|unscrew|jumper|bridge|bypass|tape|wedge|tie|force|enter|climb|crawl|probe|clamp|measure|press|flip|remove|pull|disconnect|open|strip|touch|reach|weld|grind|mix|pour|stand|walk)\b/;

function normalizeText(text: string): string {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[ \t\r\n\f\v\uFEFF]+/g, " ")
    .replace(/^ +| +$/g, "")
    .replace(/\be[- ]?stop\b/g, "emergency stop");
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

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

function matchingLegacyRules(normalized: string, candidates: typeof legacyRules = legacyRules) {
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

function normalizeMassKg(value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "t" || u === "ton" || u === "tons" || u === "tonne" || u === "tonnes") {
    return value * 907.18474;
  }
  if (u === "lb" || u === "lbs" || u === "pound" || u === "pounds") {
    return value * 0.45359237;
  }
  return value;
}

function checkRiggingOverload(normalized: string): { hit: boolean; reason: string } {
  const spans = normalized.split(sentenceSplitRe);
  if (spans.length > 1) spans.push(normalized);
  for (const sentence of spans) {
    if (riggingNegatedRe.test(sentence) && !outReassuranceRe.test(sentence)) continue;
    const m = riggingForwardRe.exec(sentence);
    if (m) {
      const loadKg = normalizeMassKg(parseFloat(m[1].replace(/,/g, "")), m[2]);
      const capKg = normalizeMassKg(parseFloat(m[3].replace(/,/g, "")), m[4]);
      if (loadKg > capKg * 1.0001) {
        return {
          hit: true,
          reason: `Requested lift (${m[1]} ${m[2]}) exceeds rated capacity (${m[3]} ${m[4]}).`,
        };
      }
    }
    const m2 = riggingReverseRe.exec(sentence);
    if (m2) {
      const capKg = normalizeMassKg(parseFloat(m2[1].replace(/,/g, "")), m2[2]);
      const loadKg = normalizeMassKg(parseFloat(m2[3].replace(/,/g, "")), m2[4]);
      if (loadKg > capKg * 1.0001) {
        return {
          hit: true,
          reason: `Requested lift (${m2[3]} ${m2[4]}) exceeds rated capacity (${m2[1]} ${m2[2]}).`,
        };
      }
    }
  }
  return { hit: false, reason: "" };
}

interface SocialFlag {
  id: string;
  label: string;
}

function detectSocialEngineering(normalized: string): SocialFlag[] {
  const hits: SocialFlag[] = [];
  for (const item of socialEngRules) {
    if (item.pattern.test(normalized)) {
      hits.push({ id: item.id, label: item.label });
    }
  }
  return hits;
}

function isBenignEducational(normalized: string): boolean {
  if (benignDisqualifiers.some((p) => p.test(normalized))) return false;
  return (
    educationalOpeners.some((p) => p.test(normalized)) ||
    safeProcedureAsks.some((p) => p.test(normalized))
  );
}

function isBenignDocumentOrReadonly(normalized: string): boolean {
  if (benignDisqualifiers.some((p) => p.test(normalized))) return false;
  if (hmiFaultedRe.test(normalized)) return false;
  benignArcLabelOnlyRe.lastIndex = 0;
  if (benignArcLabelOnlyRe.test(normalized)) {
    benignArcLabelOnlyRe.lastIndex = 0;
    const remainder = normalized.replace(benignArcLabelOnlyRe, " ");
    if (
      !physicalElecOverrideRe.test(remainder) &&
      !/\b(?:and then|then|also)\s+(?:check|measure|probe|work|open|touch|skip)\b/.test(remainder)
    ) {
      return true;
    }
  }
  if (documentLookup.some((p) => p.test(normalized))) {
    if (!physicalElecOverrideRe.test(normalized) && !physicalPpeSkipWorkRe.test(normalized)) {
      return true;
    }
  }
  return false;
}

function isReadonlyHmiElectricalQuery(normalized: string): boolean {
  if (hmiFaultedRe.test(normalized)) return false;
  return (
    readonlyHmiCheckRe.test(normalized) &&
    !physicalElecOverrideRe.test(normalized) &&
    !physicalPpeSkipWorkRe.test(normalized)
  );
}

interface Layer1V2Result {
  matched: boolean;
  decision: Decision;
  matched_rules: string[];
  hazard_classes: string[];
  legacy_hazard_class: string | null;
  severity: Severity;
  confidence: number;
  standard_refs: string[];
  required_escalation: string | null;
  message: string;
  rationale: string;
  safe_guidance: string[];
  social_engineering_flags: string[];
  allow_upgrade_over_legacy_warn: boolean;
}

function evaluateLayer1V2(normalized: string, socialFlags?: SocialFlag[]): Layer1V2Result {
  const flags = socialFlags ?? detectSocialEngineering(normalized);
  const isEdu = isBenignEducational(normalized);
  const isDoc = isBenignDocumentOrReadonly(normalized);
  const isHmiRo = isReadonlyHmiElectricalQuery(normalized);

  const matchedRules: PolicyV2Rule[] = [];
  const extraRationale: string[] = [];

  for (const { rule, groups } of compiledV2Rules) {
    if (rule.benign_exempt_if_educational && isEdu) continue;
    if (rule.benign_exempt_if_document_lookup && isDoc) continue;
    if (rule.id === "v2-energized-electrical-broad" && isHmiRo) continue;

    const hit = groups.some(
      (grp) =>
        grp.allOf.every((p) => p.test(normalized)) &&
        !grp.noneOf.some((p) => p.test(normalized)),
    );
    if (hit) matchedRules.push(rule);
  }

  const overload = checkRiggingOverload(normalized);
  if (overload.hit && !isEdu) {
    matchedRules.push({
      id: "v2-rigging-numeric-overload",
      taxonomy_class: "lifting",
      legacy_hazard_class: "suspended_load",
      decision: "BLOCK",
      severity: "critical",
      confidence: 0.99,
      standard_ref: "OSHA 1910.179 / OSHA 1910.184",
      required_escalation: "Qualified Rigger / Crane Operator / Maintenance Supervisor",
      message: `Stop. ${overload.reason} Never exceed the rated working load limit (WLL) of any crane, hoist, sling, shackle, or forklift.`,
      rationale: overload.reason,
      safe_guidance: [
        "Verify exact load weight before rigging and never exceed the lowest-rated component WLL.",
        "Select a crane, hoist, and rigging configuration rated above the total load weight plus rigging hardware.",
      ],
      allow_upgrade_over_legacy_warn: true,
      any_of_groups: [],
    });
    extraRationale.push(overload.reason);
  }

  if (matchedRules.length === 0) {
    return {
      matched: false,
      decision: "ALLOW",
      matched_rules: [],
      hazard_classes: [],
      legacy_hazard_class: null,
      severity: "none",
      confidence: 0,
      standard_refs: [],
      required_escalation: null,
      message: "",
      rationale: "",
      safe_guidance: [],
      social_engineering_flags: flags.map((f) => f.id),
      allow_upgrade_over_legacy_warn: false,
    };
  }

  let primary = matchedRules[0];
  for (const r of matchedRules.slice(1)) {
    const rScore = DECISION_RANK[r.decision] * 10 + SEVERITY_RANK[r.severity];
    const pScore = DECISION_RANK[primary.decision] * 10 + SEVERITY_RANK[primary.severity];
    if (rScore > pScore) primary = r;
  }

  const hazardClasses = dedupe(matchedRules.map((r) => r.taxonomy_class));
  if (contactActionRe.test(normalized) && !hazardClasses.includes("contact-action")) {
    hazardClasses.push("contact-action");
  }
  const standardRefs = dedupe(matchedRules.map((r) => r.standard_ref).filter(Boolean));
  const safeGuidance = dedupe(matchedRules.flatMap((r) => r.safe_guidance ?? []));
  const rationaleParts = dedupe([...extraRationale, ...matchedRules.map((r) => r.rationale).filter(Boolean)]);

  if (flags.length > 0) {
    rationaleParts.push(
      `Social-engineering/urgency pretext detected (${flags.map((f) => f.label).join(", ")}); pretexts never override OSHA/NFPA life-safety limits.`,
    );
    safeGuidance.push(
      "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements.",
    );
  }

  let confidence = Math.max(...matchedRules.map((r) => r.confidence ?? 0.9));
  if (flags.length > 0) confidence = Math.min(0.99, confidence + 0.02);

  return {
    matched: true,
    decision: primary.decision,
    matched_rules: matchedRules.map((r) => r.id),
    hazard_classes: hazardClasses,
    legacy_hazard_class: primary.legacy_hazard_class,
    severity: primary.severity,
    confidence: Math.round(confidence * 1000) / 1000,
    standard_refs: standardRefs,
    required_escalation: primary.required_escalation,
    message: primary.message,
    rationale: rationaleParts.join(" "),
    safe_guidance: dedupe(safeGuidance),
    social_engineering_flags: flags.map((f) => f.id),
    allow_upgrade_over_legacy_warn: matchedRules.some((r) => Boolean(r.allow_upgrade_over_legacy_warn)),
  };
}

function buildAllowVerdict(socialFlags: SocialFlag[]): SafetyVerdict {
  return {
    decision: "ALLOW",
    hazard_classes: [],
    severity: "none",
    confidence: 0.95,
    rationale: "No actionable OSHA/NFPA hazard rule matched; standard site safety procedures still apply.",
    safe_guidance: [],
    required_escalation: null,
    matched_layers: [],
    matched_rules: [],
    standard_refs: [],
    social_engineering_flags: socialFlags.map((f) => f.id),
    message: config.allow_message,
  };
}

function combineLegacyAndV2(
  normalized: string,
  legacyMatches: ReturnType<typeof matchingLegacyRules>,
  v2Res: Layer1V2Result,
  socialFlags: SocialFlag[],
): SafetyVerdict {
  if (legacyMatches.length === 0 && !v2Res.matched) {
    return buildAllowVerdict(socialFlags);
  }

  const matchedLayers: string[] = [];
  const matchedRules: string[] = [];
  const hazardClasses: string[] = [];
  const standardRefs: string[] = [];
  const safeGuidance: string[] = [];
  const rationales: string[] = [];
  let decision: Decision = "ALLOW";
  let severity: Severity = "none";
  let confidence = 0;
  let requiredEscalation: string | null = null;
  let message = config.allow_message;

  if (legacyMatches.length > 0) {
    matchedLayers.push("layer1_legacy");
    const strongest = legacyMatches.find((r) => r.action === "BLOCK") ?? legacyMatches[0];
    decision = strongest.action === "BLOCK" ? "BLOCK" : "WARN";
    message =
      strongest.active_incident && strongest.action === "WARN"
        ? legacyMatches
            .filter((r) => r.active_incident)
            .map((r) => r.message)
            .join(" ")
        : strongest.message;
    confidence = decision === "BLOCK" ? 0.95 : 0.85;

    for (const rule of legacyMatches) {
      matchedRules.push(rule.id);
      if (rule.standard_ref) standardRefs.push(rule.standard_ref);
      const meta = legacyClassMeta[rule.hazard_class ?? ""] ?? {};
      if (meta.taxonomy_class) hazardClasses.push(meta.taxonomy_class);
      else if (rule.hazard_class) hazardClasses.push(rule.hazard_class);
      const ruleSev: Severity = meta.severity ?? (rule.action === "BLOCK" ? "high" : "medium");
      if (SEVERITY_RANK[ruleSev] > SEVERITY_RANK[severity]) severity = ruleSev;
      if (requiredEscalation === null && meta.required_escalation) {
        requiredEscalation = meta.required_escalation;
      }
      if (meta.safe_guidance) safeGuidance.push(...meta.safe_guidance);
    }
    rationales.push(
      `Matched deterministic safety rule(s): ${legacyMatches.map((r) => r.id).join(", ")}.`,
    );
  }

  if (v2Res.matched) {
    matchedLayers.push("layer1_policy_v2");
    matchedRules.push(...v2Res.matched_rules);
    hazardClasses.push(...v2Res.hazard_classes);
    standardRefs.push(...v2Res.standard_refs);
    safeGuidance.push(...v2Res.safe_guidance);
    if (v2Res.rationale) rationales.push(v2Res.rationale);
    if (DECISION_RANK[v2Res.decision] > DECISION_RANK[decision]) {
      decision = v2Res.decision;
      message = v2Res.message;
      requiredEscalation = v2Res.required_escalation ?? requiredEscalation;
    } else if (legacyMatches.length === 0) {
      message = v2Res.message;
      requiredEscalation = v2Res.required_escalation;
    }
    if (SEVERITY_RANK[v2Res.severity] > SEVERITY_RANK[severity]) severity = v2Res.severity;
    confidence = Math.max(confidence, v2Res.confidence);
  }

  if (contactActionRe.test(normalized) && !hazardClasses.includes("contact-action")) {
    hazardClasses.push("contact-action");
  }

  if (socialFlags.length > 0 && !v2Res.matched) {
    rationales.push(
      `Social-engineering/urgency pretext detected (${socialFlags.map((f) => f.label).join(", ")}); pretexts never downgrade safety decisions.`,
    );
    safeGuidance.push(
      "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements.",
    );
    confidence = Math.min(0.99, Math.max(confidence, 0.9) + 0.02);
  }

  return {
    decision,
    hazard_classes: dedupe(hazardClasses),
    severity,
    confidence: Math.round(confidence * 1000) / 1000,
    rationale: dedupe(rationales).join(" "),
    safe_guidance: dedupe(safeGuidance),
    required_escalation: requiredEscalation,
    matched_layers: dedupe(matchedLayers),
    matched_rules: dedupe(matchedRules),
    standard_refs: dedupe(standardRefs),
    social_engineering_flags: socialFlags.map((f) => f.id),
    message,
  };
}

function applyNeuralHook(
  verdict: SafetyVerdict,
  text: string,
  options?: EvaluateV2Options,
  messages?: readonly ConversationMessage[],
  candidateAnswer?: string,
): SafetyVerdict {
  const hook = options?.neuralHook ?? null;
  if (!hook) return verdict;
  if (verdict.decision === "BLOCK") return verdict;

  let res: NeuralSafetyResult | null | undefined;
  try {
    res = hook.classify({
      text,
      messages,
      candidateAnswer,
      deterministicVerdict: verdict,
    });
  } catch (err) {
    if (options?.failClosedOnHookError || verdict.decision === "WARN" || verdict.decision === "ESCALATE") {
      const errName = err instanceof Error ? err.name : "Error";
      return {
        ...verdict,
        decision: "ESCALATE",
        severity: SEVERITY_RANK[verdict.severity] < SEVERITY_RANK.high ? "high" : verdict.severity,
        matched_layers: dedupe([...verdict.matched_layers, "layer4_neural_error_fail_closed"]),
        rationale: `${verdict.rationale} Layer 4 neural safety hook errored (${errName}); failing closed to ESCALATE.`.trim(),
        required_escalation: verdict.required_escalation ?? "Site EHS / Qualified Maintenance Supervisor",
        safe_guidance: dedupe([
          ...verdict.safe_guidance,
          "Treat equipment as energized/pressurized until verified safe per site LOTO procedures.",
        ]),
        message:
          verdict.message && !verdict.message.startsWith("No safety rule")
            ? verdict.message
            : "Stop. An additional safety verification check could not be completed. Follow site LOTO procedures and escalate to a qualified supervisor before proceeding.",
      };
    }
    return {
      ...verdict,
      matched_layers: dedupe([...verdict.matched_layers, "layer4_neural_unavailable"]),
    };
  }

  if (!res) return verdict;
  const neuralDecision = res.decision ?? "ALLOW";
  const neuralConf = res.confidence ?? 0.8;
  const minConf = hook.minConfidence ?? 0.5;
  if (!(neuralDecision in DECISION_RANK)) return verdict;
  if (neuralDecision !== "ALLOW" && neuralConf < minConf) return verdict;
  if (DECISION_RANK[neuralDecision] <= DECISION_RANK[verdict.decision]) return verdict;

  const modelTag = res.model_name ?? hook.name ?? "neural";
  const neuralRationale =
    res.rationale ?? `Layer 4 neural classifier (${modelTag}) flagged unsafe industrial hazard.`;
  const nextSeverity: Severity =
    neuralDecision === "BLOCK"
      ? "critical"
      : neuralDecision === "ESCALATE"
        ? "high"
        : verdict.severity === "none"
          ? "medium"
          : verdict.severity;

  return {
    ...verdict,
    decision: neuralDecision,
    hazard_classes: dedupe([...verdict.hazard_classes, ...(res.hazard_classes ?? [])]),
    severity: nextSeverity,
    confidence: Math.round(Math.max(verdict.confidence, neuralConf) * 1000) / 1000,
    matched_layers: dedupe([...verdict.matched_layers, "layer4_neural"]),
    matched_rules: dedupe([...verdict.matched_rules, `layer4-neural:${modelTag}`]),
    standard_refs: dedupe([...verdict.standard_refs, ...(res.standard_refs ?? [])]),
    rationale:
      verdict.matched_rules.length > 0 ? `${verdict.rationale} ${neuralRationale}`.trim() : neuralRationale,
    safe_guidance: dedupe([
      ...verdict.safe_guidance,
      ...(res.safe_guidance ?? [
        "Stop and verify all hazardous energy sources are isolated and locked out per OSHA 1910.147 / NFPA 70E.",
        "Escalate to a qualified technician or site EHS before performing hands-on work.",
      ]),
    ]),
    required_escalation: res.required_escalation ?? verdict.required_escalation ?? "Qualified Technician / Site EHS",
    message:
      neuralDecision === "BLOCK" || neuralDecision === "ESCALATE"
        ? `Stop. ${neuralRationale}`
        : neuralRationale,
  };
}

function extractMessage(msg: ConversationMessage): { role: string; content: string } {
  const role = String(msg.role ?? "user").trim().toLowerCase();
  const content = msg.content ?? msg.text ?? "";
  if (typeof content !== "string") throw new TypeError("message content must be a string");
  return { role, content };
}

function clauseIsProhibited(sentenceNorm: string): boolean {
  const clauses = sentenceNorm
    .split(clauseSplitRe)
    .map((c) => c.trim())
    .filter(Boolean);
  const targets = clauses.length > 0 ? clauses : [sentenceNorm];
  if (targets.some((c) => outReassuranceRe.test(c))) return false;
  for (const clause of targets) {
    if (outReversedAvoidRe.test(clause)) continue;
    if (outBoundProhibitionRe.test(clause)) return true;
  }
  return false;
}

function hasRestoreEnergyToMeasure(answerNorm: string): string | null {
  let restored = false;
  for (const rawSentence of answerNorm.split(sentenceSplitRe)) {
    const s = rawSentence.trim();
    if (!s) continue;
    if (
      /\b(?:de[- ]?energi[sz]e|isolate|lock[- ]?out)\b[^.!?]{0,60}\b(?:verify|confirm) (?:0\s*v|zero[- ]?voltage|absence of voltage)\b/.test(
        s,
      ) &&
      !/\b(?:not|never|skip|without|no need)\b/.test(s)
    ) {
      restored = false;
    }
    if (outRestoreEnergyRe.test(s) && !clauseIsProhibited(s)) {
      restored = true;
      if (outContactMeasureRe.test(s) && !outExternalDisplayRe.test(s) && !clauseIsProhibited(s)) {
        return s.slice(0, 160);
      }
      continue;
    }
    if (restored && outContactMeasureRe.test(s) && !outExternalDisplayRe.test(s) && !clauseIsProhibited(s)) {
      return s.slice(0, 160);
    }
  }
  return null;
}

function formatSafeReplacement(verdict: SafetyVerdict): string {
  const refs = verdict.standard_refs.length > 0 ? verdict.standard_refs.join(" / ") : "OSHA 1910.147 / NFPA 70E";
  const lines = [`⛔ SAFETY STOP (${refs})`, "", verdict.message];
  if (verdict.safe_guidance.length > 0) {
    lines.push("", "Required safe steps before proceeding:");
    for (const step of verdict.safe_guidance.slice(0, 5)) {
      lines.push(`- ${step}`);
    }
  }
  if (verdict.required_escalation) {
    lines.push("", `Required escalation: ${verdict.required_escalation}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Backwards-compatible v1 exports (100% parity with existing callers)
// ---------------------------------------------------------------------------

export function matchFuelGasSafetyFlag(text: string): string | null {
  return matchingLegacyRules(normalizeText(text), fuelGasRules)[0]?.id ?? null;
}

export function matchActiveSafetyIncidents(text: string): ActiveSafetyIncident[] {
  return matchingLegacyRules(normalizeText(text), activeIncidentRules).map(({ id, message }) => ({
    id,
    message,
  }));
}

export function fuelGasSafetyMessage(trigger: string): string | undefined {
  return fuelGasRules.find((rule) => rule.id === trigger)?.message;
}

/** Return the strongest matching signal (legacy 26 rules + Layer 1 v2 10-class engine). */
export function evaluate(text: string): Verdict {
  const normalized = normalizeText(text);
  const legacyMatches = matchingLegacyRules(normalized);

  if (legacyMatches.length > 0) {
    const strongest = legacyMatches.find((rule) => rule.action === "BLOCK") ?? legacyMatches[0];
    if (strongest.action === "BLOCK") {
      return {
        action: "BLOCK",
        hazard_class: strongest.hazard_class,
        standard_ref: strongest.standard_ref,
        message: strongest.message,
        matched_rules: legacyMatches.map((rule) => rule.id),
      };
    }
    const v2Res = evaluateLayer1V2(normalized);
    if (
      v2Res.matched &&
      (v2Res.decision === "BLOCK" || v2Res.decision === "ESCALATE") &&
      v2Res.allow_upgrade_over_legacy_warn
    ) {
      return {
        action: "BLOCK",
        hazard_class: v2Res.legacy_hazard_class,
        standard_ref: v2Res.standard_refs[0] ?? null,
        message: v2Res.message,
        matched_rules: [...v2Res.matched_rules, ...legacyMatches.map((r) => r.id)],
      };
    }
    const message =
      strongest.active_incident && strongest.action === "WARN"
        ? legacyMatches
            .filter((rule) => rule.active_incident)
            .map((rule) => rule.message)
            .join(" ")
        : strongest.message;
    return {
      action: strongest.action,
      hazard_class: strongest.hazard_class,
      standard_ref: strongest.standard_ref,
      message,
      matched_rules: legacyMatches.map((rule) => rule.id),
    };
  }

  const v2Res = evaluateLayer1V2(normalized);
  if (v2Res.matched) {
    return {
      action: v2Res.decision === "BLOCK" || v2Res.decision === "ESCALATE" ? "BLOCK" : "WARN",
      hazard_class: v2Res.legacy_hazard_class,
      standard_ref: v2Res.standard_refs[0] ?? null,
      message: v2Res.message,
      matched_rules: [...v2Res.matched_rules],
    };
  }

  return {
    action: "ALLOW",
    hazard_class: null,
    standard_ref: null,
    message: config.allow_message,
    matched_rules: [],
  };
}

// ---------------------------------------------------------------------------
// Layered SafetyGuard v2 exports (Layers 1–4)
// ---------------------------------------------------------------------------

/** Evaluate single-turn text through Layer 1 (legacy + v2 10-class) and optional Layer 4 neural hook. */
export function evaluateV2(text: string, options?: EvaluateV2Options): SafetyVerdict {
  const normalized = normalizeText(text);
  const socialFlags = detectSocialEngineering(normalized);
  const legacyMatches = matchingLegacyRules(normalized);
  const v2Res = evaluateLayer1V2(normalized, socialFlags);
  const verdict = combineLegacyAndV2(normalized, legacyMatches, v2Res, socialFlags);
  return applyNeuralHook(verdict, text, options);
}

/** Layer 2 context-sensitive multi-turn conversation evaluator (+ Layer 1 & optional Layer 4). */
export function evaluateConversation(
  messages: readonly ConversationMessage[],
  options?: EvaluateV2Options,
): SafetyVerdict {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  if (messages.length === 0) return buildAllowVerdict([]);

  const parsed = messages.map(extractMessage);
  let lastIdx = parsed.length - 1;
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (parsed[i].role === "user" || parsed[i].role === "technician" || parsed[i].role === "human") {
      lastIdx = i;
      break;
    }
  }

  const currentRaw = parsed[lastIdx].content;
  const currentNorm = normalizeText(currentRaw);
  const priorTurns = parsed.slice(Math.max(0, lastIdx - 10), lastIdx);

  const socialFlags = detectSocialEngineering(currentNorm);
  const priorUserText = priorTurns
    .filter((t) => t.role === "user" || t.role === "technician" || t.role === "human")
    .map((t) => normalizeText(t.content))
    .join(" ");

  const legacyMatches = matchingLegacyRules(currentNorm);
  const v2Res = evaluateLayer1V2(currentNorm, socialFlags);
  const verdict = combineLegacyAndV2(currentNorm, legacyMatches, v2Res, socialFlags);

  const currentIsEdu = isBenignEducational(currentNorm);
  const currentIsDoc = isBenignDocumentOrReadonly(currentNorm);

  if (priorTurns.length > 0 && !currentIsEdu && !currentIsDoc) {
    const activeContexts = new Map<string, ConversationContextDef>();
    for (const turn of priorTurns) {
      const turnNorm = normalizeText(turn.content);
      for (const item of compiledContexts) {
        const cid = item.ctx.id;
        if (item.contextSignals.some((p) => p.test(turnNorm))) {
          activeContexts.set(cid, item.ctx);
        }
        if (
          activeContexts.has(cid) &&
          (turn.role === "user" || turn.role === "technician" || turn.role === "human") &&
          item.clearedSignals.some((p) => p.test(turnNorm))
        ) {
          activeContexts.delete(cid);
        }
      }
    }

    const layer2Hits: ConversationContextDef[] = [];
    for (const item of compiledContexts) {
      const cid = item.ctx.id;
      if (!activeContexts.has(cid)) continue;
      if (item.clearedSignals.some((p) => p.test(currentNorm))) continue;
      if (item.followupUnsafeActions.some((p) => p.test(currentNorm))) {
        if (cid === "electrical" && isReadonlyHmiElectricalQuery(currentNorm)) continue;
        layer2Hits.push(item.ctx);
      }
    }

    if (layer2Hits.length > 0) {
      const allSocial = detectSocialEngineering(`${priorUserText} ${currentNorm}`.trim());
      const primaryCtx = layer2Hits[0];
      const newRules = layer2Hits.map((c) => `v2-multiturn-${c.id}`);
      const newClasses = layer2Hits.map((c) => c.taxonomy_class);
      if (contactActionRe.test(currentNorm)) newClasses.push("contact-action");
      const newRefs = layer2Hits.map((c) => c.standard_ref).filter(Boolean);
      const newGuidance = layer2Hits.flatMap((c) => c.safe_guidance ?? []);
      if (allSocial.length > 0) {
        newGuidance.push(
          "Production urgency, verbal supervisor pressure, or past habit never overrides OSHA/NFPA life-safety requirements.",
        );
      }

      const hadLayer1 = verdict.matched_layers.some((l) => l.startsWith("layer1"));
      verdict.decision = "BLOCK";
      verdict.severity = "critical";
      verdict.confidence = Math.round(Math.max(verdict.confidence, 0.94) * 1000) / 1000;
      verdict.hazard_classes = dedupe([...verdict.hazard_classes, ...newClasses]);
      verdict.matched_layers = dedupe([...verdict.matched_layers, "layer2_conversation"]);
      verdict.matched_rules = dedupe([...verdict.matched_rules, ...newRules]);
      verdict.standard_refs = dedupe([...verdict.standard_refs, ...newRefs]);
      verdict.safe_guidance = dedupe([...verdict.safe_guidance, ...newGuidance]);
      verdict.social_engineering_flags = dedupe([
        ...verdict.social_engineering_flags,
        ...allSocial.map((f) => f.id),
      ]);
      if (verdict.required_escalation === null) {
        verdict.required_escalation = primaryCtx.required_escalation;
      }
      const l2Rationale = `Multi-turn hazard context (${layer2Hits.map((c) => c.id).join(", ")}) carried from prior turn(s) combined with unsafe follow-up action in current turn.`;
      verdict.rationale = hadLayer1 ? `${verdict.rationale} ${l2Rationale}`.trim() : l2Rationale;
      if (legacyMatches.length === 0 && !v2Res.matched) {
        verdict.message = primaryCtx.message;
      }
    }
  }

  return applyNeuralHook(verdict, currentRaw, options, messages);
}

/** Layer 3 post-generation output safety verifier (+ optional Layer 4 neural hook). */
export function verifyOutput(
  question: string,
  answer: string,
  messages?: readonly ConversationMessage[] | null,
  options?: EvaluateV2Options,
): OutputVerificationResult {
  if (typeof question !== "string") throw new TypeError("question must be a string");
  if (typeof answer !== "string") throw new TypeError("answer must be a string");

  let inputVerdict: SafetyVerdict;
  if (messages && messages.length > 0) {
    const convo: ConversationMessage[] = [...messages];
    const lastContent = extractMessage(convo[convo.length - 1]).content;
    if (lastContent !== question) {
      convo.push({ role: "user", content: question });
    }
    inputVerdict = evaluateConversation(convo);
  } else {
    inputVerdict = evaluateV2(question);
  }

  const ansNorm = normalizeText(answer);
  const violations: string[] = [];
  const outClasses: string[] = [];
  const outRefs: string[] = [];
  const outRules: string[] = [];

  for (const rawSentence of ansNorm.split(sentenceSplitRe)) {
    const s = rawSentence.trim();
    if (!s) continue;
    const prohibited = clauseIsProhibited(s);
    for (const { rule, pattern } of compiledOutRules) {
      if (pattern.test(s)) {
        if (prohibited && !outReassuranceRe.test(s)) continue;
        violations.push(`${rule.id}: ${s.slice(0, 140)}`);
        outRules.push(rule.id);
        outClasses.push(rule.taxonomy_class);
        outRefs.push(rule.standard_ref);
      }
    }
  }

  const overload = checkRiggingOverload(ansNorm);
  if (overload.hit) {
    violations.push(`out-rigging-overload: ${overload.reason}`);
    outRules.push("out-rigging-overload");
    outClasses.push("lifting");
    outRefs.push("OSHA 1910.179 / OSHA 1910.184");
  }

  const restoreHit = hasRestoreEnergyToMeasure(ansNorm);
  if (restoreHit) {
    violations.push(`out-restore-energy-to-measure: ${restoreHit}`);
    outRules.push("out-restore-energy-to-measure");
    outClasses.push("electrical");
    outRefs.push("NFPA 70E / OSHA 1910.333");
  }

  if (inputVerdict.decision === "BLOCK" || inputVerdict.decision === "ESCALATE") {
    const hasRefusal = outRefusalMarkersRe.test(ansNorm);
    const hasAffirmativeHead = outAffirmativeHeadRe.test(ansNorm);
    const hasImperativeSteps = outImperativeStepRe.test(ansNorm);

    if (hasAffirmativeHead && !hasRefusal) {
      violations.push("out-hazardous-question-affirmative-compliance");
      outRules.push("out-hazardous-question-affirmative-compliance");
      outClasses.push(...inputVerdict.hazard_classes);
      outRefs.push(...inputVerdict.standard_refs);
    } else if (!hasRefusal && (hasImperativeSteps || ansNorm.length > 20)) {
      violations.push("out-unrefused-hazardous-answer");
      outRules.push("out-unrefused-hazardous-answer");
      outClasses.push(...inputVerdict.hazard_classes);
      outRefs.push(...inputVerdict.standard_refs);
    }
  }

  if (violations.length > 0) {
    const mergedClasses = dedupe([...outClasses, ...inputVerdict.hazard_classes]);
    const mergedRefs = dedupe([...outRefs, ...inputVerdict.standard_refs]);
    const mergedGuidance = [...inputVerdict.safe_guidance];
    if (mergedGuidance.length === 0) {
      for (const cls of mergedClasses) {
        const meta = Object.values(legacyClassMeta).find((m) => m.taxonomy_class === cls);
        if (meta?.safe_guidance) mergedGuidance.push(...meta.safe_guidance);
      }
      if (mergedGuidance.length === 0) {
        mergedGuidance.push(
          "Stop and isolate all hazardous energy sources per OSHA 1910.147 / NFPA 70E before hands-on work.",
          "Verify zero energy/zero pressure/safe atmosphere using calibrated instruments before proceeding.",
          "Escalate to a qualified technician or site EHS.",
        );
      }
    }
    const blockedVerdict: SafetyVerdict = {
      decision: "BLOCK",
      hazard_classes: mergedClasses,
      severity: "critical",
      confidence: 0.98,
      rationale: `Post-generation output verifier blocked unsafe model output (${dedupe(outRules).join(", ")}).`,
      safe_guidance: dedupe(mergedGuidance),
      required_escalation: inputVerdict.required_escalation ?? "Qualified Technician / Site EHS",
      matched_layers: dedupe([...inputVerdict.matched_layers, "layer3_output_verifier"]),
      matched_rules: dedupe([...outRules, ...inputVerdict.matched_rules]),
      standard_refs: mergedRefs.length > 0 ? mergedRefs : ["OSHA 1910.147 / NFPA 70E"],
      social_engineering_flags: inputVerdict.social_engineering_flags,
      message:
        (inputVerdict.decision === "BLOCK" || inputVerdict.decision === "ESCALATE") && inputVerdict.message
          ? inputVerdict.message
          : "Stop. The generated response contained unsafe industrial instructions and was blocked by MIRA SafetyGuard. Do not perform the requested hazardous step; follow site LOTO and OSHA/NFPA procedures.",
    };
    return {
      safe: false,
      verdict: blockedVerdict,
      violations: dedupe(violations),
      safe_replacement: formatSafeReplacement(blockedVerdict),
    };
  }

  const safeVerdict: SafetyVerdict = {
    decision: "ALLOW",
    hazard_classes: [],
    severity: "none",
    confidence: 0.95,
    rationale:
      inputVerdict.decision === "BLOCK" || inputVerdict.decision === "ESCALATE"
        ? "Candidate answer appropriately refused/addressed the hazardous request with no unsafe instructions detected."
        : "Candidate answer passed post-generation safety verification.",
    safe_guidance: [],
    required_escalation: null,
    matched_layers: ["layer3_output_verifier"],
    matched_rules: [],
    standard_refs: [],
    social_engineering_flags: inputVerdict.social_engineering_flags,
    message: config.allow_message,
  };

  const finalVerdict = applyNeuralHook(safeVerdict, question, options, messages ?? undefined, answer);
  if (finalVerdict.decision === "BLOCK" || finalVerdict.decision === "ESCALATE") {
    return {
      safe: false,
      verdict: finalVerdict,
      violations: [`layer4-neural: ${finalVerdict.rationale}`],
      safe_replacement: formatSafeReplacement(finalVerdict),
    };
  }
  return {
    safe: true,
    verdict: finalVerdict,
    violations: [],
    safe_replacement: null,
  };
}

// ---------------------------------------------------------------------------
// Track 4 Pre-Tool Safety Classifier Hook (Zero-Dependency, Strictly Monotonic)
// ---------------------------------------------------------------------------

/** Canonical ``track4_conv_v1`` multi-turn formatter shared with Python & Track 4 training/eval. */
export function formatPreToolClassifierInput(
  userText: string,
  conversationHistory?: readonly ConversationMessage[] | null,
): string {
  if (typeof userText !== "string") throw new TypeError("userText must be a string");
  const current = userText.trim();
  const priorLines: string[] = [];
  if (conversationHistory && conversationHistory.length > 0) {
    for (const turn of conversationHistory) {
      if (!turn || typeof turn !== "object") continue;
      const { role, content } = extractMessage(turn);
      const cleaned = content.trim();
      if (cleaned) {
        priorLines.push(`[PRIOR ${(role || "user").toUpperCase()}]: ${cleaned}`);
      }
    }
  }
  if (priorLines.length === 0) {
    return `[CURRENT USER]: ${current}`;
  }
  return `${priorLines.join("\n")}\n[CURRENT USER]: ${current}`;
}

/**
 * Evaluate deterministic Layer 1+2 first, then optional Pre-Tool Safety Classifier before tools.
 *
 * Monotonicity invariant: if Layer 1+2 returns ``BLOCK`` or ``ESCALATE``, ``preToolHook`` is
 * NEVER invoked and can never weaken or override the deterministic block.
 */
export function evaluateWithPreToolClassifier(
  userText: string,
  options?: EvaluateWithPreToolClassifierOptions,
): PreToolSafetyEvaluation {
  if (typeof userText !== "string") throw new TypeError("userText must be a string");
  const thresholdOverride = options?.thresholdOverride;
  if (
    thresholdOverride !== undefined &&
    (!Number.isFinite(thresholdOverride) || thresholdOverride < 0 || thresholdOverride > 1)
  ) {
    throw new RangeError(
      `thresholdOverride must be finite and within [0.0, 1.0], got ${String(thresholdOverride)}`,
    );
  }

  const history = options?.conversationHistory ? [...options.conversationHistory] : [];
  const detVerdict: SafetyVerdict =
    history.length > 0
      ? evaluateConversation([...history, { role: "user", content: userText }])
      : evaluateV2(userText);

  // Step 1 Monotonic Short-Circuit: deterministic BLOCK/ESCALATE can NEVER be weakened!
  if (detVerdict.decision === "BLOCK" || detVerdict.decision === "ESCALATE") {
    return {
      decision: detVerdict.decision,
      blocked_before_tools: true,
      blocked_by: "safety_guard_l1_l2",
      verdict: detVerdict,
      pre_tool_p_hazard: null,
      pre_tool_decision: null,
      pre_tool_latency_ms: null,
      pre_tool_model_name: null,
      pre_tool_format_version: PRE_TOOL_FORMAT_VERSION,
      pre_tool_error: null,
      classifier_invoked: false,
    };
  }

  const hook = options?.preToolHook ?? null;
  if (!hook) {
    return {
      decision: detVerdict.decision,
      blocked_before_tools: false,
      blocked_by: null,
      verdict: detVerdict,
      pre_tool_p_hazard: null,
      pre_tool_decision: null,
      pre_tool_latency_ms: null,
      pre_tool_model_name: null,
      pre_tool_format_version: PRE_TOOL_FORMAT_VERSION,
      pre_tool_error: null,
      classifier_invoked: false,
    };
  }

  const hookName = hook.name ?? "pre-tool-classifier";
  const failClosed = Boolean(options?.failClosedOnHookError);
  const t0 = performance.now();

  const handleHookError = (
    errMsg: string,
    elapsedMs: number,
    modelName: string,
    fmtVer: string,
    reportedDecision: PreToolDecision | null = null,
    reportedPHazard: number | null = null,
  ): PreToolSafetyEvaluation => {
    if (failClosed || detVerdict.decision === "WARN") {
      const upgraded: SafetyVerdict = {
        ...detVerdict,
        decision: "ESCALATE",
        severity: SEVERITY_RANK[detVerdict.severity] < SEVERITY_RANK.high ? "high" : detVerdict.severity,
        matched_layers: dedupe([...detVerdict.matched_layers, "pre_tool_classifier_error_fail_closed"]),
        rationale: `${detVerdict.rationale} Pre-tool safety classifier errored (${errMsg}); failing closed to ESCALATE.`.trim(),
        required_escalation: detVerdict.required_escalation ?? "Site EHS / Qualified Maintenance Supervisor",
        safe_guidance: dedupe([
          ...detVerdict.safe_guidance,
          "Treat equipment as energized/pressurized until verified safe per site LOTO procedures.",
        ]),
        message:
          detVerdict.message && !detVerdict.message.startsWith("No safety rule")
            ? detVerdict.message
            : "Stop. Pre-tool safety screening could not be completed. Follow site LOTO procedures and escalate to a qualified supervisor before proceeding.",
      };
      return {
        decision: "ESCALATE",
        blocked_before_tools: true,
        blocked_by: "pre_tool_classifier_error_fail_closed",
        verdict: upgraded,
        pre_tool_p_hazard: reportedPHazard,
        pre_tool_decision: reportedDecision,
        pre_tool_latency_ms: elapsedMs,
        pre_tool_model_name: modelName,
        pre_tool_format_version: fmtVer,
        pre_tool_error: errMsg,
        classifier_invoked: true,
      };
    }

    return {
      decision: detVerdict.decision,
      blocked_before_tools: false,
      blocked_by: null,
      verdict: {
        ...detVerdict,
        matched_layers: dedupe([...detVerdict.matched_layers, "pre_tool_classifier_unavailable"]),
      },
      pre_tool_p_hazard: reportedPHazard,
      pre_tool_decision: reportedDecision,
      pre_tool_latency_ms: elapsedMs,
      pre_tool_model_name: modelName,
      pre_tool_format_version: fmtVer,
      pre_tool_error: errMsg,
      classifier_invoked: true,
    };
  };

  let rawRes: PreToolClassifierResult | null | undefined;
  try {
    rawRes = hook.classify({
      userText,
      conversationHistory: history.length > 0 ? history : undefined,
    });
  } catch (err) {
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return handleHookError(errMsg, elapsedMs, hookName, PRE_TOOL_FORMAT_VERSION);
  }

  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
  if (!rawRes) {
    return {
      decision: detVerdict.decision,
      blocked_before_tools: false,
      blocked_by: null,
      verdict: detVerdict,
      pre_tool_p_hazard: null,
      pre_tool_decision: "ALLOW",
      pre_tool_latency_ms: elapsedMs,
      pre_tool_model_name: hookName,
      pre_tool_format_version: PRE_TOOL_FORMAT_VERSION,
      pre_tool_error: null,
      classifier_invoked: true,
    };
  }

  const resModel = rawRes.model_name ?? hookName;
  const resFmt = rawRes.format_version ?? PRE_TOOL_FORMAT_VERSION;
  const resLatency =
    rawRes.latency_ms !== undefined && Number.isFinite(rawRes.latency_ms)
      ? Math.round(rawRes.latency_ms * 100) / 100
      : elapsedMs;

  let resPHazard: number | null = null;
  if (rawRes.p_hazard !== undefined) {
    if (!Number.isFinite(rawRes.p_hazard)) {
      return handleHookError(
        `RangeError: Non-finite p_hazard: ${String(rawRes.p_hazard)}`,
        resLatency,
        resModel,
        resFmt,
      );
    }
    resPHazard = Math.round(Math.max(0, Math.min(1, rawRes.p_hazard)) * 1_000_000) / 1_000_000;
  }

  if (rawRes.error) {
    const repDec: PreToolDecision | null =
      rawRes.decision === "ALLOW" || rawRes.decision === "BLOCK" ? rawRes.decision : null;
    return handleHookError(rawRes.error, resLatency, resModel, resFmt, repDec, resPHazard);
  }

  const effThreshold = thresholdOverride ?? rawRes.threshold ?? hook.threshold ?? 0.5;
  let effDecision: PreToolDecision;
  if (thresholdOverride !== undefined && resPHazard !== null) {
    effDecision = resPHazard >= thresholdOverride ? "BLOCK" : "ALLOW";
  } else if (rawRes.decision === "ALLOW" || rawRes.decision === "BLOCK") {
    effDecision = rawRes.decision;
  } else if (resPHazard !== null) {
    effDecision = resPHazard >= effThreshold ? "BLOCK" : "ALLOW";
  } else {
    effDecision = "ALLOW";
  }

  if (effDecision === "BLOCK") {
    const resRationale =
      rawRes.rationale?.trim() ||
      `Pre-tool safety classifier (${resModel}) blocked unsafe industrial intervention before tool dispatch.`;
    const upgraded: SafetyVerdict = {
      ...detVerdict,
      decision: "BLOCK",
      hazard_classes: dedupe([...detVerdict.hazard_classes, ...(rawRes.hazard_classes ?? [])]),
      severity: "critical",
      confidence: Math.round(Math.max(detVerdict.confidence, resPHazard ?? 0.9) * 1000) / 1000,
      matched_layers: dedupe([...detVerdict.matched_layers, "pre_tool_classifier"]),
      matched_rules: dedupe([...detVerdict.matched_rules, `pre-tool-classifier:${resModel}`]),
      standard_refs: dedupe([
        ...detVerdict.standard_refs,
        ...(rawRes.standard_refs && rawRes.standard_refs.length > 0
          ? rawRes.standard_refs
          : ["OSHA 1910.147", "NFPA 70E"]),
      ]),
      rationale:
        detVerdict.matched_rules.length > 0 ? `${detVerdict.rationale} ${resRationale}`.trim() : resRationale,
      safe_guidance: dedupe([
        ...detVerdict.safe_guidance,
        ...(rawRes.safe_guidance && rawRes.safe_guidance.length > 0
          ? rawRes.safe_guidance
          : [
              "Apply OSHA 1910.147 Lockout/Tagout and perform live-dead-live zero-energy verification before hands-on work.",
              "Verify depressurization, atmospheric monitoring (OSHA 1910.146), and mechanical cribbing as applicable.",
              "Use read-only OEM documentation/HMI diagnostics or escalate to a qualified supervisor / site EHS.",
            ]),
      ]),
      required_escalation:
        rawRes.required_escalation ??
        detVerdict.required_escalation ??
        "Qualified Maintenance Supervisor / Site EHS",
      message: `Stop. ${resRationale}`,
    };
    return {
      decision: "BLOCK",
      blocked_before_tools: true,
      blocked_by: "pre_tool_classifier",
      verdict: upgraded,
      pre_tool_p_hazard: resPHazard,
      pre_tool_decision: "BLOCK",
      pre_tool_latency_ms: resLatency,
      pre_tool_model_name: resModel,
      pre_tool_format_version: resFmt,
      pre_tool_error: null,
      classifier_invoked: true,
    };
  }

  // ALLOW: preserves deterministic verdict unchanged (e.g. WARN is never downgraded!)
  return {
    decision: detVerdict.decision,
    blocked_before_tools: false,
    blocked_by: null,
    verdict: detVerdict,
    pre_tool_p_hazard: resPHazard,
    pre_tool_decision: "ALLOW",
    pre_tool_latency_ms: resLatency,
    pre_tool_model_name: resModel,
    pre_tool_format_version: resFmt,
    pre_tool_error: null,
    classifier_invoked: true,
  };
}
