/**
 * ADR-0040 decision 1 (Mike, 2026-12-01): when authoritative evidence is unavailable, MIRA
 * automatically gives useful general guidance, clearly distinguished from verified technical facts.
 *
 * Before this module, the notebook chat route answered a manual miss with a fixed refusal and never
 * called the model. On the selected-manuals miss the turn now takes the general lane:
 * the general prompt plus MANUAL_NOT_FOUND_DIRECTIVE, the general evidence label, no citations, the
 * exact-setting floor, and a fixed server-written preface that states the miss as a miss.
 *
 * Every other Gate G arm keeps its refusal or question: a held component, the manual library being
 * unreachable, a decline on model-specific work, the acquisition and identity prompts, photo part
 * lookups, and the wrong-model guards (a different machine's manual is never answered from). Safety
 * stops run before Gate G and are untouched.
 */

/**
 * The one Gate G arm that becomes labelled general help in this slice (Mike, 2026-12-01, decision
 * 2B): the technician's selected manuals were searched and nothing matched. The other manual-miss
 * arms (a confirmed machine with no pages, a question about another model, a photo miss) keep their
 * refusal until a later slice; the broader version is parked on branch
 * `park/s1-general-fallback-broad-244e1986`.
 */
export type ManualNotFoundArm = "notebook_no_support";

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
  if (g.libraryNotForAsk) return null; // parked: another model's manual (decision 2B)
  if (g.declineForMachine) return null;
  if (g.acquisitionText) return null;
  if (g.unboundManualRequest) return null;
  if (g.candidateAcquisitionText) return null;
  if (g.missingModelManual) return null;
  if (g.noEvidenceForMachine) return null; // parked: a confirmed machine with no pages (decision 2B)
  // Codex #6286 r2 F5: the photo arm is not converted in this PR (a separate Stage 1 photo slice).
  // The model may not have an observation of the image, so a photo miss keeps its refusal.
  if (g.visualEntry) return null;
  if (g.notebookRetrieval) return "notebook_no_support";
  return null;
}

// Codex #6286 r2: lists of value phrasings, units and languages kept leaking (each review found a
// member the list missed). The fallback floor is instead structural: on a manual-miss turn a
// QUANTITY (a number with a unit) may appear in the answer only if the technician wrote that
// number. Zero is exempt (a dead check reads 0 V), and so are compounds such as "3-wire" or
// "480 V-class". Spelled-out numbers ("twenty-four volts") are not caught; see the PR hazard ledger.
const QUANTITY_UNIT =
  "(?:k?v(?:dc|ac|olts?)?|m?a(?:mps?|mperes?)?|amperios?|voltios?|k?hz|rpm|r/min|bar|psi|k?pa|mpa|" +
  "n[\\s·.\\-]?m|lbf?[\\s·.\\-]?(?:in|ft)|(?:in|ft)[\\s·.\\-]?lbf?s?|°\\s?[cf]?|celsius|fahrenheit|grados|" +
  "mm|cm|m|in(?:ch(?:es)?)?|pulgadas?|kw|hp|kva|ohms?|ω|µf|uf|%|" +
  "s|sec(?:onds?)?|segundos?|min(?:utes?|utos?)?|h|hrs?|hours?|horas?|ms)";
const QUANTITY_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_.,])(\\d+(?:[.,]\\d+)?)(?:\\s*(?:-|–|to|a|y|and|or|o)\\s*\\d+(?:[.,]\\d+)?)?\\s*${QUANTITY_UNIT}(?![\\p{L}\\p{N}_])`,
  "giu",
);

function quantityNumbers(text: string): { num: string; excerpt: string; index: number }[] {
  const out: { num: string; excerpt: string; index: number }[] = [];
  for (const m of text.matchAll(QUANTITY_RE)) {
    const num = m[1].replace(",", ".");
    if (Number(num) === 0) continue;
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 2);
    if (/^-\p{L}/u.test(after)) continue;
    out.push({ num, excerpt: m[0], index: m.index ?? 0 });
  }
  return out;
}

// Mike 2026-12-01: a number the technician gives is a REPORTED OBSERVATION, never a verified
// specification. Repeating it as context is useful and allowed ("60 PSI can still move the clamp",
// "because this is a 480 V circuit"); turning it into this machine's specification ("the drive is
// rated 480 V", "it needs 24 V") is withheld like any unsupported value. Measured on the saved
// baseline: an attribution-only allowlist withheld 11 of 49 MIRA drafts, every one of them the
// technician's own number repeated as context, so the check targets the specification shape.
// A number the technician did not write is withheld whatever the sentence says.
const SPEC_ASSERTION =
  /\b(?:rated|rating|ratings|nominal|spec(?:ification)?s?|maximum|minimum|max|min|limit|limits|designed\s+for|should\s+be|must\s+be|needs?|requires?|required|calls?\s+for|nominal|clasificad[oa]|especificaci[oó]n|m[aá]xim[oa]|m[ií]nim[oa]|l[ií]mite|necesita|requiere|debe\s+ser)\b/iu;

// The clause holding the number: a spec word elsewhere in the sentence ("; confirm the supply rating",
// ", any live testing needs a qualified person") is not a claim about this number.
// The search for the end starts after the quantity, so a decimal point inside it ("0.5 inch") is not a stop.
function clauseAround(text: string, index: number, length: number): string {
  const stops = [".", ";", ",", "!", "?", "\n"];
  const start = Math.max(...stops.map((c) => text.lastIndexOf(c, index - 1))) + 1;
  const ends = stops.map((c) => text.indexOf(c, index + length)).filter((i) => i >= 0);
  return text.slice(start, ends.length ? Math.min(...ends) : text.length);
}

/**
 * The first quantity in `draft` that is unsupported, or null: a number the technician did not
 * write, or the technician's own number restated as this machine's specification.
 */
export function unsuppliedQuantity(draft: string, question: string): string | null {
  const supplied = new Set([
    ...quantityNumbers(question).map((q) => q.num),
    ...[...question.matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => m[0].replace(",", ".")),
  ]);
  for (const q of quantityNumbers(draft)) {
    if (!supplied.has(q.num)) return q.excerpt;
    // Each occurrence at its own offset (Codex #6286 r3 F6): a repeat of the same text is checked
    // where it stands, not where the first copy stands.
    if (SPEC_ASSERTION.test(clauseAround(draft, q.index, q.excerpt.length))) return q.excerpt;
  }
  return null;
}

/**
 * Appended to GENERAL_SYSTEM_PROMPT on a fallback turn. Corrects the general prompt's "no manual
 * loaded / searched nothing" premise without letting the model claim anything came from a manual.
 */
export const MANUAL_NOT_FOUND_DIRECTIVE = `MANUAL SEARCHED, NOTHING MATCHED — this overrides ONLY the "no manual" and "searched no documentation" premises above; every SAFETY and HONESTY instruction still applies in full. The technician's manuals were searched for this question and no passage matched. A line above your answer already tells them that, so do not repeat it and do not say what any manual does or does not contain. Help from general knowledge:
- Give the general guidance an experienced maintenance technician would give for this kind of equipment and question.
- Never state a model-specific value as fact (rating, setpoint, parameter number or value, torque, fuse or breaker size, carrier frequency, clearance, voltage, discharge or wait time, or what a fault or alarm code means on this model). Say where to confirm it instead: the manual section, the nameplate, or the drive or controller display.
- Numbers the technician gives are their readings or reports. Refer to them as what they reported ("the 480 V you measured"), never as this machine's confirmed rating or specification.
- Never cite pages and never write bracketed markers.`;

const CONFIRM = "Confirm any value or model-specific step in the manual or on the nameplate before you act.";

/**
 * The fixed, server-written line placed above a fallback answer. States what was searched and not
 * found (a miss, never proof the document lacks it) and that what follows is general guidance.
 */
export function manualNotFoundPreface(_arm: ManualNotFoundArm): string {
  return `ⓘ I couldn't find this in the manuals selected for this notebook. What follows is general guidance, not from your manual. ${CONFIRM}`;
}

/**
 * Decision 1 (Mike, 2026-12-01): a question that asks for a documented value (rating, setting,
 * torque, limit…) on a turn that would otherwise take the fallback is answered with no model call:
 * the same miss line, then the existing safe-next-steps text. The value is withheld; the technician
 * still gets where to find it and what to check safely. True only when the documented-value ask is
 * the sole reason the fallback did not run.
 */
export function directValueMiss(g: GateGArmInputs): boolean {
  return g.documentedValueAsk && manualNotFoundArm({ ...g, documentedValueAsk: false }) === "notebook_no_support";
}
