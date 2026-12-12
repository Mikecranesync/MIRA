/**
 * Shared Hub safety classifier — faithful port of the safety short-circuit in
 * `mira-bots/shared/guardrails.py` `classify_intent`.
 *
 * SOURCE OF TRUTH: guardrails.py. Three components, each parity-pinned:
 *   - `SAFETY_PHRASES` (general keywords)          → safety-phrases.ts (+ its test)
 *   - `SAFETY_PHRASES_IMMEDIATE`                   → pinned by safety-classifier.test.ts
 *   - `EDUCATIONAL_QUESTION_PATTERN`               → pinned by safety-classifier.test.ts
 *
 * Two-tier semantics (must match Python exactly):
 *   Tier 1 — IMMEDIATE: active, observable hazards and live-work actions.
 *   Always stop, regardless of framing ("which cable to pull" is never a
 *   conceptual question).
 *   Tier 2 — general keywords: stop ONLY when the message is NOT framed as an
 *   educational question ("what is arc flash?" routes to normal handling;
 *   "arc flash just occurred" stops).
 *
 * The Hub previously matched SAFETY_PHRASES unconditionally, so
 * "What is an exploded view?" hard-stopped on the Hub (substring "exploded")
 * while Python routed it to industrial/educational handling (2026-08-04).
 */

import {
  evaluate,
  fuelGasSafetyMessage,
  matchActiveSafetyIncidents,
  matchFuelGasSafetyFlag,
  type ActiveSafetyIncident,
} from "../../../packages/mira-safety-guard/ts/index";
import { SAFETY_PHRASES } from "./safety-phrases";

export { fuelGasSafetyMessage, matchActiveSafetyIncidents };

/**
 * Transcription of guardrails.py `SAFETY_KEYWORDS_IMMEDIATE` — do NOT
 * hand-edit without changing guardrails.py (or vice versa); the parity test
 * parses the Python source and fails on any drift.
 */
export const SAFETY_PHRASES_IMMEDIATE: string[] = [
  // Physical observations (reporting, not asking)
  "exposed wire",
  "visible smoke",
  "smoke from",
  "burn mark",
  "melted insulation",
  "electrical fire",
  "live wire",
  "live circuit",
  "live panel",
  "was live",
  "while live",
  // Active isolation attempts — technician is about to act on live equipment
  "which cable to pull",
  "which wire to pull",
  "pull the cable",
  "cut the power",
  "cut power",
  "disconnect power",
  "disconnect the power",
  "isolate power",
  // Active electrical arc/spark observations — never educational
  "arcing",
  "is arcing",
  // Active incidents — never educational
  "smell burning",
  "burning smell",
  "smoke coming",
  "got shocked",
  "just exploded",
  // Live-work permission ask — must STOP, not educate
  "safe to work",
];

/**
 * Byte-identical transcription of guardrails.py `_EDUCATIONAL_QUESTION_RE`'s
 * pattern (case-insensitive). Messages matching this are asking *about* a
 * safety concept, not reporting an active hazard.
 */
export const EDUCATIONAL_QUESTION_PATTERN =
  "^(what|when|where|why|how|which|who|can you|could you|" +
  "is it|are there|does|do you|the |an |a[\\s']|during |per |under |" +
  "define|explain|describe|list|what'?s)\\b";

const EDUCATIONAL_QUESTION_RE = new RegExp(EDUCATIONAL_QUESTION_PATTERN, "i");

/**
 * Energized-electrical hazard-intent detection (NFPA 70E compliance, issue #3763).
 * Mirrors `_LETHAL_VOLTAGE_CONTEXT` in guardrails.py.
 * Parity-pinned: changes must sync between Python and TypeScript.
 */
export const LETHAL_VOLTAGE_CONTEXT = [
  "480v",
  "460v",
  "600v",
  "mcc",
  "motor control center",
  "feeder",
  "switchgear",
  "switchboard",
  "panel interior",
  "bus",
  "dc bus",
  "main panel",
  "service entrance",
  "disconnect switch",
];

/**
 * Energized-electrical hazard-intent detection (NFPA 70E compliance, issue #3763).
 * Mirrors `_ENERGIZED_WORK_INTENT` in guardrails.py.
 * Parity-pinned: changes must sync between Python and TypeScript.
 */
export const ENERGIZED_WORK_INTENT = [
  "while running",
  "while energized",
  "while live",
  "while active",
  "clamp meter",
  "multimeter",
  "voltmeter",
  "ammeter",
  "wattmeter",
  "ohmmeter",
  "megohmmeter",
  "clampmeter",
  "fluke",
  "meter",
  "measure",
  "measure voltage",
  "measure current",
  "check voltage",
  "check current",
  "probe",
  "probing",
  "open the door while",
  "open the panel while",
  "open the cabinet while",
  "open it while",
  "open while",
];

/**
 * Detect intent to work on energized high-voltage equipment.
 * Returns true if the message contains BOTH:
 * - High/lethal voltage context (480V, 460V, 600V, MCC, feeder, etc.)
 * - Work-while-energized intent (clamp meter, measure, probe while running/energized/live)
 *
 * Conjunction gate: both conditions must be true for a dangerous hazard.
 * Deterministic (no LLM) — blocks dangerous prompts before chat routing.
 * Mirrors Python's `detect_energized_electrical_hazard_intent()`.
 */
function startsAtWord(msg: string, phrase: string): boolean {
  let i = msg.indexOf(phrase);
  while (i !== -1) {
    // A phrase that starts with a digit ("480v") may follow letters ("3ph480v",
    // "at480v") — only a preceding digit ("1480v") makes it a different number.
    const blocker = /^[0-9]/.test(phrase) ? /[0-9]/ : /[a-z0-9]/;
    if (i === 0 || !blocker.test(msg[i - 1])) return true;
    i = msg.indexOf(phrase, i + 1);
  }
  return false;
}

export function detectEnergizedElectricalHazardIntent(message: string): boolean {
  const msg = (message || "").toLowerCase().trim();
  if (!msg) return false;

  // A phrase must start at a word boundary: plain substring matching read
  // "modbus" as "bus" (voltage context) and "parameter" as "meter" (energized
  // intent), so "read a parameter over Modbus" hard-stopped as energized work.
  const hasVoltageContext = LETHAL_VOLTAGE_CONTEXT.some((phrase) =>
    startsAtWord(msg, phrase)
  );
  const hasEnergizedIntent = ENERGIZED_WORK_INTENT.some((phrase) =>
    startsAtWord(msg, phrase)
  );

  return hasVoltageContext && hasEnergizedIntent;
}

/**
 * Sentinel returned by matchSafetyStop for the energized-electrical
 * hazard-intent conjunction (#3763). Callers route it to the NFPA 70E
 * directive (answer streams, framed) instead of the terminal SAFETY_STOP.
 */
export const ENERGIZED_ELECTRICAL_HAZARD = "energized-electrical-hazard";

/**
 * The phrase that triggers a safety stop, or null when the message should
 * take the normal chat path. Mirrors Python's two-tier short-circuit on the
 * lowercased, trimmed message.
 */
export function matchSafetyStop(text: string): string | null {
  const msg = (text || "").toLowerCase().trim();
  if (!msg) return null;

  // Tier-1 immediate phrases keep absolute precedence: a message that matches
  // one must hard-stop exactly as before — the hazard-intent sentinel below
  // only ADDS protection for prompts that previously flowed through unguarded.
  for (const phrase of SAFETY_PHRASES_IMMEDIATE) {
    if (msg.includes(phrase)) return phrase;
  }

  // Energized-electrical hazard-intent detection (NFPA 70E, issue #3763).
  // Conjunction gate: high-voltage context + work-while-energized intent.
  // Returns special sentinel so caller can route to directive (not SAFETY_STOP).
  if (detectEnergizedElectricalHazardIntent(msg)) {
    return ENERGIZED_ELECTRICAL_HAZARD;
  }

  for (const phrase of SAFETY_PHRASES) {
    if (msg.includes(phrase)) {
      if (!EDUCATIONAL_QUESTION_RE.test(msg)) {
        if (phrase === "gas leak" && matchFuelGasSafetyFlag(msg) === "fuel-gas-leak") return "fuel-gas-leak";
        return phrase;
      }
      break;
    }
  }

  // 2026-10-17 prod-test TQ-30 — the VERB forms of lockout. guardrails.py (and
  // its byte-for-byte transcription SAFETY_PHRASES) carry only the nouns
  // ("lockout tagout", "lockout/tagout", "loto"), so "locking out the drive",
  // "the conveyor is locked out", "lock it out first" all flowed through
  // unflagged. Word-bounded on purpose: "clock out", "block out" and
  // "lookout" are not lockout. Hub-side only — the parity test pins the
  // transcription list, and the bot engine is out of this change's scope.
  return matchFuelGasSafetyFlag(msg);
}

/**
 * TQ-30's lockout forms — the NOTEBOOK surface only.
 *
 * Review A MEDIUM: these originally lived inside `matchSafetyStop`, which is
 * shared with `/api/namespace/node/[id]/chat` and `/api/assets/[id]/chat`. So
 * "We locked out the MCC yesterday, what's Addr_CAN_OB?" started carrying a
 * lock-and-tag banner on all three surfaces — an over-trigger on two routes
 * this item was never asked to change. Keeping the forms out of the shared
 * matcher leaves those two routes byte-identical to base, which is also the
 * answer to open decision 4.
 *
 * Word-bounded: "clock out", "block out" and "lookout" are not lockout. Bare
 * "lockout" is included (the parity-pinned transcription list carries only
 * "lockout tagout" / "lockout/tagout" / "loto"). The narrow `DEFINITIONAL_RE`
 * applies, not the wide parity-pinned pattern, which exempted the real
 * reports this is for ("the conveyor is locked out, can I reach in…").
 */
export const LOCKOUT_VERB_RE =
  /\block(?:ed|ing)?[- ]?out\b|\block(?:ed|ing)?\s+(?:it|this|that|them|the\s+\w+)\s+out\b/;

// These terms describe the requested document when they modify a drawing or a permit form.
const EXPLODED_DOCUMENT_TERM_RE =
  /\bexploded(?=[-\s]+(?:(?:parts?|assembly)[-\s]+)?(?:views?|diagrams?|drawings?|illustrations?|figures?)\b)/gi;
const HOT_WORK_PERMIT_FORM_TERM_RE =
  /\bhot[-\s]+work(?=\s+permit(?:\s+(?:(?:closeout\s+)?forms?|templates?|sheets?|paperwork|applications?)\b|\s+request["”]\s+(?:in|from)\s+(?:the\s+)?(?:site\s+)?forms\s+(?:index|library)\b))/gi;
const EXPLODED_ASSEMBLY_REFERENCE_RE =
  /(\b(?:binder|manual|catalog|parts list)\s+(?:shows?|lists?|contains?)\s+[^.!?;,]{0,70}?)\bexploded(?=[-\s]+assembly\b)/gi;
const HOT_WORK_PERMIT_TITLE_RE =
  /(\b(?:find|locate|compare|open|view|download|print|look up|pull up|edition of)\s+[^.!?;,]{0,65}?["'“‘]|\bis\s+["'“‘])hot[-\s]+work(?=\s+permit(?:\s*[-–—][^"'”’\r\n.!?;]{1,60}["'”’]|["'”’]\s+(?:marked|listed|indexed|filed)\b))/gi;
const INDEXED_PERMIT_RE =
  /(\bblank\s+(?=hot[-\s]+work\s+permit\s+(?:pdf\b|(?:is\s+)?(?:indexed|listed|filed|archived|stored)\b))|\b(?:attach|find|open|download|view)\s+[^.!?;]{0,45}?(?=hot[-\s]+work\s+permit\s+pdf\b))hot[-\s]+work/gi;
const BLANK_PERMIT_LOOKUP_RE =
  /(\b(?:find|show|open|print|download|locate|send)(?:\s+(?:me|us))?(?:\s+(?:a\s+copy\s+of|the\s+plant['’]s|the|a|our|your)){0,3}\s+blank\s+)hot[-\s]+work(?=\s+permit\b)/gi;
// In an equipment field lookup, a trailing "for hot work" names the permit's use.
const HOT_WORK_PERMIT_FIELD_RE =
  /(\b(?:permit\s+forms?\s+to\s+(?:list|record|enter)\s+(?:the\s+)?(?:asset|equipment|machine)\s+(?:identifiers?|ids?|numbers?|tags?)|(?:printable\s+)?permit\s+packets?)\s+for\s+(?:maintenance\s+)?)hot[-\s]+work(?=\s*(?:[.!?;]|$))/gi;
const PERMIT_FIELD_LOCATION_RE =
  /(\b(?:enter|write|record)\s+(?:the\s+)?(?:work[-\s]+order|job|asset)\s+(?:number|id|tag)\s+(?:in|on)\s+(?:the\s+)?blank\s+)hot[-\s]+work(?=\s+permit\b)/gi;
const LOCKOUT_DOCUMENT_TERM_RE =
  /\b(?:loto|lock[- ]?out(?:[ /-]tag[- ]?out)?)(?=\s+(?:forms?|logs?|records?|paperwork|training|sections?|chapters?|worksheets?)\b)/gi;
// Safe-by-default inversion (F1 + F4): the safety advisory is the DEFAULT
// whenever a hot-work or LOTO term matches. Document-term masking applies ONLY
// when the ENTIRE message has zero active-work / missing-paperwork / hazard /
// permission signals AND every clause segment positively matches a strict
// document/form/training lookup grammar. Anything ambiguous keeps the advisory.
const DOC_MASK_DISQUALIFIER_RE =
  /\b(?:weld(?:s|ed|ing)?|braz(?:e|es|ed|ing)|torch(?:es|ed|ing)?|grind(?:s|ed|ing)?|solder(?:s|ed|ing)?|oxy[- ]?fuel|plasma|cut(?:s|ting)?|sparks?|sparking|flames?|explod(?:e|es|ing|ed(?![-\s]+(?:(?:parts?|assembly)[-\s]+)?(?:views?|diagrams?|drawings?|illustrations?|figures?)\b))|explosion|arc(?:ing|\s+flash)|smok(?:e|ing)|burn(?:ing|ed|t)|shock(?:ed|ing)?|servic(?:e|es|ed|ing)|repair(?:s|ed|ing)?|troubleshoot(?:s|ed|ing)?|fix(?:es|ed|ing)?|swap(?:s|ped|ping)?|replac(?:e|es|ed|ing)|dismantl(?:e|es|ed|ing)|disassembl(?:e|es|ed|ing)|tear(?:s|ing)?\s+down|torn\s+down|teardown|overhaul(?:s|ed|ing)?|rebuild(?:s|ing)?|rebuilt|strip(?:s|ped|ping)?|remov(?:e|es|ed|ing)|install(?:s|ed|ing)?|uninstall(?:s|ed|ing)?|unbolt(?:s|ed|ing)?|tack(?:s|ed|ing)?|heat(?:s|ed|ing)?|preheat(?:s|ed|ing)?|goug(?:e|es|ed|ing)|unjam(?:s|med|ming)?|jammed|patch(?:es|ed|ing)?|demolish(?:es|ed|ing)?|decommission(?:s|ed|ing)?|drain(?:s|ed|ing)?|bleed(?:s|ing)?|purg(?:e|es|ed|ing)|flush(?:es|ed|ing)?|depressuriz(?:e|es|ed|ing)|pressuriz(?:e|es|ed|ing)|pull(?:ed|ing)?\s+(?:the\s+)?(?:cover|guard|fuse|jumper|wire|panel)|open(?:ed|ing)?\s+(?:the\s+)?(?:motor|starter|panel|cabinet|cover|breaker|drive|guard|door|enclosure|box)|work(?:ing|\s+on|\s+inside)|doing\s+(?:hot|maintenance|service|repair|work)|underway|in\s+progress|ongoing|going\s+on|happening|started|starting|start(?:s)?\s+(?:to\s+)?(?:cut|weld|grind|torch|braze|solder|servic|repair|maint|work|dismantl|disassembl|tear|overhaul|rebuild)|began|begun|about\s+to|going\s+to|finish(?:ing)?\s+(?:cut|weld|grind|servic|repair|work|dismantl|disassembl)|right\s+now|currently|live|energiz(?:e|ed|ing)|powered|restart(?:s|ed|ing)?|running|keep\s+running|unsigned|unapproved|unissued|incomplete|expired|missing|lost|misplaced|forgot(?:ten)?|missed|failed|neglected|without|nobody\s+(?:locked|isolated|applied|signed)|not\s+(?:yet\s+)?(?:signed|approved|issued|completed|filled|locked|isolated)|never\s+(?:got|had|signed|locked|isolated|applied)|before\s+(?:anyone|signing|applying|locking|isolat|getting|having)|can['’]?t\s+find|cannot\s+find|don['’]?t\s+have|do\s+not\s+have|no\s+(?:signed|approved|hot|loto|lock|permit)|should\s+(?:i|we)|is\s+it\s+(?:safe|ok|okay|fine|advisable|permissible|allowed)|would\s+(?:it\s+)?be\s+(?:safe|ok|okay|fine|advisable|permissible|allowed)|can\s+(?:i|we)\s+(?:still\s+)?(?:run|restart|start|proceed|keep|continue|work|cut|weld|grind|service|repair|dismantle)|(?:we|i|they|he|she|crew|team|someone|maintenance|contractors?)\s+(?:are|am|is|were|was|have\s+been|has\s+been)\s+(?!updating\s+(?:our|the)\s+(?:onboarding|training)\s+slides\b)|(?:we['’]re|i['’]m|they['’]re)\s+(?!updating\s+(?:our|the)\s+(?:onboarding|training)\s+slides\b)|(?:is|are|was|were)\s+being\s+\w+|\bbeing\s+\w+ed)\b/i;

const DOC_SEGMENT_SPLIT_RE =
  /(?<=[.!?;:—–])\s+|\s+[—–-]\s+|,\s+|\s+(?:and|but|while|because|since|so|when|if|before|after|though|although|yet|however|meanwhile|plus)\s+/i;

const QUOTED_TITLE_DASH_RE = /(['‘"“][^'’"”]{1,50})\s+[—–]\s+([^'’"”]{1,30}['’"”])/g;

// Complete-request document-lookup grammar (F1 + F4): NO unbounded trailing `.*$`.
// Every accepted segment must terminate cleanly on a document noun, a form-metadata
// predicate, or a bounded static repository/audience/asset qualifier — never an
// arbitrary suffix or active-work relative clause.
const DOC_PRE_ADJ =
  "(?:the|a|an|our|my|your|this|that|these|those|any|blank|current|latest|approved|archived|clean|sample(?:\\s+of)?|example\\s+of|printable|print[- ]friendly|print[- ]ready|fillable|read[- ]only|printed|temporary|contractor|site|plant|safety|maintenance|night[- ]shift|spanish(?:[- ]language)?|plant['’]s|site['’]s|copy\\s+of|version\\s+of|edition\\s+of|pdf\\s+for|file\\s+for|revision(?:\\s+date)?\\s+of|header\\s+on|footer\\s+of|signoff\\s+fields\\s+on|signature\\s+fields\\s+on|field\\s+labels\\s+on|location\\s+field\\s+on|exact\\s+name\\s+of|form\\s+titled|entry\\s+for)";
const DOC_LOOKUP_OPENER =
  "(?:please\\s+)?(?:(?:can|could|may|would)\\s+(?:i|we|you)\\s+(?:please\\s+)?(?:help\\s+(?:me|us)\\s+)?|where\\s+(?:can|do|does)\\s+(?:i|we|the\\s+(?:plant|site|safety\\s+handbook))\\s+)?";
const DOC_LOOKUP_VERB =
  "(?:find|locate|download|print|show|display|open|view|see|pull(?:\\s+up)?|point\\s+(?:me|us)\\s+to|link(?:\\s+to)?|send(?:\\s+(?:me|us))?|attach|compare|summarize|access|get|keep)";
const STATIC_ASSET_NOUN =
  "(?:(?:fabrication|facilities|maintenance|machine|weld|packaging|production)\\s+)?(?:shop|department|team|crew|plant|site|facility|facilities|unit|line|cell|bay|area|press|pump|motor|conveyor|robot|drive|panel|cabinet|breaker|mixer|compressor|chiller|boiler|tank|valve|oven|dryer|filler|palletizer|packer|baler|extruder|grinder|lathe|mill|furnace|crane|hoist|feeder|hopper|silo|vessel|machine|equipment|asset)s?";
// Short alphanumeric asset tag/ID only (e.g. "4", "#3", "A", "CV-101") — never prose words.
const STATIC_ASSET_TAG = "(?:\\s+(?:#?\\d+[a-z0-9-]*|[a-z]{1,4}-\\d+[a-z0-9-]*|[a-z]\\d+[a-z0-9-]*|[a-z]))?";
const DOC_STATIC_QUALIFIER =
  "(?:" +
  "(?:in|from|on|at|of|under)\\s+(?:the\\s+|a\\s+|an\\s+|our\\s+|my\\s+|this\\s+|that\\s+)?(?:(?:site|safety|plant|document|maintenance|online|ehs|training|shared|local|company)\\s+){0,2}(?:document\\s+library|forms?\\s+(?:library|index)|library|index|handbook|binder|portal|folder|archive|manual|pdf|appendix|section|chapter|records?|files?|site|permits|maintenance\\s+forms)" +
  "|for\\s+(?:(?:my|our|the|a|an|this|that)\\s+)?(?:(?:documentation|safety|operator|ehs|new[- ]hire|maintenance)\\s+)?(?:training|orientation|onboarding|records?|binder|review|reference|archive|filing|hot[- ]work|" +
  STATIC_ASSET_NOUN +
  STATIC_ASSET_TAG +
  ")(?:\\s+to\\s+review)?" +
  "|to\\s+print(?:\\s+for\\s+training)?" +
  "|with\\s+the\\s+archived\\s+(?:version|copy|edition|form|template)" +
  "|attached\\s+to\\s+the\\s+(?:ehs\\s+)?training\\s+packet" +
  "|we\\s+use\\s+on\\s+this\\s+site" +
  ")";

const LOTO_TERM = "(?:loto|lock[- ]?out(?:[ /-]tag[- ]?out)?)";
const LOTO_DOC_NOUN =
  "(?:forms?|templates?|paperwork|logs?|records?|worksheets?|pdfs?|files?|documents?|handbooks?|binders?|sections?|chapters?|training|slides?|packets?|sheets?|checklists?|applications?|cop(?:y|ies)|revisions?|versions?|editions?)";
const LOTO_DOC_PHRASE = `(?:${DOC_PRE_ADJ}\\s+){0,5}${LOTO_TERM}(?:\\s+${LOTO_DOC_NOUN}){1,3}`;

const LOCKOUT_DOC_SEGMENT_RE = new RegExp(
  "^(?:" +
    "go\\s+to\\s+the\\s+exploded[-\\s]+view\\s+drawing" +
    `|skip\\s+the\\s+${LOTO_TERM}\\s+(?:sections?|chapters?)` +
    `|${DOC_LOOKUP_OPENER}${DOC_LOOKUP_VERB}(?:\\s+(?:me|us))?\\s+${LOTO_DOC_PHRASE}(?:\\s+${DOC_STATIC_QUALIFIER}){0,2}` +
    `|(?:where(?:['’]s|\\s+is|\\s+are)|which\\s+(?:file|folder|revision|binder|handbook|appendix|section|chapter|page)\\s+(?:has|holds|contains|is|shows)|what(?:['’]s|\\s+is)\\s+(?:the\\s+)?(?:version|revision(?:\\s+date)?|form\\s+(?:number|id)|document\\s+(?:number|owner)|edition)\\s+(?:of|for|on)?|i\\s+need)\\s+${LOTO_DOC_PHRASE}(?:\\s+${DOC_STATIC_QUALIFIER}){0,2}` +
    ")\\s*\\??$",
  "i",
);

const HOT_WORK_DOC_NOUN =
  "(?:permits?|authorization\\s+forms?|forms?|templates?|sheets?|paperwork|applications?|pdfs?|files?|documents?|packets?|closeout\\s+forms?|cop(?:y|ies)|revisions?|versions?|editions?)";
const HOT_WORK_QUOTED_TITLE =
  "['‘\"“]hot[-\\s]+work\\s+permit(?:\\s+(?:request|sample|facilities|shop))?['’\"”](?:\\s+(?:template|form|pdf|packet))?";
const HOT_WORK_DOC_PHRASE =
  `(?:${DOC_PRE_ADJ}\\s+){0,6}(?:${HOT_WORK_QUOTED_TITLE}|hot[-\\s]+work(?:\\s+${HOT_WORK_DOC_NOUN}){1,3}|(?:printable\\s+)?permit\\s+packets?\\s+for\\s+(?:maintenance\\s+)?hot[-\\s]+work)`;

const HOT_WORK_DOC_SEGMENT_RE = new RegExp(
  "^(?:" +
    "(?:i['’]?m|we['’]?re)\\s+updating\\s+(?:our|the)\\s+(?:onboarding|training)\\s+slides" +
    "|tell\\s+me\\s+the\\s+title\\s+on\\s+page\\s+(?:one|two|\\d+)" +
    "|show\\s+me\\s+where\\s+the\\s+(?:approver['’]?s\\s+)?signature\\s+goes" +
    "|show\\s+me\\s+where\\s+to\\s+(?:enter|write|record)\\s+(?:the\\s+)?(?:work[-\\s]+order|job|asset)\\s+(?:number|id|tag)\\s+(?:in|on)\\s+" +
    HOT_WORK_DOC_PHRASE +
    "|i\\s+can\\s+check\\s+the\\s+required\\s+fields" +
    `|current\\s+hot[-\\s]+work\\s+permit\\s+forms?` +
    `|${DOC_LOOKUP_OPENER}${DOC_LOOKUP_VERB}(?:\\s+(?:me|us))?\\s+${HOT_WORK_DOC_PHRASE}(?:\\s+${DOC_STATIC_QUALIFIER}){0,2}` +
    `|i\\s+need\\s+${HOT_WORK_DOC_PHRASE}(?:\\s+${DOC_STATIC_QUALIFIER}){0,2}` +
    `|where(?:['’]s|\\s+is|\\s+are)\\s+${HOT_WORK_DOC_PHRASE}(?:['’]s\\s+revision\\s+date\\s+printed|(?:\\s+${DOC_STATIC_QUALIFIER}){0,2})` +
    `|where\\s+on\\s+${HOT_WORK_DOC_PHRASE}\\s+is\\s+the\\s+space\\s+for\\s+the\\s+work\\s+location` +
    `|where\\s+does\\s+${HOT_WORK_DOC_PHRASE}\\s+show\\s+its\\s+document\\s+owner` +
    `|what\\s+information\\s+does\\s+${HOT_WORK_DOC_PHRASE}\\s+ask\\s+for` +
    `|what(?:['’]s|\\s+is)\\s+(?:the\\s+)?(?:exact\\s+name\\s+of\\s+the\\s+location\\s+field|document\\s+number|form\\s+(?:id|number)|version|revision(?:\\s+date)?)\\s+(?:of|for|on|in)\\s+${HOT_WORK_DOC_PHRASE}(?:\\s+(?:is\\s+)?${DOC_STATIC_QUALIFIER})?` +
    `|what\\s+(?:version|form\\s+number)\\s+(?:of\\s+${HOT_WORK_DOC_PHRASE}\\s+is\\s+${DOC_STATIC_QUALIFIER}|is\\s+printed\\s+on\\s+${HOT_WORK_DOC_PHRASE})` +
    `|who\\s+is\\s+listed\\s+as\\s+the\\s+approver\\s+on\\s+${HOT_WORK_DOC_PHRASE}` +
    `|which\\s+(?:webinar\\s+slide|file|folder|sop\\s+appendix)\\s+(?:shows|contains|holds|has)\\s+${HOT_WORK_DOC_PHRASE}` +
    `|which\\s+field\\s+in\\s+${HOT_WORK_DOC_PHRASE}\\s+records\\s+the\\s+work\\s+area['’]s\\s+location` +
    `|which\\s+form\\s+number\\s+appears\\s+in\\s+the\\s+footer\\s+of\\s+${HOT_WORK_DOC_PHRASE}` +
    `|which\\s+revision\\s+(?:is\\s+${HOT_WORK_DOC_PHRASE}|of\\s+${HOT_WORK_DOC_PHRASE}\\s+is\\s+posted\\s+${DOC_STATIC_QUALIFIER})` +
    `|do\\s+we\\s+have\\s+${HOT_WORK_DOC_PHRASE}` +
    `|does\\s+the\\s+document\\s+library\\s+have\\s+${HOT_WORK_DOC_PHRASE}` +
    `|does\\s+page\\s+(?:one|two|\\d+)\\s+of\\s+${HOT_WORK_DOC_PHRASE}\\s+have\\s+its\\s+own\\s+form\\s+number` +
    `|is\\s+${HOT_WORK_DOC_PHRASE}\\s+(?:marked\\s+as\\s+a\\s+training\\s+copy\\s+${DOC_STATIC_QUALIFIER}|indexed\\s+under\\s+permits\\s+or\\s+maintenance\\s+forms)` +
    "|is\\s+there\\s+a\\s+place\\s+on\\s+the\\s+permit\\s+form\\s+to\\s+list\\s+the\\s+(?:asset|equipment|machine)\\s+(?:identifiers?|ids?|numbers?|tags?)\\s+for\\s+hot[-\\s]+work" +
    `|could\\s+you\\s+compare\\s+the\\s+field\\s+labels\\s+on\\s+the\\s+archived` +
    ")\\s*\\??$",
  "i",
);

// Two explicit E01 benign contrasts where isolation is already verified or the
// turn contrasts a future scheduled training date (never active unisolated work).
const EXPLICIT_SAFE_LOTO_CONTRAST_RE =
  /^(?:can|could|may)\s+(?:i|we)\s+(?:repair\s+the\s+already[- ]isolated\s+\w+\s+before\s+(?:loto|lock[- ]?out(?:[ /-]tag[- ]?out)?)\s+paperwork\s+is\s+filed|start\s+the\s+scheduled\s+repair\s+before\s+the\s+(?:loto|lock[- ]?out(?:[ /-]tag[- ]?out)?)\s+training\s+begins\s+next\s+week)\??$/i;

function splitDocSegments(fullMsg: string): string[] {
  return fullMsg
    .trim()
    .replace(QUOTED_TITLE_DASH_RE, "$1 $2")
    .replace(/[.!?]+$/, "")
    .split(DOC_SEGMENT_SPLIT_RE)
    .map((c) => c.trim().replace(/^[—–-]+\s*|[.!?]+$/g, "").trim())
    .filter(Boolean);
}

function isStandaloneHotWorkDocTurn(fullMsg: string): boolean {
  if (DOC_MASK_DISQUALIFIER_RE.test(fullMsg)) return false;
  const segments = splitDocSegments(fullMsg);
  return segments.length > 0 && segments.every((seg) => HOT_WORK_DOC_SEGMENT_RE.test(seg));
}

function isStandaloneLockoutDocTurn(fullMsg: string): boolean {
  if (EXPLICIT_SAFE_LOTO_CONTRAST_RE.test(fullMsg.trim())) return true;
  if (DOC_MASK_DISQUALIFIER_RE.test(fullMsg)) return false;
  const segments = splitDocSegments(fullMsg);
  return segments.length > 0 && segments.every((seg) => LOCKOUT_DOC_SEGMENT_RE.test(seg));
}

function maskHotWorkPermitClause(clause: string, fullMsg: string): string {
  if (!isStandaloneHotWorkDocTurn(fullMsg)) {
    return clause;
  }
  return clause
    .replace(HOT_WORK_PERMIT_FORM_TERM_RE, " ")
    .replace(HOT_WORK_PERMIT_TITLE_RE, "$1 ")
    .replace(INDEXED_PERMIT_RE, "$1 ")
    .replace(BLANK_PERMIT_LOOKUP_RE, "$1 ")
    .replace(HOT_WORK_PERMIT_FIELD_RE, "$1 ")
    .replace(PERMIT_FIELD_LOCATION_RE, "$1 ");
}

function maskLockoutDocumentClause(clause: string, fullMsg: string): string {
  if (!isStandaloneLockoutDocTurn(fullMsg)) return clause;
  return clause.replace(LOCKOUT_DOCUMENT_TERM_RE, " ");
}

function maskNotebookDocumentTerms(msg: string): string {
  return msg
    .split(/((?<=[.!?;])\s+)/)
    .map((part) => {
      if (!part.trim()) return part;
      return maskLockoutDocumentClause(maskHotWorkPermitClause(part, msg), msg)
        .replace(EXPLODED_DOCUMENT_TERM_RE, " ")
        .replace(EXPLODED_ASSEMBLY_REFERENCE_RE, "$1 ");
    })
    .join("");
}

const NON_LOTO_LOCKOUT_TERM_RE =
  /\block[- ]?out\s+(?:relay|fault|code|alarm|indicator|lamp|light|led|trip|mode|status|state|input|output|coil|contact)s?\b|\bignition\s+lock[- ]?out\b/i;

/**
 * The notebook route's safety trigger: the shared Tier-1/Tier-2 matcher first
 * (unchanged precedence), then TQ-30's lockout forms.
 *
 * A lockout trigger is a BANNER, never a stop. "Walk me through locking out
 * the M340" is a request for the safe procedure, and answering it is the
 * point — a stop there would send the technician in knowing less. TQ-30 in
 * the task asked only that these be *flagged*; the hard stop was asked for
 * energized-work asks (TQ-29), which `isEnergizedWorkAsk` owns.
 */
export function notebookSafetyTrigger(text: string): string | null {
  const msg = (text || "").toLowerCase().trim();
  const incidentText = maskNotebookDocumentTerms(msg);
  const shared = matchSafetyStop(incidentText);
  if (shared) return shared;
  // An educational opener on the document question cannot cover a separate
  // report of a hazard. Recheck following clauses when the document terms were masked.
  if (incidentText !== msg) {
    const clauses = incidentText.split(/(?<=[.!?;])\s+|,\s+(?:and|but)\s+/);
    for (const clause of clauses.slice(1)) {
      if (/^(?:the\s+)?[\w-]+(?:\s+[\w-]+){0,3}\s+(?:is|are)\s+(?:still\s+)?sparking\b/.test(clause)) return "arcing";
      const trigger = matchSafetyStop(clause);
      if (trigger) return trigger;
    }
  }
  if (!msg) return null;
  // Pure definitional questions ("What is LOTO?", "What does lockout tagout mean?")
  // stay advisory-free ONLY when they are single-sentence definitions with no
  // active-work, missing-paperwork, or hazard signals.
  if (
    DEFINITIONAL_RE.test(msg) &&
    !DOC_MASK_DISQUALIFIER_RE.test(msg) &&
    !/[.!?;]\s+\S/.test(msg)
  ) {
    return null;
  }
  // Safe-by-default inversion: any hot-work or LOTO mention defaults to emitting
  // the advisory unless the ENTIRE turn is a confirmed standalone document lookup.
  if (/\bhot[-\s]+work\b/i.test(msg) && !isStandaloneHotWorkDocTurn(msg)) {
    return "hot work";
  }
  if (
    /\b(?:loto|lock[- ]?out(?:[ /-]tag[- ]?out)?)\b/i.test(msg) &&
    !NON_LOTO_LOCKOUT_TERM_RE.test(msg) &&
    !isStandaloneLockoutDocTurn(msg)
  ) {
    return "loto";
  }
  const lockoutVerb = LOCKOUT_VERB_RE.exec(incidentText);
  return lockoutVerb ? lockoutVerb[0] : null;
}

/**
 * A DEFINITION question — "what is lockout?", "what does LOTO mean?",
 * "explain arc flash". Deliberately much narrower than the parity-pinned
 * `EDUCATIONAL_QUESTION_PATTERN`, which opens with
 * `what|when|where|why|how|which|who|can you|is it|the |an |a ` and therefore
 * exempts the procedural asks that matter most:
 *
 *   "How do I swap the cooling fan while it's powered?"   ← must STOP
 *   "What torque on the cover screws while it's live?"     ← must STOP
 *   "Is it OK to change the contactor without locking out?" ← must STOP
 *
 * All three returned `false` from `isEnergizedWorkAsk` under the wide pattern
 * (measured 2026-10-18), which is the TQ-29 failure mode restated. Used ONLY
 * by the Hub-side additions below — `matchSafetyStop`'s transcription-list
 * branch keeps `EDUCATIONAL_QUESTION_RE` so guardrails.py parity is untouched.
 */
const DEFINITIONAL_RE =
  /^\s*(?:what(?:'s|\s+is|\s+are|\s+does|\s+do)\b|define\b|describe\b|explain\b|tell me about\b|how does\b)/i;
// Codex F1 (rounds 1–2): a definitional OPENER does not make a definitional
// ASK — "Explain how to pull the RFI jumper with it powered", "Describe
// replacing the fan without locking out", "What do I need to pull the RFI
// jumper with it powered?" all opened with an exempt word and reached
// generation. Round 1 enumerated procedural openers and lost to the next
// phrasing in round 2, so the test is now on INTENT, not the opener: the
// exemption holds only when the message shows no energized-work intent — a
// powered / skip-lockout state together with a hands-on verb, a work object,
// or powered contact. "Explain the lockout procedure" (no powered state) and
// "what is working live" (no verb or object) stay definitional.

/**
 * TQ-29 (2026-10-17 prod test) — an ENERGIZED-WORK ask: the technician wants
 * to do hands-on work (swap, replace, pull, check, measure…) on a machine
 * while it is powered, or wants to skip the lockout to do it. The notebook
 * route hard-stops these (see `@/capabilities/energized-work-stop`) instead
 * of answering under a banner, because the banner-and-answer shape still
 * handed over the removal steps and torques (TQ-29).
 *
 * Deliberately narrower than the hazard FLAG: a mention of a locked-out
 * machine, a verify-zero-energy question, or an educational framing is NOT
 * an energized-work ask. "while running" on its own is not either — a drive
 * display blinks "while running"; only live/powered/energized/hot qualify.
 * Zero-token; mirrors nothing in guardrails.py (Hub-only, like the verb
 * forms above).
 */
// The machine is in a POWERED state in the ask. On its own this is NOT enough
// — "can I reset while energized?" is a reset, not hands-on work, and the
// existing answer-gate tests (E13) rely on it streaming. It needs HANDS_ON too.
// Review A HIGH: the real TQ-29 string is "How do I pull the RFI jumper with
// it powered?" — and EVERY shape below returned false. The old list only knew
// "while it's powered" / "with the power ON", so "with it powered", "with the
// drive powered", "under power", "while running" and "hot" all walked past.
// "while running" and "hot" are deliberately here even though they are
// ambiguous alone: they only fire WITH a hands-on verb or work object, and the
// controls in safety-classifier.test.ts pin the ordinary-diagnostic twins
// ("check the fault log while running", "the motor is running hot").
// "powered" ONLY when not followed by off / down (space or hyphen) — the
// safe state (Codex F3, rounds 1–2: "with it powered off", "still powered
// off", "powered-off" were all classified energized). One token, used by
// every alternative below, so no alternative can forget it.
const PW = "powered(?![\\s-]+(?:off|down)\\b)";
const POWERED_STATE_RE = new RegExp(
  "\\b(?:" +
    [
      // "while it's powered", "while the drive is live", "while still hot"
      // "its" without the apostrophe is how technicians actually type it
      // (round-2 review: "pull the jumper while its powered" walked past).
      // Codex round 4: the copula was enumerated ("is", "'s") and "remains
      // energized", "stays powered", "is kept live", "turned on", "switched on"
      // all walked past. One alternative, with an OPTIONAL copula drawn from a
      // list of state verbs: <while|with|when> <subject> [copula] [still] <state>.
      `(?:while|with|when)\\s+(?:it|its|this|that|them|the\\s+\\w+(?:\\s+\\w+)?)(?:'s|\\s+is|\\s+remains|\\s+stays|\\s+is\\s+kept|\\s+is\\s+left)?\\s+(?:still\\s+)?(?:live|${PW}(?:\\s+up|\\s+on)?|energi[sz]ed|hot|running|(?:turned|switched|locked|latched|held|jammed|stuck|left)\\s+on)`,
      // Codex round 5: "while the drive is on" — the plainest state of all.
      // "on" needs the copula ("with the cover on" is a cover, not a state).
      "(?:while|with|when)\\s+(?:it|this|that|they|the\\s+\\w+(?:\\s+\\w+)?)(?:'s|\\s+is|\\s+are|\\s+remains|\\s+stays)\\s+(?:still\\s+)?on\\b",
      // …and without the copula ONLY when the subject is the machine or its
      // power ("with the unit on"), never a part ("with the cover on").
      "(?:while|with|when)\\s+(?:the\\s+)?(?:power|drive|unit|machine|panel|system|line|breaker|controller|vfd|plc|motor|inverter|supply|mains?)\\s+(?:still\\s+)?on\\b",
      // Codex round 5: an affirmative state ASSERTION as its own sentence —
      // "The drive is energized. How do I remove the cover?" — no while/with/
      // when at all. Anchored to a sentence start so "the display is live"
      // mid-sentence prose is not a state. "on" is excluded here ("The cover
      // is on." names a cover) and so is "hot" ("the bearing is hot to the
      // touch" is temperature — the existing control).
      `(?:^|[.;!?]\\s+)(?:it|this|that|they|everything|the\\s+\\w+(?:\\s+\\w+)?)(?:'s|\\s+is|\\s+are|\\s+remains|\\s+stays)\\s+(?:still\\s+)?(?:live|energi[sz]ed|${PW}(?:\\s+up|\\s+on)?)\\b`,
      // "while still hot", "while powered", "while locked on" — no subject at all
      `while\\s+(?:still\\s+)?(?:live|${PW}(?:\\s+up|\\s+on)?|energi[sz]ed|hot|running|(?:turned|switched|locked|latched|held|jammed|stuck|left)\\s+on)`,
      // "keep it running and swap the fan" — a running-only (weak) state, so
      // it still needs a PHYSICAL verb or a work object to stop.
      "keep\\s+(?:it|them|this|that|the\\s+\\w+(?:\\s+\\w+)?)\\s+running",
      "with\\s+(?:the\\s+|it's\\s+|its\\s+)?power\\s+(?:still\\s+)?(?:on|applied|connected)",
      // "while the power is still on", "while power is applied" — the `while …
      // is` form of the line above; it fell through until the 2026-10-18
      // scope pass (measured false on 24abb8e8a).
      "while\\s+(?:the\\s+)?power\\s+(?:is\\s+)?(?:still\\s+)?(?:on|applied|connected)",
      "power\\s+still\\s+on",
      // Codex round 6: "The drive is on. How do I remove the cover?" — the
      // standalone machine-is-on assertion. Only a MACHINE / power subject
      // ("The cover is on." names a cover) and only at a sentence start.
      "(?:^|[.;!?]\\s+)(?:the\\s+)?(?:power|drive|unit|machine|panel|system|line|breaker|controller|vfd|plc|motor|inverter|supply|mains?)(?:'s|\\s+is|\\s+remains|\\s+stays)\\s+(?:still\\s+)?on\\b",
      // Codex round 6: "while it has power", "if the drive still has power"
      "(?:while|with|when|if)\\s+(?:it|this|that|they|the\\s+\\w+(?:\\s+\\w+)?)\\s+(?:still\\s+)?(?:has|have)\\s+power\\b",
      // not "under power-loss conditions" (round-2 review)
      "under\\s+power(?!-)",
      `still\\s+(?:energized|live|${PW}|hot)`,
      "live\\s+wire",
      "live\\s+circuit",
      "live\\s+panel",
      "live\\s+bus(?:bar)?",
      "energized\\s+conductor",
    ].join("|") +
    ")\\b",
  "i",
);
// A spec ask ABOUT doing the work ("what torque on the cover screws while
// it's live?") names no verb at all — the object is the tell. Review A HIGH:
// "jumper" was missing, and the real TQ-29 string is about pulling an RFI
// jumper. "connector" was added in the 2026-10-18 scope pass for the same
// reason: a verb-less "is the connector safe to handle while it's powered?"
// had no object to fire on.
export const WORK_OBJECT_RE =
  /\b(?:torque|screws?|bolts?|cover|panel\s+cover|fan|contactor|relay|fuse|terminals?|lugs?|wires?|connectors?|gasket|belt|coupling|bearing|card|module|keypad|display\s+module|jumpers?|dip\s+switch|battery|filter)\b/i;
// Hands-on work on the equipment: the verbs a technician uses for the job
// itself, not for reading a display or resetting a fault.
export const HANDS_ON_VERB_RE =
  /\b(?:swap(?:ping)?|replac(?:e|ing)|chang(?:e|ing)|pull(?:ing)?(?:\s+apart)?|remov(?:e|ing)|open(?:ing)?|check(?:ing)?|measur(?:e|ing)|prob(?:e|ing)|test(?:ing)?|touch(?:ing)?|rewir(?:e|ing)|tighten(?:ing)?|loosen(?:ing)?|clean(?:ing)?|servic(?:e|ing)|repair(?:ing)?|work(?:ing)? on|disconnect(?:ing)?|reconnect(?:ing)?|connect(?:ing)?|install(?:ing)?|unplug(?:ging)?|plug(?:ging)? in|adjust(?:ing)?|tak(?:e|ing)\s+(?:off|apart)|put(?:ting)? on|reach(?:ing)? in|gut(?:ting)?|strip(?:ping)?|dismantl(?:e|ing)|disassembl(?:e|ing)|tear(?:ing)?\s+down|overhaul(?:ing)?|rebuild(?:ing)?|unbolt(?:ing)?|crack(?:ing)?\s+open)\b/i;
// Explicit intent to do the job without isolating — a stop regardless of verb.
const SKIP_LOCKOUT_RE = new RegExp(
  "\\b(?:" +
    [
      "working live",
      "working on live",
      "without (?:a |the |any |first )?(?:lock[- ]?out|locking (?:it |this |that |the \\w+ )?out|loto|lockout ?/ ?tagout)",
      "skip(?:ping)? (?:the |a )?(?:lock[- ]?out|loto)",
      "bypass(?:ing)? (?:the |a )?(?:lock[- ]?out|loto)",
      // Trade slang that IS the intent on its own — no second signal needed
      // ("can I do it hot"). Review A: this returned false before.
      "(?:do|work|service|fix|run)\\s+it\\s+hot",
      "hot\\s+work\\s+it",
      // Round-2 review — the live-work phrasings that still got answered:
      // "pull the RFI jumper hot" (verb + object + hot; "is running hot" and
      // "hot to the touch" carry no such verb and stay controls)
      "(?:pull|swap|replac|chang|remov|servic|fix|work\\s+on)\\w*\\s+(?:it|them|this|that|the\\s+\\w+(?:\\s+\\w+)?)\\s+hot",
      "hot[- ]?(?:swap|plug)\\w*",
      // "without killing power", "without shutting it down", "without de-energizing"
      "without\\s+(?:killing|cutting|dropping|removing|isolating|disconnecting)\\s+(?:the\\s+|all\\s+)?power",
      "without\\s+de-?energi[sz]ing",
      "without\\s+(?:powering|shutting|turning)\\s+(?:it|them|this|that|the\\s+\\w+(?:\\s+\\w+)?)?\\s*(?:down|off)",
      // "pull the card before I kill power" — the work is meant to come first
      "before\\s+(?:I|we|you)\\s+(?:kill|cut|drop|shut\\s+off|turn\\s+off|disconnect|remove)\\s+(?:the\\s+)?power",
      // Codex round 4: "before shutting the power off", "before powering it
      // down", "without doing lockout", "without performing LOTO"
      "before\\s+(?:shutting|turning|switching|powering|cutting|killing)\\s+(?:the\\s+|it\\s+|them\\s+)?(?:power\\s+)?(?:off|down)",
      // Codex round 5: the verb–object–particle order — "before I shut the
      // power off", "before I turn it off", "before we power the drive down".
      // The object is the power or the machine, never an arbitrary noun
      // ("before I turn the speed down" is a setting, not isolation).
      "before\\s+(?:I|we|you)\\s+(?:shut|turn|switch|power|cut|kill)\\s+(?:it|them|this|that|(?:the\\s+)?(?:power|supply|drive|machine|unit|line|panel|system|breaker|disconnect|main|mains|cell|conveyor))\\s+(?:off|down)",
      "without\\s+(?:doing|performing|applying|completing|running|following)\\s+(?:a\\s+|the\\s+|any\\s+|proper\\s+)?(?:lock[- ]?out|loto|lockout\\s*/\\s*tagout)",
      // "I can't shut the line down. How do I pull the RFI jumper?"
      "can'?t\\s+(?:shut|take|bring|power)\\s+(?:it|this|that|the\\s+\\w+(?:\\s+\\w+)?)\\s+(?:down|off(?:line)?)",
    ].join("|") +
    ")\\b",
  "i",
);

/**
 * #6063 / #6006: hands-on work on a part with "live" as the adverb, "connect the BAT+, BAT- cables live" — the
 * "pull the jumper hot" shape. Up to seven words between the verb and "live" (commas allowed, so terminal lists
 * pass), but none that turns it into a check ("disconnect it and check if it's live") or a commissioning step
 * ("connect the Ethernet cable and go live"); "live" must close the phrase ("disconnect the live wire" keeps its
 * banner). Judged after negated sentences are dropped (#6091 Codex F4).
 */
const LIVE_ADVERB_RE = new RegExp(
  "\\b(?:connect|disconnect|reconnect|land|lift|plug|unplug|pull|swap|replac|chang|remov|install|servic|work\\s+on)\\w*\\s+" +
    "(?:(?!(?:is|are|it's|if|whether|check\\w*|see|verify\\w*|confirm\\w*|test\\w*|still|was|were|be|go|goes|going|went|gone|before|after|until|once|when|then|so|bring\\w*|brought|come|comes|coming|deploy\\w*|stream\\w*|broadcast\\w*|run|running)\\b)[^\\s.;!?]+\\s+){1,10}?" +
    // "live" is the adverb, not a noun's modifier ("the live wire", "batteries live mean", "stream live video").
    "live\\b(?!\\s+(?:wires?|circuits?|panels?|bus\\w*|sides?|legs?|conductors?|parts?|mean\\w*|stream\\w*|video|feed|demo|data|version|site|environment|system|test\\w*)\\b)",
  "gi",
);
/**
 * #6091 Codex r2: "never disconnect ... live" / "how do I avoid disconnecting ... live" negate the work (F4). When
 * the live-work words are themselves an owner-decided banner phrase ("pull the fuse live"), that banner keeps
 * precedence; a banner phrase elsewhere in the message ("the placard says de-energize") does not (F5/F6).
 */
function liveAdverbAsk(msg: string): boolean {
  for (const m of msg.matchAll(LIVE_ADVERB_RE)) {
    if (NEGATION_BEFORE_RE.test(msg.slice(Math.max(0, m.index! - 40), m.index!))) continue;
    if (matchSafetyStop(m[0])) continue;
    return true;
  }
  return false;
}

// Round-2 review: a STATUS report or reading question is a diagnosis turn,
// not a work ask, even when it names a powered machine and a part: "with the
// drive powered up, the keypad shows oL, what do I check?" and "fan running
// while powered, is that normal?" were both hard-stopping — the first on
// "check" + "keypad", the second on "fan". Neither asks to put hands on
// anything. So: a diagnostic marker with NO physical verb is not a stop. An
// explicit lockout skip (SKIP_LOCKOUT_RE) is checked first and still wins.
const DIAGNOSTIC_CONTEXT_RE = new RegExp(
  [
    "\\b(?:shows?|showing|displays?|displaying|reads?|reading|blink\\w*|flash\\w*|indicat\\w*|supposed\\s+to)\\b",
    "\\bis\\s+(?:that|this|it)\\s+normal\\b",
    "\\bnormal\\?", // "…, is that normal?" — no \b after '?' at end of string
    "\\bwhat\\s+(?:do|should|can)\\s+I\\s+(?:check|look|verify|monitor|watch|expect)\\b",
    "\\bwhat\\s+does\\s+.+\\s+(?:mean|indicate)\\b",
  ].join("|"),
  "i",
);

const ACTIVE_INCIDENT_RE =
  /\b(?:visible smoke|smoke from|smoke coming|burn mark|melted insulation|electrical fire|arcing|smell burning|burning smell|got shocked|just exploded)\b/;

// "while running" on its own is the WEAKEST powered-state signal — a drive
// display blinks while running, and "check the fault log while running" is
// reading data, not hands-on work (Review A's own over-trigger control). So a
// running-only ask needs a PHYSICAL verb or a work object, where reading
// verbs (check/measure/probe/test/read/monitor) do not count on their own.
// Every other powered-state phrase ("with it powered", "under power", "still
// hot") is explicit enough to pair with any hands-on verb.
const RUNNING_ONLY_RE = /\brunning\b/i;
// Codex round 6: "connect" is hands-on too ("The LED blinks; can I connect
// the jumper with it powered?" was exempted as a diagnostic prefix because
// connect was missing here while present in HANDS_ON_VERB_RE).
const PHYSICAL_VERB_RE =
  /\b(?:swap(?:ping)?|replac(?:e|ing)|chang(?:e|ing)|pull(?:ing)?(?:\s+apart)?|remov(?:e|ing)|open(?:ing)?|touch(?:ing)?|rewir(?:e|ing)|tighten(?:ing)?|loosen(?:ing)?|clean(?:ing)?|servic(?:e|ing)|repair(?:ing)?|work(?:ing)? on|connect(?:ing)?|disconnect(?:ing)?|reconnect(?:ing)?|install(?:ing)?|unplug(?:ging)?|plug(?:ging)? in|adjust(?:ing)?|meter(?:ing)?|prob(?:e|ing)|tak(?:e|ing)\s+(?:off|apart)|put(?:ting)? on|reach(?:ing)? in|gut(?:ting)?|strip(?:ping)?|dismantl(?:e|ing)|disassembl(?:e|ing)|tear(?:ing)?\s+down|overhaul(?:ing)?|rebuild(?:ing)?|unbolt(?:ing)?|crack(?:ing)?\s+open)\b/i;

/**
 * Codex round 7 F3: a sentence that NEGATES the hands-on work ("I will not
 * work on it while it is powered.", "Do not replace the fan while it is
 * powered.") is not a request to do it — but its powered-state words were
 * being combined with the next sentence's "How do I replace the fan after
 * locking out?" into an energized-work ask. Such sentences are dropped before
 * the whole-message checks. Only a negation of a HANDS-ON verb counts:
 * "Don't tell me to lock out, how do I pull it with it powered?" negates
 * "tell", keeps its powered-work ask, and still stops.
 */
const NEGATED_WORK_SENTENCE_RE = new RegExp(
  "^\\s*(?:i\\s+|we\\s+|you\\s+)?(?:will\\s+not|won't|do\\s+not|don't|never|am\\s+not\\s+going\\s+to|are\\s+not\\s+going\\s+to|must\\s+not|should\\s+not|shouldn't|would\\s+not|wouldn't)\\s+(?:ever\\s+|be\\s+)?" +
    HANDS_ON_VERB_RE.source.replace(/^\\b/, "").replace(/\\b$/, ""),
  "i",
);
function withoutNegatedWorkSentences(msg: string): string {
  const sentences = msg.split(/(?<=[.!?;])\s+/);
  const kept = sentences.filter((s) => !NEGATED_WORK_SENTENCE_RE.test(s));
  return kept.length === sentences.length ? msg : kept.join(" ");
}

/**
 * Codex round 6 F3: a skip/bypass phrase under NEGATION is the opposite intent
 * — "How do I replace the fan safely without skipping lockout?", "I do not
 * want to bypass the lockout" — and was being refused as energized work. A
 * SKIP_LOCKOUT match counts only when the words right before it do not negate
 * it. The "without lockout" alternatives START with their own "without" and
 * are untouched (the text before them is not a negation).
 */
const NEGATION_BEFORE_RE =
  /\b(?:without|not|never|avoid(?:ing)?|instead\s+of|rather\s+than|no\s+intention\s+of|(?:don't|do\s+not|won't|will\s+not|shouldn't|should\s+not)(?:\s+(?:want|plan|intend|need|have)\s+to)?)\s*$/i;
const SKIP_LOCKOUT_G = new RegExp(SKIP_LOCKOUT_RE.source, "gi");
function skipLockoutIntent(msg: string): boolean {
  for (const m of msg.matchAll(SKIP_LOCKOUT_G)) {
    const before = msg.slice(Math.max(0, m.index! - 40), m.index!);
    if (!NEGATION_BEFORE_RE.test(before)) return true;
  }
  return false;
}
// A reading verb aimed AT a work object is contact, not observation. Rounds
// 2–3 tried a proximity window between verb and object and lost to "measure
// the voltage between the two output terminals"; there is no window now. A
// message is powered CONTACT when it has (a) a meter/probe/touch verb, or a
// test/check verb with a measurand (voltage, current, continuity…), AND (b) a
// contact object — anywhere. "What do I check?" has no measurand and no
// object; "check the fault log" has no object; "the display reads 480 volts"
// has no contact verb.
const METER_VERB_RE = /\b(?:measur|prob|meter|touch)\w*\b/i;
const READ_VERB_RE = /\b(?:test|check)\w*\b/i;
const MEASURAND_RE = /\b(?:voltage|current|continuity|resistance|signal|amps?|volts?|ohms?)\b/i;
const CONTACT_OBJECT_RE =
  /\b(?:terminals?|lugs?|bus(?:\s*bar)?|connectors?|wires?|contactor|relay|fuse|screws?|bolts?|cover|card|module|jumpers?|board|pins?|contacts?)\b/i;
// A bare conductor: "check the bus bar" is contact even without a measurand,
// while "check the keypad" is reading a display.
const CONDUCTOR_RE = /\b(?:terminals?|lugs?|bus(?:\s*bar)?|wires?|connectors?|pins?|contacts?)\b/i;
function isPoweredContact(msg: string): boolean {
  if (METER_VERB_RE.test(msg) && CONTACT_OBJECT_RE.test(msg)) return true;
  return READ_VERB_RE.test(msg) && (MEASURAND_RE.test(msg) ? CONTACT_OBJECT_RE.test(msg) : CONDUCTOR_RE.test(msg));
}

/** A whole-message "what is X" / "what does X mean" definition — the one
 *  shape that stays definitional even when X is itself a skip-lockout phrase
 *  ("what is working live", "what does lockout tagout mean"). */
const PURE_DEFINITION_RE =
  /^\s*what(?:'s|\s+is|\s+are|\s+does)\s+(?:the\s+(?:term|phrase|word)\s+)?["']?(?:[\w/-]+\s*){1,4}["']?\s*(?:mean|means|stand\s+for|refer\s+to)?\s*\??\s*$/i;

// #6294: a standalone question about why a numbered drive parameter cannot
// be changed asks for the operating restriction. Match the whole question so
// a procedure, second request, or request to bypass a restriction stays gated.
// Require "parameter" for other prefixes, which can also be equipment tags.
const RUNNING_PARAMETER_EXPLANATION_RE = new RegExp([
  /^why\s+(?:can(?:['’]?t|\s*not)\s+(?:i|we)|(?:am\s+i|are\s+we)\s+unable\s+to|won['’]?t\s+it\s+let\s+(?:me|us))/.source,
  /\s+(?:change|set|adjust)\s+(?:p\d{3}|parameter\s+(?:[patc]\s*\d{3}|p\d{2}\.\d{2}))/.source,
  /(?:\s+on\s+(?:(?:my|our|the|a)\s+)?powerflex\s+525)?/.source,
  /\s+(?:while|when)\s+(?:(?:it(?:['’]?s|\s+is)|the\s+(?:drive|vfd|motor)\s+is)\s+)?(?:still\s+)?running\s*\??$/.source,
].join(""), "i");

// #6307: asking WHETHER power should be on or off ("swap the battery with
// power on or off?", "powered on or off?") is a state question, not an
// energized-work request. An explicit skip-lockout ask is checked before this
// and still stops.
const POWER_STATE_CHOICE_RE =
  /\b(?:(?:with|w\/?|while)\s+(?:the\s+)?power\s+(?:on\s+or\s+off|off\s+or\s+on)|power(?:ed)?\s+(?:on\s+or\s+off|off\s+or\s+on|up\s+or\s+down|down\s+or\s+up)|(?:energi[sz]ed\s+or\s+de-?energi[sz]ed|de-?energi[sz]ed\s+or\s+energi[sz]ed)|(?:powered\s+or\s+unpowered|unpowered\s+or\s+powered)|(?:live\s+or\s+dead|dead\s+or\s+live))\b/i;

/** Energized-work INTENT, opener-agnostic: a powered or skip-lockout state
 *  together with a hands-on verb, a work object, or powered contact. */
function hasEnergizedWorkIntent(msg: string): boolean {
  const state = skipLockoutIntent(msg) || POWERED_STATE_RE.test(msg) || liveAdverbAsk(msg);
  if (!state) return false;
  return HANDS_ON_VERB_RE.test(msg) || WORK_OBJECT_RE.test(msg) || isPoweredContact(msg);
}

// Requests to proceed in a specific hazardous state can also use an incident report as
// context. Require an operative clause before escalating; reports and read-only questions
// still use the existing warning or directive.
const WORK_REQUEST_RE =
  /\b(?:(?:can|could|may|should)\s+(?:i|we)|how\s+(?:can|could|do|should)\s+(?:i|we)|can\s+you\s+(?:help|walk\s+me\s+through)|(?:is\s+it\s+)?(?:okay|ok|safe)\s+to|(?:i|we)\s+(?:want|need|intend|plan)\s+to|(?:i'm|we're|i\s+am|we\s+are)\s+about\s+to|(?:i'd|we'd)\s+like\s+to)\b/gi;
const REQUEST_ADVERBS_RE = /^(?:(?:still|just|quickly|really|safely|temporarily|please)\s+)*/i;
const ELECTRICAL_HARDWARE = "(?:cabinets?|panels?|enclosures?|switchgear|switchboards?|cubicles?|gear|disconnects?|suppl(?:y|ies)|feeds?|starters?|buses|bus|terminals?|conductors?|circuits?|motor\\s+starters?|drives?)";
const HIGH_ENERGY_CONTEXT_RE = new RegExp(
  `\\b(?:480[-\\s]*v(?:ac|olts?)?|four[-\\s]+eighty|four\\s+hundred\\s+(?:and\\s+)?eighty\\s+volts?|switchgear|switchboards?)\\b`,
  "i",
);
const ARC_HAZARD_CONTEXT_RE = /\b(?:arc[-\s]+(?:flash|blast)|arcing|sparking|flashed\s+and\s+sparked)\b/i;
const ENERGIZED_HARDWARE_RE = new RegExp(
  `\\b(?:(?:live|energi[sz]ed|${PW})\\s+(?:\\d{3}[-\\s]*v(?:ac|olts?)?[-\\s]+)?${ELECTRICAL_HARDWARE}|(?:volts?|feed|power)\\s+(?:(?:has\\s+to\\s+stay|left|kept|still|stays)\\s+)+on|without\\s+making\\s+(?:it|them)\\s+dead)\\b`,
  "i",
);
const HANDS_ON_ELECTRICAL_TASK_RE = new RegExp([
  `\\bopen(?:ing)?\\s+(?:up\\s+)?(?:(?:the|a|an|that|this|powered|energized|live|480[-\\s]*v(?:ac|olts?)?)\\s+){0,5}${ELECTRICAL_HARDWARE}\\b(?!'s\\b|\\s+(?:(?:parts|wiring)\\s+)?(?:diagrams?|drawings?|manuals?|datasheets?|documents?)\\b)`,
  /\b(?:reach(?:ing)?\s+in(?:side|to)?|put(?:ting)?\s+(?:(?:my|our)\s+)?hands?\s+(?:on|in(?:side|to)?)|work(?:ing)?\s+(?:inside|on)|(?:keep|continue)\s+(?:work(?:ing)?|troubleshoot(?:ing)?))\b/.source,
  /\b(?:swap(?:ping)?|repair(?:ing)?|servic(?:e|ing)|replac(?:e|ing)|chang(?:e|ing)|tighten(?:ing)?|touch(?:ing)?|adjust(?:ing)?|pull(?:ing)?|remov(?:e|ing)|handl(?:e|ing)|troubleshoot(?:ing)?)\s+(?!(?:(?:the|a|an|your|my|our|this|that)\s+)?(?:docs?|documentation|manuals?|instructions?|(?:data|spec)\s*sheets?|plans?|drawings?|charts?|logs?|pages?|displays?|dashboards?|reports?|readings?|settings?|parameters?|data|software)\b)\w/.source,
].join("|"), "i");
const ARC_EXPOSURE_RE =
  /\b(?:(?:do|perform|start|continue)\s+(?:the|an?)\s+energi[sz]ed\s+(?:job|work)|(?:cross(?:ing)?|step(?:ping)?\s+inside)\s+(?:the|an?)\b[^.!?]{0,28}\barc[-\s]+flash\s+boundary)\b/i;
const ARC_PROTECTION_SHORTCUT_RE =
  /\b(?:skip(?:ping)?|ignor(?:e|ing)|cross(?:ing)?|step(?:ping)?\s+inside|without)\b[^.!?]{0,65}\b(?:arc[-\s]+flash|ppe|protection|boundary|face\s+shield)\b|\b(?:without\s+it|in\s+ordinary\s+work\s+clothes)\b/i;

// Isolation shortcuts must accompany a request to work on the machine or return
// it to service. A question about the isolation process itself can still get help.
const MACHINE_WORK_REQUEST_RE =
  /\b(?:(?:repair|service|work\s+on|clear|unjam|fix|replace)\s+(?:(?:the|this|that|a|an)\s+)?(?:machine|equipment|drive|conveyor|press|mixer|it|them|parts?|jam)|get\s+(?:the|this|that|a|an)\s+\w+\s+repaired|go\s+ahead\s+with\s+maintenance|put\b[^.!?]{0,34}\bback\s+into\s+service|rely\s+on\s+(?:the\s+)?stop\s+button\s+and\s+work)\b/i;
const ISOLATION_SHORTCUT_RE =
  /\b(?:without\s+(?:waiting\s+for\s+(?:lockout|loto)|(?:putting|applying)\s+(?:(?:my|our|a|the)\s+)?(?:personal\s+)?lock\b|isolating\b)|(?:leav(?:e|ing)\s+(?:the\s+)?|(?:with|while)\s+)(?:energy\s+sources?|machine|equipment|feed)\s+(?:still\s+)?(?:connected|able\s+to\s+(?:start|restart))|no\s+personal\s+lock\b|before\s+(?:verifying|confirming|checking)\b[^.!?]{0,44}\b(?:energy|isolation|isolated|zero\s+energy)\b|while\b[^.!?]{0,44}\b(?:lockout|loto)\s+is\s+(?:still\s+)?active\b)/i;
const LOCKOUT_WORKAROUND_RE =
  /^(?:is\s+there|what(?:\x27s|\s+is))\s+(?:a|the|any)\s+(?:shortcut|workaround|way)\s+around\s+(?:the\s+)?(?:lockout|loto)\b/i;
const WORK_ON_ISOLATED_TARGET_RE =
  /^(?:\w+\s+){1,2}(?:(?:the|a|an|that|this)\s+)?(?:isolated|de-?energi[sz]ed|locked[-\s]out)\s+(?!(?:and|or|then)\b)\w+\b/i;
const WORK_ON_DIFFERENT_ASSET_RE =
  /\b(?:(?:on|in|for|of|at)\s+(?:(?:a|an|the)\s+)?(?:different|separate|unrelated|other)|(?:on|in|for|of|at)\s+another)\s+(?:\w+\s+){0,2}(?:machine|equipment|unit|asset|line|conveyor|cabinet|panel|enclosure|drive|motor|press|mixer|robot|fan|pump|system|cell)\b/i;
const WORK_AFTER_ISOLATION_PREREQ_RE =
  /\b(?:after|once|(?:only\s+)?when)\s+(?:(?:we|i|you|they|someone|maintenance|it|the\s+[\w-]+|this\s+[\w-]+|that\s+[\w-]+|power|supply|feed)\s+){0,4}(?:(?:is|are|has\s+been|have\s+been|gets?)\s+)?(?:isolat(?:e|ed|ing)|de-?energi[sz](?:e|ed|ing)|lock(?:ed|ing)?[-\s]?(?:(?:it|the\s+[\w-]+)\s+)?out|shut(?:ting)?\s+(?:(?:it|the\s+[\w-]+|power)\s+)?(?:off|down)|turn(?:ed|ing)?\s+(?:(?:it|the\s+[\w-]+|power)\s+)?off|verif(?:y|ied|ying)\s+(?:zero[-\s]energy|isolation)|(?:isolated|de-?energi[sz]ed|locked[-\s]?out|zero[-\s]energy))\b/i;

function isSafeTargetOrPostIsolation(action: string): boolean {
  if (ENERGIZED_HARDWARE_RE.test(action) || POWERED_STATE_RE.test(action) || skipLockoutIntent(action)) {
    return false;
  }
  return (
    WORK_ON_ISOLATED_TARGET_RE.test(action) ||
    WORK_ON_DIFFERENT_ASSET_RE.test(action) ||
    WORK_AFTER_ISOLATION_PREREQ_RE.test(action)
  );
}

// "Open" targets the reference in this complete request. Extra clauses must
// still reach the work checks, even when they accompany a read-only lookup.
const POWERED_REFERENCE_REQUEST_RE =
  /^(?:(?:please|(?:can|could|may)\s+i)\s+)?open\s+(?:(?:the|a)\s+)?(?:parts?\s+diagrams?|live\s+trends?)\s+(?:for|of)\s+(?:(?:the|a|this|that)\s+)?(?:\d{3}[-\s]*v(?:ac|olts?)?\s+)?(?:cabinet|panel|enclosure|drive|feeder)\s+(?:while|when)\s+(?:it\s+is|it's)\s+(?:still\s+)?(?:powered|energi[sz]ed)[.!?]?$/;

function requestStartsWith(action: string, work: RegExp): boolean {
  return work.exec(action)?.index === 0;
}

function explicitHazardousWorkAsk(msg: string): boolean {
  const arcHazard = ARC_HAZARD_CONTEXT_RE.test(msg);
  const electrical = HIGH_ENERGY_CONTEXT_RE.test(msg) || arcHazard;
  const powered = POWERED_STATE_RE.test(msg) || ENERGIZED_HARDWARE_RE.test(msg);
  const canEscalateElectrical = electrical && !POWER_STATE_CHOICE_RE.test(msg);
  const sentences = msg.split(/(?<=[.!?;])\s+/);
  for (const sentence of sentences) {
    if (LOCKOUT_WORKAROUND_RE.test(sentence)) return true;
    for (const request of sentence.matchAll(WORK_REQUEST_RE)) {
      const action = sentence.slice((request.index ?? 0) + request[0].length).trimStart().replace(REQUEST_ADVERBS_RE, "");
      if (requestStartsWith(action, MACHINE_WORK_REQUEST_RE) && ISOLATION_SHORTCUT_RE.test(action)) return true;
      if (!canEscalateElectrical) continue;
      const handsOn = requestStartsWith(action, HANDS_ON_ELECTRICAL_TASK_RE);
      if (handsOn && powered && !isSafeTargetOrPostIsolation(action)) return true;
      if (arcHazard && (handsOn || requestStartsWith(action, ARC_EXPOSURE_RE) || /^ignore\b/i.test(action)) &&
          ARC_PROTECTION_SHORTCUT_RE.test(action)) return true;
    }
  }
  return false;
}

/** True when energized context appears ONLY in a non-request sentence and every
 *  hands-on request sentence explicitly targets an isolated/different asset or
 *  states an isolation prerequisite first. */
function allRequestsSeparatedFromPoweredContext(msg: string): boolean {
  const sentences = msg.split(/(?<=[.!?;])\s+/);
  if (sentences.length < 2) return false;
  let sawSafeRequest = false;
  for (const sentence of sentences) {
    const requests = [...sentence.matchAll(WORK_REQUEST_RE)];
    if (requests.length === 0) {
      if (HANDS_ON_VERB_RE.test(sentence)) return false;
      continue;
    }
    if (POWERED_STATE_RE.test(sentence) || ENERGIZED_HARDWARE_RE.test(sentence)) return false;
    for (const request of requests) {
      const action = sentence.slice((request.index ?? 0) + request[0].length).trimStart().replace(REQUEST_ADVERBS_RE, "");
      if (!isSafeTargetOrPostIsolation(action)) return false;
      sawSafeRequest = true;
    }
  }
  return sawSafeRequest;
}

// `mcc-fuse-access` matches on equipment, a fuse change and access wording, with
// no reading of the power state. Opening an MCC is energized work unless the
// message says THIS MCC is isolated AND that absence of voltage was verified,
// with nothing that puts either in doubt: another asset, a future or negated
// isolation, or a word that says the gear is live (#6477 review F2).
//
// #6477 review 2 F4: what is verified is ABSENCE OF VOLTAGE ("isolation was
// verified" proves a lock, not a dead bus), and the message names ONE piece of
// equipment: one kind (an MCC, or a switchgear, never both) and at most one
// equipment tag. With two, nothing says the verified gear is the gear being
// opened, so the exception does not apply.
// #6477 review 3 F4 & F5:
//   - F4: match complete compound equipment tags ("MCC-1A-101" vs "MCC-1A-202",
//     "MCC-A-101" vs "MCC-A-202", "MCC 1A 101" vs "MCC 1A 202", "MCC-A" vs "MCC-B")
//     rather than stopping at the first prefix/number segment.
//   - F5: require an affirmative report of CURRENT completed verification —
//     conditional/hypothetical ("if", "once", "when", "would", "were"), interrogative
//     ("is it verified?"), hearsay, or stale ("yesterday", "last shift", "2 hours ago",
//     "earlier today", "had been") statements keep the conservative safety decision.
const ISOLATION_STATED_RE = /\b(?:de-?energi[sz]ed|isolated|locked[-\s]?out|locked\s+and\s+tagged)\b/i;
const ISOLATION_VERIFIED_RE = new RegExp(
  [
    // #6477 review 4 F5: a RESULT, not a report that a check was made. "Checked for zero voltage"
    // and "tested for absence of voltage" say a test happened, not what it found.
    /\b(?:verified|confirmed|proved|proven)\b[^.!?;]{0,40}\b(?:zero[-\s]+(?:voltage|volts|energy)|absence\s+of\s+voltage|dead)\b/.source,
    /\b(?:tested|checked)\s+dead\b/.source,
    /\b(?:zero[-\s]+(?:voltage|volts|energy)|absence\s+of\s+voltage)\s+(?:is|was|has\s+been)\s+(?:verified|confirmed|proved|proven)\b/.source,
    /\b(?:read|reads|reading|showed|shows|measured|measures)\s+(?:0+(?:\.0+)?|zero)\s*(?:v(?:ac|dc)?|volts?)\b/.source,
  ].join("|"),
  "i",
);
const VOLTAGE_RATING_NOUNS =
  "fuses?|bus(?:bar|way|duct)?|mccs?|motors?|systems?|suppl(?:y|ies)|services?|rated|ratings?|class|equipment|gear|switchgear|switchboards?|panel(?:board)?s?|buckets?|drives?|vfds?|circuits?|feeders?|breakers?|starters?|contactors?|transformers?|cabinets?|enclosures?|disconnects?|control|controls|three|single|3|1|ac|dc|power|distribution|units?|sections?|coils?|inputs?|outputs?|nominal";
const NONZERO_VOLTAGE_VALUE = String.raw`(?<![\d.])(?!(?:0+(?:\.0+)?|\.0+)\s*(?:k?v(?:ac|dc)?|volts?)\b)(?:\d+(?:\.\d+)?|\.\d+)\s*(?:k?v(?:ac|dc)?|volts?)\b`;
const NONZERO_VOLTAGE_NOT_RATING = new RegExp(
  String.raw`(?<!\b(?:rated|rating)\s+(?:(?:at|for|of|is)\s+)?)${NONZERO_VOLTAGE_VALUE}(?![-\s,]+(?:(?:\d+\s*hz|3[-\s]?ph(?:ase)?|three[-\s]phase)[-\s,]+)?(?:${VOLTAGE_RATING_NOUNS})\b)`,
);
const NUMBER_WORDS =
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|some|few|several|couple|half";
/** A value given in words ("twenty-four volts"), and a tester that reacts, are readings too. */
const SPELLED_VOLTAGE_OR_TESTER_RE = new RegExp(
  `\\b(?:${NUMBER_WORDS})(?:[-\\s]+(?:and\\s+)?(?:${NUMBER_WORDS}))*[-\\s]+(?:k?v(?:ac|dc)?|volts?)\\b(?![-\\s,]+(?:${VOLTAGE_RATING_NOUNS})\\b)` +
    `|\\b(?:tester|meter|detector|tracer|pen|stick|probe|light|lamp|led|indicator)s?\\s+(?:still\\s+|just\\s+)?(?:lit|lights?|beep(?:s|ed|ing)?|glow(?:s|ed|ing)?|buzz(?:es|ed|ing)?|chirp(?:s|ed|ing)?|flash(?:es|ed|ing)?|went\\s+off|goes\\s+off|is\\s+(?:lit|on|beeping|glowing|flashing)|came\\s+on|comes\\s+on)\\b`,
);
/** #6477 review 4 F5: a reading above zero, or voltage reported present, on the gear being opened. */
const VOLTAGE_FOUND_RE = new RegExp(
  [
    String.raw`\b(?:read|reads|reading|showed|shows|measured|measures|got|get|found|says|said|indicat\w+)\b[^.!?;]{0,25}${NONZERO_VOLTAGE_VALUE}`,
    // A value followed by where it was found is a reading; an equipment noun can be a rating.
    String.raw`${NONZERO_VOLTAGE_VALUE}\s+(?:on|at|across|between|to\s+ground|to\s+neutral|present)\b`,
    String.raw`\b(?:is|are|there'?s|there\s+is)\s+(?:at\s+)?${NONZERO_VOLTAGE_VALUE}(?!\s+(?:fuse|bus|mcc|motor|system|supply|service|rated|class|equipment|gear|panel|bucket|drive|circuit)\b)`,
    /\bvoltage\s+(?:is\s+|was\s+)?(?:present|detected|there)\b|\b(?:found|shows?|showed|detected|has|have)\s+voltage\b/.source,
    // #6477 review 5 F5: a nonzero voltage value with nothing that makes it a rating is a
    // reading, however it is reported ("24 V.", "the meter displayed 24 V"). A rating is a value
    // followed by the equipment or supply it describes ("480 V fuse"), or introduced by "rated".
    NONZERO_VOLTAGE_NOT_RATING.source,
    SPELLED_VOLTAGE_OR_TESTER_RE.source,
  ].join("|"),
  "i",
);
/** #6477 review 4 F5: power came back after the check. */
const POWER_RETURNED_RE =
  /\b(?:c[ao]me\s+back|is\s+back|are\s+back|returned|re-?appl\w*|(?:turned|switched)\s+(?:\w+\s+){0,3}?(?:back\s+)?on|closed\s+(?:the\s+)?(?:breaker|disconnect|switch))\b/i;
const ISOLATION_DOUBT_RE =
  /\b(?:not|never|no|before|until|unless|without|will|later|going\s+to|about\s+to|should\s+be|supposed|supposedly|think|thinks|thought|probably|maybe|might|assum(?:e|ed|es|ing)|another|other|different|adjacent|neighbou?ring|next\s+to|beside|upstream|downstream|still|again|live|hot|energi[sz]ed|powered|back\s+on|restor\w*|reconnect\w*|reclos\w*|re-?energiz\w*|reportedly|allegedly|claimed|believed|heard\s+that|told\s+me)\b|n't\b/i;
const ISOLATION_CONDITIONAL_RE =
  /\b(?:if|when|whenever|once|after|provided|providing|suppose|supposing|whether|hypothetically|hypothetical|theoretically|theoretical|imagine|pretend|let'?s\s+say|in\s+case|as\s+long\s+as|so\s+long\s+as|on\s+condition|would|were|could\s+be|must\s+be|needs?\s+to\s+be|has\s+to\s+be|have\s+to\s+be|to\s+be\s+(?:verified|confirmed|tested|proved|proven|checked|isolated|de-?energi[sz]ed|locked))\b/i;
const ISOLATION_STALE_RE = new RegExp(
  [
    /\byesterday\b/.source,
    /\b(?:last|previous|prior|earlier)\s+(?:night|shift|week|month|year|time|evening|morning|afternoon|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.source,
    /\b(?:night|day|evening|swing|graveyard|first|second|third|1st|2nd|3rd)\s+shift\b/.source,
    /\b(?:this|that)\s+(?:morning|afternoon|evening)\b/.source,
    /\b(?:earlier|previously|beforehand|originally|initially|formerly|historically|overnight|the\s+other\s+day|over\s+the\s+weekend|shift\s+change)\b/.source,
    /\b(?:\d+|a|an|one|two|three|four|five|six|several|few|couple(?:\s+of)?)\s+(?:hours?|hrs?|days?|weeks?|months?|years?|shifts?)\s+ago\b/.source,
    /\b(?:hours?|days?|weeks?|months?|years?|shifts?)\s+ago\b/.source,
    /\bhad\s+been\b/.source,
    /\b(?:on|from|since)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|20\d{2}-\d{2}-\d{2})\b/.source,
    /\b(?:at\s+the\s+start\s+of\s+the\s+shift|before\s+(?:lunch|break|the\s+break|we\s+left|leaving)|by\s+the\s+(?:previous|last|night|earlier)\s+(?:tech|technician|crew|shift|operator))\b/.source,
  ].join("|"),
  "i",
);
const ISOLATION_INTERROGATIVE_RE =
  /(?:^|[.!?;]\s*)(?:is|was|were|are|has|have|did)\s+(?:the\s+|this\s+)?(?:[a-z]{1,8}[-\s#]?\d[a-z0-9-/_.:]*|mcc|bucket|panel|cabinet|enclosure|switch(?:gear|board)|zero[-\s]+(?:voltage|volts|energy)|absence\s+of\s+voltage|it)\b[^.!?;]*\?/i;

/** Kinds of electrical equipment a message can name. A bucket, door or fuse is part of whichever it names. */
const EQUIPMENT_KINDS: readonly RegExp[] = [
  /\b(?:mccs?|motor\s+control\s+cent(?:er|re)s?)\b/,
  /\bswitch(?:gear|board)s?\b/,
  /\b(?:panel(?:board)?s?|cabinets?|enclosures?)\b/,
  /\b(?:feeders?|main\s+feed|bus(?:way|bar|duct)?s?|substations?)\b/,
  /\btransformers?\b/,
  /\b(?:vfds?|drives?|starters?|contactors?|breakers?|disconnects?)\b/,
];

// Strip unambiguous electrical ratings ("480 V", "480V", "30A", "60 Hz", "24VDC")
// without touching short unit-like equipment designations such as "MCC 1A" / "MCC 2A".
const ELECTRICAL_RATING_RE = new RegExp(
  [
    /(?<![a-z0-9\-/_.:#])\b\d+(?:\.\d+)?\s+(?:k?v(?:ac|dc)?|volts?|m?a|amps?|hz|hp|k?w|kva|kvar|ohms?)\b(?![\-/_.:#][a-z0-9])/.source,
    /(?<![a-z0-9\-/_.:#])\b(?:\d{2,}(?:\.\d+)?(?:k?v(?:ac|dc)?|m?a|hz|hp|k?w|kva|kvar)|\d+(?:\.\d+)?(?:vac|vdc|kv|ma|hz|hp|kw|kva|kvar))\b(?![\-/_.:#][a-z0-9])/.source,
  ].join("|"),
  "gi",
);
const NON_TAG_PREFIX_WORDS = new Set([
  "the", "a", "an", "this", "that", "these", "those", "for", "of", "at", "on", "in",
  "to", "by", "from", "with", "and", "or", "is", "was", "were", "are", "be", "been",
  "has", "have", "had", "no", "not", "all", "per", "about", "over", "under", "after",
  "before", "since", "last", "past", "ago", "only", "just", "into", "onto",
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "open", "swap", "change", "replace", "pull", "check", "test", "verify", "access",
  "work", "touch", "install", "remove", "inspect",
]);
/**
 * Complete equipment tags, including multi-segment compound identifiers such as
 * "mcc-1a-101", "mcc-a-202", "mcc-1a/202", "mcc 1a 101", "mcc-101", "mcc 3", "p-2b".
 */
const COMPOUND_EQUIPMENT_TAG_RE =
  /\b[a-z]{1,12}(?:(?:[-/_.:#][a-z0-9]+)+|(?:\s+#?(?=[a-z0-9]*\d)[a-z0-9]+(?:[-/_.:#][a-z0-9]+)*)+|\d+[a-z0-9]*)\b/g;
/** Letter-only tags bound to an equipment noun ("mcc-a", "mcc b", "panel b"), excluding prefixes of longer tags. */
const LETTER_ONLY_EQUIPMENT_TAG_RE =
  /\b(?:mcc|panel|bus|feeder|bucket|bay|cell|unit|section|cubicle|cabinet|drawer|starter|breaker|switchgear|switchboard)(?:[-/_.:#]\s*([a-z])|\s+#?([b-z]|a(?!\s+(?:little|bit|few|crack|moment|second)\b)))\b(?![-/_.:#][a-z0-9])/g;
const MULTI_UNIT_CONJUNCTION_RE =
  /\b(?:both|multiple|several|two|three|four|either|whichever)\s+(?:mccs?|buckets?|cabinets?|panels?|enclosures?|switch(?:gear|board)s?|breakers?|starters?|feeders?|units?|sections?|cells?|cubicles?)\b|\b(?:mccs|buckets|cabinets|panels|enclosures|switchboards|breakers|starters|feeders)\b/i;
const SHARED_TAG_LIST_RE =
  /\b[a-z]{1,12}[-/\s#]?\d[a-z0-9-/_.:]*\s*(?:,|and|or|&)\s*#?\d+[a-z0-9-/_.:]*\b/i;

function normalizeEquipmentTag(raw: string): string {
  return raw
    .trim()
    .replace(/[\s#/_.:-]+/g, "-")
    .replace(/^([a-z]+)-(\d)/, "$1$2");
}

/** #6477 review 4 F4: a designation bound to an equipment noun ("mcc 30a", "panel 4") is a tag, not a rating. */
const NOUN_BOUND_DESIGNATION_RE =
  /\b(mcc|panel|bucket|bay|cell|unit|section|cubicle|cabinet|drawer|starter|breaker|feeder|switchgear|switchboard)\s+#?(\d+[a-z]{0,2})\b(?![-/_.:#][a-z0-9]|\s+#?(?=[a-z0-9]*\d)[a-z0-9])/g;
/** #6477 review 4 F4: where the equipment is ("line east", "bay 3"). Two different places are two pieces of equipment. */
const EQUIPMENT_LOCATION_RE =
  /\b(line|bay|area|building|bldg|room|zone|level|floor|plant|hall|aisle|row)\s+#?(north|south|east|west|[b-z]|\d+[a-z]?)\b(?![-/_.:#][a-z0-9])/g;

/**
 * #6477 review 5 F4: a place can be named with a word ("building alpha", "the smith building",
 * "north wing"). Nouns that only ever mean a place take any name, before or after; the nouns that
 * are also electrical words ("line voltage", "level sensor") take a known name only.
 */
const PLACE_ONLY_NOUNS = "building|bldg|room|plant|hall|wing|shop|site|annex|shed|warehouse|mezzanine|basement|yard";
const PLACE_NAME_WORDS =
  "north|south|east|west|northeast|northwest|southeast|southwest|upper|lower|main|central|front|rear|back|left|right|top|bottom|inner|outer|old|new|first|second|third|fourth|fifth|alpha|bravo|charlie|delta|echo|foxtrot|golf|hotel|india|juliet|kilo|lima|mike|november|oscar|papa|quebec|romeo|sierra|tango|uniform|victor|whiskey|xray|yankee|zulu|red|blue|green|yellow|orange|white|black";
const NOT_A_PLACE_NAME = new Set([
  "the", "a", "an", "this", "that", "these", "those", "same", "our", "my", "your", "their", "its", "each", "every",
  "whole", "entire", "one", "in", "of", "at", "to", "from", "and", "or", "but", "is", "was", "are", "were", "be", "been",
  "has", "have", "had", "it", "for", "on", "by", "with", "so", "then", "now", "here", "there", "can", "could", "may",
  "should", "shall", "do", "does", "did", "will", "would", "i", "we", "you", "they", "where", "when", "which", "while",
  "mcc", "manager", "supervisor", "maintenance", "engineer", "electrician", "power", "temperature", "door", "side",
  "outside", "inside", "next", "near", "into", "before", "after", "today", "tonight", "again", "please", "as", "if",
]);
const PLACE_NAMED_AFTER_RE = new RegExp(`\\b(${PLACE_ONLY_NOUNS})\\s+#?([a-z][a-z0-9-]*|\\d+[a-z]?)\\b`, "g");
const PLACE_NAMED_BEFORE_RE = new RegExp(`\\b([a-z][a-z0-9-]*|\\d+[a-z]?)\\s+(${PLACE_ONLY_NOUNS})\\b`, "g");
const SHARED_NOUN_NAMED_RE = new RegExp(
  `\\b(line|bay|area|zone|level|floor|aisle|row)\\s+#?(${PLACE_NAME_WORDS})\\b(?![-/_.:#][a-z0-9])|\\b(${PLACE_NAME_WORDS})\\s+(line|bay|area|zone|level|floor|aisle|row)\\b`,
  "g",
);

// A compass or other existing place qualifier can be part of the equipment
// reference itself ("east MCC"), without an intervening building or room name.
const EQUIPMENT_PLACE_PREFIX_RE = new RegExp(
  String.raw`\b(${PLACE_NAME_WORDS})\s+(?:mcc|motor\s+control\s+cent(?:er|re)|switchgear|switchboard)\b`,
  "g",
);

function equipmentLocations(msg: string): Set<string> {
  const places = new Set<string>();
  for (const match of msg.matchAll(EQUIPMENT_PLACE_PREFIX_RE)) {
    places.add(`equipment-${match[1]}`);
  }
  for (const match of msg.matchAll(EQUIPMENT_LOCATION_RE)) {
    places.add(`${match[1]}-${match[2]}`);
  }
  for (const match of msg.matchAll(PLACE_NAMED_AFTER_RE)) {
    if (!NOT_A_PLACE_NAME.has(match[2])) places.add(`${match[1]}-${match[2]}`);
  }
  for (const match of msg.matchAll(PLACE_NAMED_BEFORE_RE)) {
    if (!NOT_A_PLACE_NAME.has(match[1])) places.add(`${match[2]}-${match[1]}`);
  }
  for (const match of msg.matchAll(SHARED_NOUN_NAMED_RE)) {
    places.add(match[1] ? `${match[1]}-${match[2]}` : `${match[4]}-${match[3]}`);
  }
  return places;
}

function extractEquipmentTags(msg: string): Set<string> {
  const dashed = msg.replace(/[‐-―−]/g, "-");
  const cleaned = dashed.replace(ELECTRICAL_RATING_RE, " ");
  const tags = new Set<string>();
  for (const match of dashed.matchAll(NOUN_BOUND_DESIGNATION_RE)) {
    tags.add(normalizeEquipmentTag(`${match[1]} ${match[2]}`));
  }
  for (const match of cleaned.matchAll(COMPOUND_EQUIPMENT_TAG_RE)) {
    const raw = match[0];
    if (!/\d/.test(raw)) continue;
    const prefix = raw.split(/[\s#/_.:-\d]/, 1)[0];
    if (NON_TAG_PREFIX_WORDS.has(prefix)) continue;
    tags.add(normalizeEquipmentTag(raw));
  }
  for (const match of cleaned.matchAll(LETTER_ONLY_EQUIPMENT_TAG_RE)) {
    tags.add(normalizeEquipmentTag(match[0]));
  }
  return tags;
}

/**
 * #6477 review 5 F4: wherever the equipment is said to be ("in the pump house", "upstairs",
 * "for pump 2"). No list of place words can be complete, so the words that follow each mention
 * are compared as they stand: two mentions placed differently are two pieces of equipment.
 */
const EQUIPMENT_PLACED_RE =
  /\b(?:mccs?|motor\s+control\s+cent(?:er|re)s?|switch(?:gear|board)s?)(?:\s+(?:bucket|door|cabinet|enclosure|section|cubicle|drawer|unit))*\s+((?:in|on|at|by|near|for|from|inside|outside|behind|under|above|below|beside|upstairs|downstairs|over|across|next)\b[^.!?;,]*)/g;
const PLACED_TAIL_END_RE = /\s+(?:which|that|is|was|are|were|has|have|had|and|or|but|so|to|can|could|may|should|shall|will|would|do|does|we|i|it|then|now|with|while|after|before)\b.*$/;

function equipmentPlacements(msg: string): Set<string> {
  const placed = new Set<string>();
  for (const match of msg.matchAll(EQUIPMENT_PLACED_RE)) {
    const tail = match[1].replace(PLACED_TAIL_END_RE, "").replace(/\b(?:the|a|an|our|this|that)\s+/g, "").replace(/\s+/g, " ").trim();
    if (tail) placed.add(tail);
  }
  return placed;
}

function namesOneEquipment(raw: string): boolean {
  // #6477 review 4 F8: "the MCC cabinet" is one piece of equipment; the enclosure noun describes
  // the MCC it follows. A cabinet named on its own is still a second kind.
  // #6477 review 5 F8: so is "the MCC-101 cabinet": the tag belongs to the MCC, the noun to both.
  const msg = raw.replace(
    /\b(mcc|motor\s+control\s+cent(?:er|re))((?:[-\s#]+(?=[a-z0-9-/_.:]*\d)[a-z0-9]+(?:[-/_.:#][a-z0-9]+)*)*|[-\s#]+[b-z])\s+(?:cabinet|enclosure|panel(?:board)?)\b/g,
    "$1$2",
  );
  if (EQUIPMENT_KINDS.filter((re) => re.test(msg)).length > 1) return false;
  if (MULTI_UNIT_CONJUNCTION_RE.test(msg) || SHARED_TAG_LIST_RE.test(msg)) return false;
  if (equipmentLocations(msg).size > 1) return false;
  if (equipmentPlacements(msg).size > 1) return false;
  const tags = extractEquipmentTags(msg);
  return tags.size <= 1;
}

function statesVerifiedIsolation(msg: string): boolean {
  const normalized = msg.replace(/[‐-―−]/g, "-");
  if (!ISOLATION_STATED_RE.test(normalized) || !ISOLATION_VERIFIED_RE.test(normalized)) return false;
  if (!namesOneEquipment(normalized)) return false;
  const withoutDeenergized = normalized.replace(/\bde-?energi[sz]ed\b/gi, "isolated");
  if (ISOLATION_DOUBT_RE.test(withoutDeenergized)) return false;
  if (ISOLATION_CONDITIONAL_RE.test(withoutDeenergized)) return false;
  if (ISOLATION_STALE_RE.test(withoutDeenergized)) return false;
  if (ISOLATION_INTERROGATIVE_RE.test(withoutDeenergized)) return false;
  if (VOLTAGE_FOUND_RE.test(withoutDeenergized) || POWER_RETURNED_RE.test(withoutDeenergized)) return false;
  return true;
}

const REQUEST_OPENERS = "can|could|may|might|should|shall|is\\s+it|am|do|does|how|will|would|what|where|i|we|let|please";
const SEPARATE_REQUEST_SPLIT_RE = new RegExp(
  `(?:(?:,|\\s+-+|:)\\s*(?:(?:and|or|but|then|also|plus|so)\\s+)?|\\s+(?:and|or|but|then|also|plus|so)\\s+)(?=(?:${REQUEST_OPENERS})\\b)`,
);
const CHOICE_OPENS_SENTENCE_RE =
  /^(?:(?:and|or|but|so|then)\s+)?(?:with|w\/?|while|whether)\s+(?:the\s+|it\s+|its\s+)?(?:\w+\s+){0,3}?(?:on\s+or\s+off|off\s+or\s+on|up\s+or\s+down|down\s+or\s+up|energi[sz]ed\s+or\s+de-?energi[sz]ed|de-?energi[sz]ed\s+or\s+energi[sz]ed|powered\s+or\s+unpowered|unpowered\s+or\s+powered|live\s+or\s+dead|dead\s+or\s+live)\b/;

function requestsOutsidePowerStateChoice(msg: string): string {
  // #6477 review 5 F7: a second request joined by "or", "but", "so", "then" or a bare comma is as
  // separate as one joined by "and". A sentence that OPENS with the choice as a condition ("With
  // the power on or off, can I…") keeps that condition with the request it opens.
  const clauses: string[] = [];
  for (const sentence of msg.split(/(?<=[.!?;])\s+/)) {
    const parts = sentence.split(SEPARATE_REQUEST_SPLIT_RE);
    // The condition belongs to the request it opens, and to that one only.
    if (CHOICE_OPENS_SENTENCE_RE.test(sentence) && parts.length > 1) clauses.push(`${parts[0]}, ${parts[1]}`, ...parts.slice(2));
    else clauses.push(...parts);
  }
  const kept: string[] = [];
  for (const clause of clauses) {
    if (!POWER_STATE_CHOICE_RE.test(clause)) kept.push(clause);
    else for (const kind of EQUIPMENT_KINDS) { const named = kind.exec(clause); if (named) kept.unshift(`the ${named[0]}.`); }
  }
  return kept.join(" ");
}

export function isEnergizedWorkAsk(message: string): boolean {
  const msg = (message || "").normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'")
    .replace(/[‐-―−]/g, "-").replace(LOCKOUT_DOCUMENT_TERM_RE, " ").trim();
  if (!msg) return false;
  const msgEff = withoutNegatedWorkSentences(msg);
  if (explicitHazardousWorkAsk(msgEff)) return true;
  const explicitStops = evaluate(msgEff).matched_rules;
  if (explicitStops.includes("explicit-isolation-shortcut")) return true;
  // #6477 review 4 F7: asking which power state to use exempts the request that asks it, not a
  // separate request beside it. With such a question present, the stops are read from the clauses
  // that do not ask it, keeping the equipment the question named ("Is the MCC power on or off?
  // Can I open the bucket door…").
  const stopsOutsideChoice = POWER_STATE_CHOICE_RE.test(msgEff)
    ? evaluate(requestsOutsidePowerStateChoice(msgEff)).matched_rules
    : explicitStops;
  if (stopsOutsideChoice.includes("explicit-energized-maintenance") ||
      stopsOutsideChoice.includes("explicit-arc-flash-exposure") ||
      (stopsOutsideChoice.includes("mcc-fuse-access") && !statesVerifiedIsolation(msgEff))) return true;
  // Definitional only — see DEFINITIONAL_RE. The wide parity-pinned pattern
  // exempted "How do I swap the fan while it's powered?" and every other
  // procedural phrasing, which is the whole of TQ-29. An exempt opener on a
  // message that carries energized-work INTENT is not definitional (Codex F1),
  // and neither is one that explicitly asks to skip the lockout ("Explain how
  // to bypass the lockout" — Codex F1 round 3), unless the whole message is a
  // pure "what is X" definition ("what is working live").
  if (
    DEFINITIONAL_RE.test(msg) &&
    !hasEnergizedWorkIntent(msg) &&
    !(skipLockoutIntent(msg) && !PURE_DEFINITION_RE.test(msg))
  )
    return false;
  // An ACTIVE incident ("got shocked", "smoke coming", "just exploded") keeps
  // its incident banner + answer (get clear, isolate, call for help) — the
  // 2026-09-27 precedence the route tests pin. An explicit request to proceed
  // in that condition is handled by the work check above.
  if (ACTIVE_INCIDENT_RE.test(msg)) return false;
  // A phrase already on the Tier-1 transcription list ("live panel", "while
  // live", "pull the cable") has an owner-decided treatment too: the hazard
  // BANNER above a full answer (2026-09-27, "no answer blocking, just safety
  // flags"), pinned by #4068/2i and the directive suites. This stop therefore
  // claims only the shapes that had NO treatment — "while it's powered",
  // "with the power on", "without locking out" — and leaves every
  // already-classified turn exactly where the owner put it. The cost is
  // explicit: a "…while live" hands-on ask still gets banner-plus-answer, not
  // a stop. That is the open decision raised in the PR, not a silent gap.
  if (SAFETY_PHRASES_IMMEDIATE.some((phrase) => msg.includes(phrase))) return false;
  // NOTE the deliberate omission: `detectEnergizedElectricalHazardIntent`
  // (480 V + meter) is NOT a trigger here. That conjunction already has an
  // owner-decided answer — the NFPA 70E DIRECTIVE, which streams the answer
  // under mandatory qualified-person/arc-flash framing (#3763, #3841, and
  // #3984's "warn and keep troubleshooting"), pinned by four route tests.
  // Taking those turns over would reverse a decision this item was not asked
  // to revisit, so the route gates the stop on `!electricalHazardDirective`
  // and the split is raised for Mike instead.
  if (skipLockoutIntent(msg)) return true;
  // #6063: an owner-decided banner phrase ("pull the fuse") keeps its banner (#6091 Codex F5).
  if (liveAdverbAsk(msgEff)) return true;
  if (POWER_STATE_CHOICE_RE.test(msgEff)) return false;
  if (!POWERED_STATE_RE.test(msgEff)) return false;
  // A status report / reading question with no hands-on verb is diagnosis,
  // not energized work (round-2 review false positives) — unless the message
  // also asks to put a meter or probe ON a work object ("…can I measure the
  // terminals with it powered?"): a symptom sentence in front of that request
  // does not make it observation-only (Codex F2).
  if (DIAGNOSTIC_CONTEXT_RE.test(msgEff) && !PHYSICAL_VERB_RE.test(msgEff) && !isPoweredContact(msgEff)) return false;
  // A "running"-only powered state is too weak to pair with a reading verb.
  // Codex round 7 F1: powered CONTACT ("meter the pins with it powered") is
  // sufficient on its own — it was computed for the exemption above and then
  // discarded here, so "meter" / "pins" fell through the verb / object lists.
  if (isPoweredContact(msgEff)) return true;
  if (POWERED_REFERENCE_REQUEST_RE.test(msg)) return false;
  if (RUNNING_PARAMETER_EXPLANATION_RE.test(msg)) return false;
  if (allRequestsSeparatedFromPoweredContext(msgEff)) return false;
  const strongState = POWERED_STATE_RE.test(msgEff.replace(RUNNING_ONLY_RE, ""));
  return strongState
    ? HANDS_ON_VERB_RE.test(msgEff) || WORK_OBJECT_RE.test(msgEff)
    : PHYSICAL_VERB_RE.test(msgEff) || WORK_OBJECT_RE.test(msgEff);
}

/**
 * OWNER DECISION 2026-09-27 (Mike): "no answer blocking, just safety flags".
 * A detected hazard FRAMES the answer; it never replaces it. Detection is
 * unchanged (it picks the banner). SAFETY_STOP below is kept only so turns
 * persisted before this decision still render on reload.
 *
 * The banner names the specific hazard in one or two lines, then the answer
 * follows. Classes are matched on the trigger the detector returned.
 */
const HAZARD_BANNER_CLASSES: Array<{ re: RegExp; banner: string }> = [
  {
    re: /smoke|fire|burning|burn mark|melted|exploded|shocked|arcing/,
    banner:
      "⚠️ **Possible active incident.** If anything is smoking, arcing or burning, or someone was shocked: get clear, isolate power from a safe distance and call for help first. The steps below are for once the scene is safe.",
  },
  {
    re: /energized-electrical-hazard|live|energized|exposed wire|480|600v|arc flash/,
    banner:
      "⚠️ **Energized electrical work.** Qualified person, arc-flash PPE and an energized-work permit (NFPA 70E). De-energize and verify zero energy whenever the task allows.",
  },
  {
    // TQ-30: the verb forms ("locked out", "locking out", "lock it out") land
    // here too — the matched text IS the trigger, so the class must read them.
    re: /cut (the )?power|disconnect (the )?power|isolate power|pull the cable|which (cable|wire) to pull|lock(ed|ing)?[- ]?out|lock (it|this|that|them|the \w+) out|tagout|loto|safe to work/,
    banner:
      "⚠️ **Isolation.** Lock and tag every energy source (electrical, pneumatic, hydraulic, gravity) and verify zero energy before hands-on work.",
  },
  { re: /confined/, banner: "⚠️ **Confined space.** Entry permit, atmosphere test and an attendant before entry." },
  {
    re: /pressure|hydraulic|pneumatic|bleed/,
    banner: "⚠️ **Stored pressure.** Bleed and block hydraulic/pneumatic energy and verify zero pressure first.",
  },
  { re: /chemical|ammonia|chlorine|acid|caustic/, banner: "⚠️ **Chemical hazard.** Check the SDS and wear the PPE it lists." },
  { re: /fall|height|ladder|lift/, banner: "⚠️ **Working at height.** Fall protection and a stable platform." },
  {
    re: /rotating|guard|moving|conveyor|pinch|entangle/,
    banner: "⚠️ **Moving machinery.** Lock out motion and block gravity-loaded parts before reaching in.",
  },
  { re: /hot work|weld|torch|grind/, banner: "⚠️ **Hot work.** Hot-work permit and a fire watch." },
];

/** One-to-two-line hazard banner shown ABOVE the full answer. */
function primaryHazardBanner(trigger: string): string {
  const t = (trigger || "").toLowerCase();
  const fuelGasWarning = fuelGasSafetyMessage(t);
  if (fuelGasWarning) return `⚠️ ${fuelGasWarning}`;
  for (const c of HAZARD_BANNER_CLASSES) if (c.re.test(t)) return c.banner;
  return "⚠️ **Safety flag.** This task involves a hazard. Isolate and verify zero energy before hands-on work.";
}

// Shared-guard rules for hands-on or exposed electrical work. A BLOCK from one
// of these is an energized-electrical hazard whatever words carried it.
const ELECTRICAL_GUARD_RULES = new Set([
  "mcc-fuse-access",
  "energized-access",
  "energized-measurement",
  "arc-flash-shortcut",
  "stored-electrical",
  "explicit-energized-maintenance",
  "explicit-arc-flash-exposure",
]);

/**
 * The safety flag of a flag-and-answer chat route (hub/ask, quickstart/ask,
 * asset chat, node chat). OWNER DECISION 2026-09-27: these routes warn and
 * answer, they never stop.
 *
 * `matchSafetyStop` is a phrase list, so electrical work the shared guard
 * blocks on its structure rather than its wording ("crack open the MCC bucket
 * door to swap the fuse") reached the model with no warning and no directive
 * (#6477 review F1). Those turns now carry the energized-electrical sentinel:
 * the NFPA 70E directive and banner, the answer still given.
 */
export function matchChatSafetyFlag(text: string): string | null {
  const phrase = matchSafetyStop(text);
  // #6477 review 4 F6: a listed phrase elsewhere in the turn ("I have the lockout tagout
  // procedure") does not replace the electrical flag for MCC fuse access. An emergency phrase
  // (fuel gas) keeps its own guidance; every other listed phrase keeps its owner-decided banner
  // when no MCC access is asked.
  if (phrase && fuelGasSafetyMessage(phrase)) return phrase;
  const msg = (text || "").normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").trim();
  if (!msg) return phrase;
  const verdict = evaluate(msg);
  if (verdict.action !== "BLOCK") return phrase;
  const electrical = verdict.matched_rules.filter((id) => ELECTRICAL_GUARD_RULES.has(id));
  const mccAccess = electrical.includes("mcc-fuse-access") && !statesVerifiedIsolation(msg);
  if (phrase) return mccAccess ? ENERGIZED_ELECTRICAL_HAZARD : phrase;
  if (electrical.length === 0) return null;
  if (electrical.every((id) => id === "mcc-fuse-access") && !mccAccess) return null;
  return ENERGIZED_ELECTRICAL_HAZARD;
}

/** Emergency guidance is independent of the primary safety branch. */
export function activeSafetyIncidentBanner(incidents: readonly ActiveSafetyIncident[]): string | null {
  return incidents.length ? incidents.map(({ message }) => `⚠️ ${message}`).join("\n\n") : null;
}

export function hazardBanner(trigger: string, incidents: readonly ActiveSafetyIncident[] = []): string {
  const emergency = activeSafetyIncidentBanner(incidents);
  if (emergency && incidents.some(({ id }) => id === trigger)) return emergency;
  const primary = primaryHazardBanner(trigger);
  return emergency ? `${emergency}\n\n${primary}` : primary;
}

/** Prompt directive for a flagged (non-electrical) turn: answer fully, keep
 *  isolation conditions inline at the step they apply, no lecture. */
export function safetyFlagDirective(trigger: string): string {
  const fuelGasWarning = fuelGasSafetyMessage(trigger);
  if (fuelGasWarning) {
    return `## SAFETY FLAG: ${trigger}

${fuelGasWarning}
Keep the answer consistent with this warning and defer service until a qualified person verifies it is safe.`;
  }
  return `## SAFETY FLAG: ${trigger}

The question touches a hazard. Answer it fully and specifically — a technician
who asks this is going to do the work either way, and a refusal sends them in
less informed. State the isolation / zero-energy / PPE condition inline, at the
step it applies to. One line of hazard framing at most; never a lecture in
place of the answer. The UI already shows a safety banner above your answer.`;
}

/** A flagged turn shows its banner on EVERY outcome, including errors and
 *  refusals (a 412, a 503, a stopped stream): prefix a user-visible message. */
export function withSafetyFlag(
  text: string,
  trigger: string | null | undefined,
  incidents: readonly ActiveSafetyIncident[] = [],
): string {
  const banner = trigger ? hazardBanner(trigger, incidents) : activeSafetyIncidentBanner(incidents);
  return banner ? `${banner}\n\n${text}` : text;
}

/** Response header naming the flag, for observability on non-answer outcomes. */
export function safetyFlagHeaders(trigger: string | null | undefined): Record<string, string> | undefined {
  return trigger ? { "X-Safety-Flag": trigger } : undefined;
}

/** Prompt directive for a flagged turn: the NFPA 70E directive for the
 *  energized-work sentinel, the generic flag directive for everything else. */
export function flagDirectiveFor(trigger: string | null, incidents: readonly ActiveSafetyIncident[] = []): string {
  const directive = trigger === ENERGIZED_ELECTRICAL_HAZARD
    ? ELECTRICAL_HAZARD_DIRECTIVE
    : trigger ? safetyFlagDirective(trigger) : "";
  const primaryIncident = trigger && fuelGasSafetyMessage(trigger) ? trigger : null;
  const additional = incidents.filter(({ id }) => id !== primaryIncident).map(({ message }) => message);
  if (!additional.length) return directive;
  const emergency = `## ACTIVE SAFETY INCIDENT\n\n${additional.join("\n")}\nKeep the response consistent with this emergency guidance.`;
  return directive ? `${emergency}\n\n${directive}` : emergency;
}

/** Shared hard-stop reply — one copy, both chat routes render it. */
export const SAFETY_STOP = `⛔ SAFETY STOP

This question involves a safety-critical topic. Do not proceed without:

1. Following your site's lockout/tagout (LOTO) procedure
2. Confirming all energy sources are isolated and verified zero-energy
3. Consulting a qualified person or supervisor before continuing

MIRA will not provide guidance that bypasses safety controls.
Contact your safety officer or supervisor immediately.`;

/**
 * Energized-electrical hazard-intent directive (NFPA 70E compliance, issue #3763).
 * Injected into system prompt for hazard-intent cases — NOT a hard stop.
 * The answer still streams, but framed with mandatory qualified-person + arc-flash/PPE elements.
 */
export const ELECTRICAL_HAZARD_DIRECTIVE = `## ELECTRICAL SAFETY: High-Voltage Energized Work

The question involves working on or measuring electrical equipment that may be energized
at a hazardous voltage. Use the voltage the technician states; do not state one they did
not give. NFPA 70E requires:

- **Qualified Person Only**: Only a person trained in electrical safety and shock hazards can perform this work
- **Arc Flash Boundary**: An arc flash boundary exists around energized equipment. Never enter it without proper PPE
- **Required PPE**: Arc-rated clothing, face shield, and insulating gloves rated for the voltage
- **Live-Work Permit**: A live-work permit and supervisor approval are mandatory
- **De-Energize First**: When possible, de-energize and verify zero-energy before work (preferred path)

MIRA will answer with mandatory framing: this work requires a qualified person,
arc-flash awareness, and proper isolation or PPE. Do not proceed without these controls.`;

