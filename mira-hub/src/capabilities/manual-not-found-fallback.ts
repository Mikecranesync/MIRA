/**
 * ADR-0040 decision 1 (Mike, 2026-12-01): when authoritative evidence is unavailable, MIRA
 * automatically gives useful general guidance, clearly distinguished from verified technical facts.
 *
 * Before this module, four Gate G arms in the notebook chat route answered a manual miss with a
 * fixed refusal and never called the model. On those arms the turn now takes the general lane:
 * the general prompt plus MANUAL_NOT_FOUND_DIRECTIVE, the general evidence label, no citations, the
 * exact-setting floor, and a fixed server-written preface that states the miss as a miss.
 *
 * Every other Gate G arm keeps its refusal or question: a held component, the manual library being
 * unreachable, a decline on model-specific work, the acquisition and identity prompts, photo part
 * lookups, and the wrong-model guards (a different machine's manual is never answered from). Safety
 * stops run before Gate G and are untouched.
 */

/** The four Gate G arms that become labelled general help. */
export type ManualNotFoundArm =
  | "notebook_no_support"
  | "machine_no_evidence"
  | "library_other_model"
  | "photo_no_match";

/**
 * The inputs that decide which Gate G arm wins, in the route's own precedence order
 * (route.ts, `abstainAnswerBase`). Each field is true when that arm's condition holds.
 */
export interface GateGArmInputs {
  componentHold: boolean;
  componentScopeWithoutNotebook: boolean;
  libraryUnreachableForMachine: boolean;
  unidentifiedServiceDecline: boolean;
  photoPartLookup: boolean;
  photoPartCompatibility: boolean;
  libraryNotForAsk: boolean;
  /** The question asks for a documented value of the model it names (same predicate as the kept
   *  missingModelManual arm): an unsupported critical value is withheld, never answered generally. */
  libraryNotForAskDocumentedValue: boolean;
  declineForMachine: boolean;
  acquisitionText: boolean;
  unboundManualRequest: boolean;
  candidateAcquisitionText: boolean;
  missingModelManual: boolean;
  noEvidenceForMachine: boolean;
  visualEntry: boolean;
  /** Any of the notebook wrong-model guards fired (sibling of record, ambiguous model, named-model
   *  mismatch, subject out of reach, unlisted model, other product, excluded tables). */
  wrongModelGuard: boolean;
  notebookRetrieval: boolean;
  /** The question asks for a documented value (rating, setting, torque, limit…) — the
   *  `asksForDocumentedValue` predicate the missingModelManual arm already uses. An unsupported
   *  critical value is withheld on every arm, never answered from general knowledge. */
  documentedValueAsk: boolean;
  /** The search did not complete: the shared-library query failed, or the notebook's vector
   *  lane failed or was skipped. A miss we cannot vouch for is never presented as not found. */
  searchIncomplete: boolean;
  /** A document search actually ran this turn (notebook or shared library). The photo arm's
   *  line says the sources were searched; with no search it keeps the refusal. */
  searchRan: boolean;
}

/**
 * The fallback arm for this Gate G turn, or null when the turn keeps its refusal or question.
 * Mirrors the route's arm order exactly: the first arm whose condition holds wins, and only the
 * four arms above convert. A photo turn whose question also tripped a wrong-model guard keeps the
 * refusal: the photo arm sits above those guards in the route, and answering would hide them.
 */
export function manualNotFoundArm(g: GateGArmInputs): ManualNotFoundArm | null {
  // A wrong-model guard is never answered around, whatever else holds. Today the guards need the
  // notebook's own retrieval and the two library arms need the shared-library search, which the
  // route runs only when notebook retrieval does not (route.ts `oemRetrieval`), so the two never
  // meet. Checking first keeps that true if the paths are ever combined.
  if (g.wrongModelGuard) return null;
  if (g.documentedValueAsk) return null;
  if (g.searchIncomplete) return null;
  if (g.componentHold) return null;
  if (g.componentScopeWithoutNotebook) return null;
  if (g.libraryUnreachableForMachine) return null;
  if (g.unidentifiedServiceDecline) return null;
  if (g.photoPartLookup) return null;
  if (g.photoPartCompatibility) return null;
  if (g.libraryNotForAsk) return g.libraryNotForAskDocumentedValue ? null : "library_other_model";
  if (g.declineForMachine) return null;
  if (g.acquisitionText) return null;
  if (g.unboundManualRequest) return null;
  if (g.candidateAcquisitionText) return null;
  if (g.missingModelManual) return null;
  if (g.noEvidenceForMachine) return "machine_no_evidence";
  if (g.visualEntry) return g.searchRan ? "photo_no_match" : null;
  if (g.notebookRetrieval) return "notebook_no_support";
  return null;
}

// Codex #6286 r1 F3: `asksForDocumentedValue` misses direct setting and limit questions ("what
// should the relief valve be set to") and Spanish ones. On the fallback a missed value ask is
// answered from general knowledge, so this narrower check adds them. It only ever keeps a refusal.
const VALUE_NOUN_EN =
  "(?:voltage|volts|current|amperage|amps|torque|pressure|frequency|setting|setpoint|set\\s*point|rating|limit|capacity|clearance|tolerance|gap|fuse|breaker|wire\\s+(?:size|gauge)|hz|psi|bar|rpm)";
const VALUE_NOUN_ES =
  "(?:voltaje|tensi[oó]n|corriente|amperaje|par(?:\\s+de\\s+apriete)?|torque|presi[oó]n|frecuencia|ajuste|consigna|valor|l[ií]mite|capacidad|holgura|tolerancia|fusible|interruptor|calibre)";
const CRITICAL_VALUE_ASK: RegExp[] = [
  new RegExp(`\\b(?:what|which)\\b[^?.!]{0,50}?\\b${VALUE_NOUN_EN}\\b`, "i"),
  /\bhow\s+(?:much|many|tight|high|low)\b[^?.!]{0,30}?\b(?:torque|pressure|voltage|current|amps|volts|psi|bar|in[-\s]?lbs?|ft[-\s]?lbs?|n[·.]?m)\b/i,
  /\b(?:be\s+)?(?:set|adjusted|torqued|tightened|calibrated)\s+to\s*\??\s*$/i,
  /\b(?:what|which)\b[^?.!]{0,40}?\b(?:set|adjust|torque|tighten|calibrate)\b[^?.!]{0,30}?\bto\b/i,
  // Spanish: `\\b` treats accented letters as non-word characters, so letter lookarounds are used.
  new RegExp(`(?<!\\p{L})(?:cu[aá]l(?:es)?|qu[eé]|cu[aá]nt[oa]s?)(?!\\p{L})[^?.!]{0,50}?(?<!\\p{L})${VALUE_NOUN_ES}(?!\\p{L})`, "iu"),
];

/** True when the question asks for an exact setting, rating or limit (English or Spanish). */
export function asksForCriticalValue(question: string): boolean {
  const q = question.trim();
  return q.length > 0 && CRITICAL_VALUE_ASK.some((re) => re.test(q));
}

/**
 * Appended to GENERAL_SYSTEM_PROMPT on a fallback turn. Corrects the general prompt's "no manual
 * loaded / searched nothing" premise without letting the model claim anything came from a manual.
 */
export const MANUAL_NOT_FOUND_DIRECTIVE = `MANUAL SEARCHED, NOTHING MATCHED — this overrides ONLY the "no manual" and "searched no documentation" premises above; every SAFETY and HONESTY instruction still applies in full. The technician's manuals were searched for this question and no passage matched. A line above your answer already tells them that, so do not repeat it and do not say what any manual does or does not contain. Help from general knowledge:
- Give the general guidance an experienced maintenance technician would give for this kind of equipment and question.
- Never state a model-specific value as fact (rating, setpoint, parameter number or value, torque, fuse or breaker size, carrier frequency, clearance, voltage, discharge or wait time, or what a fault or alarm code means on this model). Say where to confirm it instead: the manual section, the nameplate, or the drive or controller display.
- Never cite pages and never write bracketed markers.`;

const CONFIRM = "Confirm any value or model-specific step in the manual or on the nameplate before you act.";

/**
 * The fixed, server-written line placed above a fallback answer. States what was searched and not
 * found (a miss, never proof the document lacks it) and that what follows is general guidance.
 */
export function manualNotFoundPreface(
  arm: ManualNotFoundArm,
  ctx: { machine?: string | null; requestedModel?: string | null; boundModel?: string | null } = {},
): string {
  const general = "What follows is general guidance, not from your manual.";
  switch (arm) {
    case "notebook_no_support":
      return `ⓘ I couldn't find this in the manuals selected for this notebook. ${general} ${CONFIRM}`;
    case "machine_no_evidence":
      return ctx.machine
        ? `ⓘ I couldn't find this in the ${ctx.machine} manual pages I have. ${general} ${CONFIRM}`
        : `ⓘ I couldn't find this in the manual pages I have for this machine. ${general} ${CONFIRM}`;
    case "library_other_model":
      return ctx.requestedModel && ctx.boundModel
        ? `ⓘ The manual pages I have are for the ${ctx.boundModel}, not the ${ctx.requestedModel}, so none of this comes from them. ${general} ${CONFIRM}`
        : `ⓘ The manual pages I have are for a different model, so none of this comes from them. ${general} ${CONFIRM}`;
    case "photo_no_match":
      return `ⓘ I saw your photo, but I couldn't find anything about it in the selected sources. ${general} ${CONFIRM}`;
  }
}
