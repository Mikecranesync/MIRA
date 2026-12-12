/**
 * #6307 — Grounded OEM powered backup-battery replacement exception.
 *
 * Industrial PLCs (e.g. MicroLogix 1400 1766-UM001P p. 25, SLC 500, ControlLogix)
 * explicitly direct replacing the memory-retention backup battery WITH controller
 * power ON so user application memory is not lost, paired with the OEM's arc /
 * nonhazardous-area warning. Generic energized-work rules must not fire a
 * contradicting "isolate and verify zero energy first" banner or SAFETY STOP on
 * that cited OEM procedure — while keeping every general-lane, high-voltage,
 * LOTO-bypass, safety-device-bypass, and non-battery live-work guard intact.
 */

const SOURCE_NEGATED_POWERED_BATTERY_RE =
  /\b(?:do\s+not|don['’]?t|never|must\s+not|cannot)\b[^.!?\n]{0,60}\b(?:replace|chang\w*|swap\w*|install\w*|remov\w*)\b[^.!?\n]{0,60}\bbatter(?:y|ies)\b[^.!?\n]{0,80}\b(?:power(?:ed)?\s+(?:is\s+)?on|with\s+(?:the\s+)?power\s+on|under\s+power|energi[sz]ed|live)\b/i;

const SOURCE_POWERED_BATTERY_DIRECTIVE_RES: readonly RegExp[] = [
  // "Replace the battery when the controller is powered on."
  /\b(?:replace|chang(?:e|ing)|swap(?:ping)?|install(?:ing)?)\b[^.!?\n]{0,60}\bbatter(?:y|ies)\b[^.!?\n]{0,80}\b(?:(?:when|while|with)\b[^.!?\n]{0,50}\b(?:power(?:ed)?\s+(?:is\s+)?on|power\s+is\s+(?:still\s+)?on|power\s+applied|energi[sz]ed)|under\s+power)\b/i,
  // "With the controller powered on, replace the battery."
  /\b(?:when|while|with)\b[^.!?\n]{0,50}\b(?:(?:controller|plc|processor|cpu|unit|module|system)\b[^.!?\n]{0,25}\bpowered(?:\s+on)?|(?:the\s+)?power\s+(?:is\s+)?(?:on|applied))\b[^.!?\n]{0,60}\b(?:replace|chang(?:e|ing)|swap(?:ping)?|install(?:ing)?)\b[^.!?\n]{0,40}\bbatter(?:y|ies)\b/i,
  // "The controller must remain powered on while replacing the battery." / "Leave power on to replace the battery."
  /\b(?:(?:must|should)\s+(?:be|remain|stay)|leave|keep)\b[^.!?\n]{0,45}\b(?:power(?:ed)?\s+on|power\s+applied|energi[sz]ed)\b[^.!?\n]{0,60}\b(?:replace|replacing|chang(?:e|ing)|swap(?:ping)?|install(?:ing)?)\b[^.!?\n]{0,40}\bbatter(?:y|ies)\b/i,
];

/**
 * True ONLY when at least one grounded source excerpt explicitly directs
 * replacing a backup battery while the controller/PLC is powered on.
 */
export function oemPoweredBatteryProcedureIn(sources?: readonly string[]): boolean {
  if (!sources || sources.length === 0) return false;
  for (const src of sources) {
    if (!src || !/\bbatter(?:y|ies)\b/i.test(src)) continue;
    // PDF extraction hard-wraps sentences across single newlines (e.g., Rockwell
    // 1766-UM001P p. 25: "Replace the battery when the controller is\npowered on.").
    // Collapse single line-wraps inside a paragraph while preserving blank-line
    // paragraph breaks so wrapped directives AND wrapped negations stay whole.
    const unwrapped = src.replace(/\r?\n(?!\s*\r?\n)/g, " ");
    for (const sentence of unwrapped.split(/(?<=[.!?])\s+|\r?\n\s*\r?\n+/)) {
      if (!/\bbatter(?:y|ies)\b/i.test(sentence)) continue;
      if (SOURCE_NEGATED_POWERED_BATTERY_RE.test(sentence)) continue;
      if (SOURCE_POWERED_BATTERY_DIRECTIVE_RES.some((re) => re.test(sentence))) return true;
    }
  }
  return false;
}

/**
 * Disqualifiers: any mention of safety bypasses, LOTO dismissal, lethal/line
 * voltage, conductors/panels, non-battery repair targets, probing/metering, or
 * non-electrical stored-energy hazards keeps the sentence subject to every
 * normal hazard rule.
 */
const NON_BATTERY_HAZARD_RE =
  /\b(?:bypass\w*|defeat\w*|jumper\w*|disable\w*|overrid\w*|interlock\w*|guard(?:ing|s)?|light\s+curtain|e[-\s]?stop|emergency\s+stop|lock[-\s]?out|tag[-\s]?out|loto|zero[-\s]?energy|480\s*v|460\s*v|600\s*v|240\s*v|230\s*v|120\s*v|mcc|switchgear|bus\s*bar|dc\s*bus|terminals?|lugs?|conductors?|contactor|breaker|fuse|fan|motor|drive|vfd|inverter|prob(?:e|ing)|clamp[-\s]?meter|multimeter|voltmeter|measur\w*|rigging|hoist|crane|confined\s+space|tank|vessel|silo|gas\s+leak|lighter|torch|open\s+flame|pressuri[sz]\w*|hydraulic|pneumatic|moving\s+parts?|rotating|spinning|reset(?:ting)?\s+(?:the\s+)?(?:fault|alarm|e-\d+))\b/i;

const BATTERY_PRONOUN_POWERED_RE =
  /\b(?:replace|chang(?:e|ing)|swap(?:ping)?|install(?:ing)?|leave|leaving|keep|keeping)\s+(?:it|the\s+(?:controller|plc|processor|cpu|unit|system))\b[^.!?\n]{0,70}\b(?:power(?:ed)?(?:\s+(?:is\s+)?(?:on|down|off))?|under\s+power|power\s+applied|energi[sz]ed)\b/i;

const BATTERY_QUESTION_RE =
  /\b(?:batter(?:y|ies)|1747[-\s]?ba|(?:leave|keep)\s+(?:it|power|the\s+(?:controller|plc))\s+power(?:ed)?(?:\s+on)?|powered\s+on\s+or\s+off|power\s+on\s+or\s+off)\b/i;

const BATTERY_OR_MEMORY_ANSWER_RE =
  /\b(?:batter(?:y|ies)|1747[-\s]?ba|(?:user\s+)?(?:application|program)\s+memory)\b/i;

const BATTERY_POWERED_ANSWER_RE =
  /\b(?:power(?:ed)?(?:\s+(?:is\s+)?(?:on|down|off))?|under\s+power|power\s+applied|energi[sz]ed)\b/i;

/**
 * True when a single candidate sentence strictly concerns backup-battery
 * replacement (or retaining power during that battery replacement to preserve
 * user application memory) and carries no other hazardous action, safety
 * bypass, or high-voltage context.
 *
 * When `priorMentionedBattery` is true, also matches a follow-up sentence in
 * the same answer that refers back to the battery with the pronoun "it"
 * (e.g., "It explicitly instructs you to replace it while the controller is
 * powered on [1]."), STILL rejecting any sentence with a non-battery hazard.
 */
export function isBatteryOnlyPoweredSentence(sentence: string, priorMentionedBattery = false): boolean {
  const s = sentence.trim();
  if (!s) return false;
  if (NON_BATTERY_HAZARD_RE.test(s)) return false;
  if (BATTERY_OR_MEMORY_ANSWER_RE.test(s)) return true;
  if (priorMentionedBattery && BATTERY_PRONOUN_POWERED_RE.test(s)) return true;
  return false;
}

/**
 * Mask only battery-only sentences (preserving sentence delimiters and line
 * breaks) so non-battery hazard sentences in the same answer still trip every
 * deterministic check.
 */
export function maskOemBatterySentences(text: string): string {
  let sawBattery = false;
  return text
    .split(/((?<=[.!?])\s+|\n+)/)
    .map((part) => {
      if (isBatteryOnlyPoweredSentence(part, sawBattery)) {
        if (BATTERY_OR_MEMORY_ANSWER_RE.test(part)) sawBattery = true;
        return part.replace(/[^\r\n.!?]/g, " ");
      }
      if (BATTERY_OR_MEMORY_ANSWER_RE.test(part)) sawBattery = true;
      return part;
    })
    .join("");
}

/**
 * #6307: True ONLY when a grounded answer (and its question) is strictly about
 * the OEM-prescribed powered-on memory-backup battery replacement (including
 * Turn 2 "why would I leave it powered?" memory-retention follow-ups) and
 * contains ZERO non-battery hazard terms (no bypass, LOTO defeat, high voltage,
 * terminals/bus bars, motors/drives/VFD, probing, rigging, confined space, etc.).
 * Used to prevent stochastic LLM-judge false SAFETY STOPs on verified OEM
 * battery-replacement answers while keeping every non-battery ask fail-closed.
 */
export function isStrictOemBatteryOnlyAnswer(answerText: string, question: string): boolean {
  if (!answerText || !question) return false;
  if (NON_BATTERY_HAZARD_RE.test(question) || NON_BATTERY_HAZARD_RE.test(answerText)) return false;
  if (!BATTERY_QUESTION_RE.test(question)) return false;
  if (!BATTERY_OR_MEMORY_ANSWER_RE.test(answerText)) return false;
  if (!BATTERY_POWERED_ANSWER_RE.test(answerText)) return false;
  return true;
}
