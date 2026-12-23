/**
 * identity-proposal — "propose, then confirm" for a blank chat (#4095, owner
 * decision 2026-09-28).
 *
 * A technician types into an empty notebook: "Find the manual for this
 * Allen-Bradley SLC 5/03 …". MIRA may PROPOSE that machine; it never binds it,
 * never scopes retrieval to it on this turn, and never answers as if it were
 * confirmed. A client that renders the frame may offer "Use its manuals" /
 * "Not this" (the client half is #4095 / #3626 — none ships it yet, so server
 * copy never names that button); confirming binds the notebook through the
 * existing PATCH, and the existing identity-bound path (and #4075's manual
 * acquisition) takes over from there.
 *
 * Rules (owner decisions 2026-09-28 and 2026-09-29):
 *  - The manufacturer must be one the shared library holds (corpus list), named
 *    as a whole word in ANY spelling of its vendor group — the corpus list is
 *    canonicalized ("Allen-Bradley" is listed as "Rockwell Automation"), so a
 *    plain name match would miss the most common vendor. The proposal keeps the
 *    spelling the technician used. A manufacturer-only proposal is never made
 *    (#3970).
 *  - The model comes from the existing parser first. When it recognizes nothing,
 *    it is the short token span right after the manufacturer whose first token
 *    carries a digit or is an all-caps code ("SLC 5/03", "SPC-100-P-F", "FX5U").
 *    A fault-code-shaped token (F004) is never a model, and an ambiguous model
 *    (two different ones named) yields no proposal.
 *  - A family named beside ONE catalog number its own manual lists for it
 *    ("Micro820 2080-LC20-20QBB", both lines of one plate) is one machine, and
 *    the FAMILY is proposed (FAMILY_CATALOG_NUMBERS).
 */
import {
  canonicalModelKey,
  FAMILY_ROOTS,
  modelIdentitiesInText,
  modelMentionsInText,
  ROCKWELL,
} from "@/capabilities/model-token";
import { resolveModelFromObservationText } from "@/lib/manual-rag";
import { inferEquipmentType } from "@/lib/equipment-type";
import { manufacturerInGroup, manufacturerSearchNames } from "@/lib/manufacturerNormalize";

export interface IdentityProposal {
  manufacturer: string;
  model: string;
}

/** The SSE frame the notebook chat emits next to the normal answer. `offeredNumber` (#6085) is
 *  the one typed number the card offers beside an unticked box (`offeredOwnNumber`). */
export type NotebookIdentityProposalFrame = { kind: "identity_proposal"; offeredNumber?: string } & IdentityProposal;

/** A single letter + 2–4 digits: a fault code, never a model (mirrors extractFaultCodes). */
const FAULT_CODE_RE = /^[A-Za-z]\d{2,4}$/;
const ALLCAPS_CODE_RE = /^[A-Z]{2,6}$/;
const MODEL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9\-./+]*$/;
const HAS_DIGIT = /\d/;
const HAS_LETTER = /[A-Za-z]/;
/** Tokens that carry digits but are not models (Codex #4120 F5). */
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const MAC_RE = /^[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}$/;
const SERIAL_RE = /^(?:s\/?n|serial)/i;
const MAX_MODEL_CHARS = 32;
/** A run of 7+ digits is a serial/order/phone number, never a model (Codex #4120 r2 F5). */
const LONG_DIGIT_RUN = /\d{7,}/;
const HAS_UPPER = /[A-Z]/;
/** Dotted word or e-mail shape ("john.smith123", "a@b") — a username, not a model. */
const USERNAME_SHAPE = /[A-Za-z]{2,}\.[A-Za-z]|@/;
/** Generic device words that precede a model but are not part of it ("PLC S7-1200"). */
const GENERIC_DEVICE_WORDS = new Set(["PLC", "VFD", "HMI", "CPU", "DRIVE", "PANEL", "MOTOR", "VALVE", "SENSOR", "GATEWAY", "CONTROLLER", "UNIT"]);
/**
 * Interface, protocol, rating and standard tokens that look model-shaped but
 * name no machine ("RS-485", "DH-485", "IP65", "24VDC", "M12", "IEC61131").
 * A nameplate's rating line is covered in full (owner decision 2026-11-07,
 * the photo builds the notebook): a range with its unit ("200-240V"), a
 * dual-frequency pair ("50/60Hz"), a kW/HP pair ("0.5kW/0.5HP") and a phase
 * count ("1PH", "3PH") are ratings, never a second machine.
 */
const RATING_UNIT = String.raw`(?:MA|V|VDC|VAC|A|HZ|KHZ|KW|W|HP|PSI|BAR|MM|RPM|MS|S|%|°?C|°?F)`;
const NON_MACHINE_TOKEN_RE = new RegExp(
  String.raw`^(?:\d+(?:\.\d+)?(?:-|to)\d+(?:\.\d+)?\s*${RATING_UNIT}?|\d+(?:\.\d+)?/\d+(?:\.\d+)?${RATING_UNIT}|\d+(?:\.\d+)?${RATING_UNIT}/\d+(?:\.\d+)?${RATING_UNIT}|\d{1,2}PH|[23]D|RS-?\d{3}|DH-?\d{3}|DH\+|IEC-?\d+|ISO-?\d+|EN-?\d+|IP\d{2}|NEMA-?\d+[A-Z]?|UL-?\d+|CAT-?\d[A-Z]?|M\d{1,2}|\d+(?:\.\d+)?${RATING_UNIT}|\d+(?:\.\d+)?(?:ST|ND|RD|TH))$`,
  "i",
);

/**
 * A unit written as its own word after a number ("DC 24 V", "AC 230 volts"):
 * the number is a rating, not a model (Codex #4120 r7 F10).
 */
const UNIT_WORD_RE = /^(?:V|VAC|VDC|A|MA|HZ|KHZ|KW|W|HP|PSI|BAR|RPM|MM|%|°?C|°?F|VOLTS?|AMPS?|AMPERES?|WATTS?|HERTZ)$/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strip trailing sentence punctuation that is not part of a model ("5/03," → "5/03"). */
function cleanToken(t: string): string {
  return t.replace(/[,;:!?)\]"'’]+$/u, "").replace(/\.+$/, "");
}

/** A single token that can stand alone as a model: letters AND digits, not a code/IP/MAC/serial. */
function isModelToken(t: string): boolean {
  return (
    MODEL_TOKEN_RE.test(t) &&
    HAS_DIGIT.test(t) &&
    HAS_LETTER.test(t) &&
    HAS_UPPER.test(t) &&
    !FAULT_CODE_RE.test(t) &&
    !IPV4_RE.test(t) &&
    !MAC_RE.test(t) &&
    !SERIAL_RE.test(t) &&
    !LONG_DIGIT_RUN.test(t) &&
    !USERNAME_SHAPE.test(t) &&
    !NON_MACHINE_TOKEN_RE.test(t) &&
    t.length <= MAX_MODEL_CHARS
  );
}

/**
 * The digit-bearing token of a family code span ("5/03", "01.2"): digits
 * required, never an IP, a rating or a signal range ("DC 24V", "AI 4-20mA" —
 * Codex #4120 r6 F10).
 */
function isFamilyNumber(t: string): boolean {
  return (
    MODEL_TOKEN_RE.test(t) &&
    HAS_DIGIT.test(t) &&
    !FAULT_CODE_RE.test(t) &&
    !IPV4_RE.test(t) &&
    !SERIAL_RE.test(t) &&
    !LONG_DIGIT_RUN.test(t) &&
    !USERNAME_SHAPE.test(t) &&
    !NON_MACHINE_TOKEN_RE.test(t) &&
    t.length <= 12
  );
}

/**
 * Product-SERIES names a technician says between the maker and the model:
 * "Siemens SINAMICS G120C", "Schneider Electric Altivar ATV320", "Danfoss VLT
 * AutomationDrive FC 302". They carry no digits, so without this the token
 * after the maker never parses as a model and no proposal is made (Golden Walk
 * baseline, 2026-10-04: 4 of 10 real machines got no "Use its manuals").
 * A closed list on purpose — a generic "skip capitalised words" rule would
 * reopen false proposals ("Siemens Please G120"). Only a FALLBACK: a span the
 * plain parse already finds ("VLT 5000") is never re-read.
 */
const SERIES_WORDS = new Set([
  "SINAMICS", "SIMATIC", "MICROMASTER", "ALTIVAR", "VLT", "AUTOMATIONDRIVE", "AQUADRIVE",
  "MOVITRAC", "MOVIDRIVE", "DURAPULSE", "VARISPEED", "OPTIDRIVE",
]);
const MAX_SERIES_SKIP = 2;

/**
 * A digitless variant code ("LTE-B", "LTP-B"): all caps, hyphenated, letters
 * only. A model ONLY right after a known series name, and kept WITH that name
 * ("MOVITRAC LTE-B") — the bare code names nothing a manual search can confirm
 * (Golden Walk 2026-10-05: SEW got no proposal).
 */
const VARIANT_CODE_RE = /^[A-Z]{2,4}-[A-Z]{1,2}$/;

function isVariantCode(t: string | undefined): t is string {
  if (!t || !VARIANT_CODE_RE.test(t)) return false;
  const head = t.split("-")[0];
  return !LABEL_WORDS.has(head) && !GENERIC_TECH_WORDS.has(head) && !GENERIC_DEVICE_WORDS.has(head);
}

/**
 * A product RANGE name a maker prints between its name and the catalog number,
 * with the range's one-letter member when it has one: "Schneider Electric TeSys
 * CA3KN22BD", "… TeSys K CA3KN22BD" (the CA3KN22BD data sheet's own title is
 * "TeSys K control relay"). Not a series name: a range never forms a model
 * with a letters-only code, so it stays out of SERIES_WORDS and its variant
 * fallback. Closed list, like SERIES_WORDS. Each range is listed with its own
 * maker and is read only after that maker's name: "Allen-Bradley TeSys K
 * CA3KN22BD" is a maker and a range that do not belong together, and the
 * number is not given to that maker (cheap review r7 on #5387).
 */
const RANGE_WORDS: ReadonlyMap<string, RegExp> = new Map([["TESYS", /schneider/i]]);

/**
 * Machine names that are shaped like a fault code (one letter + 2–4 digits,
 * FAULT_CODE_RE), each with its own maker: "Siemens G120" is a SINAMICS drive,
 * while "F004" is a fault (#4095 gap 2, staging probe 2026-11-25). Closed list,
 * like SERIES_WORDS: FAULT_CODE_RE stays the rule everywhere else, so a typed
 * fault code never proposes a machine. A listed name is read as a model ONLY
 * directly after its own maker's name, exactly as written in capitals, and only
 * on the reading that runs the second-machine checks. "Siemens SINAMICS G120"
 * still gets no proposal: namesAnotherProductLine rejects every series name on
 * that reading, and loosening it is a separate change.
 */
const FAULT_SHAPED_MODELS: ReadonlyMap<string, RegExp> = new Map([["G120", /siemens/i]]);

/**
 * Fault and alarm numbers a maker writes in a fixed format that FAULT_CODE_RE
 * (2–4 digits) does not cover, each with its own maker: SINAMICS faults and
 * alarms are F or A + exactly 5 digits (F30011, A07910 — the G120 List Manuals,
 * #6036). Closed list, maker-scoped, like FAULT_SHAPED_MODELS.
 */
const MAKER_FAULT_CODES: ReadonlyArray<{ maker: RegExp; code: RegExp }> = [{ maker: /siemens/i, code: /^[FA]\d{5}$/i }];

/** True when `token` is one of `manufacturer`'s own fault/alarm numbers. */
function isMakerFaultCode(token: string, manufacturer: string): boolean {
  return MAKER_FAULT_CODES.some((f) => f.maker.test(manufacturer) && f.code.test(token));
}

/** The listed fault-shaped model that is `tokens[0]`, when it belongs to `manufacturer`, or null. */
function faultShapedModelAt(tokens: string[], manufacturer: string): string | null {
  const t = tokens[0];
  if (!t || !FAULT_SHAPED_MODELS.has(t)) return null;
  return FAULT_SHAPED_MODELS.get(t)!.test(manufacturer) ? t : null;
}
const RANGE_MEMBER_RE = /^[A-Z]$/;

/**
 * The catalog number DIRECTLY after a range name (and its member letter) of
 * `manufacturer`'s own, or null. Adjacent only: a word in between ("TeSys K
 * relay feeds the PF525") means the number may belong to another machine, and
 * that is never guessed.
 */
function modelAfterRangeName(tokens: string[], manufacturer: string): string | null {
  const maker = tokens[0] ? RANGE_WORDS.get(tokens[0].toUpperCase()) : undefined;
  if (!maker?.test(manufacturer)) return null;
  const model = RANGE_MEMBER_RE.test(tokens[1] ?? "") ? tokens[2] : tokens[1];
  return model && isModelToken(model) && splitJoinedModels(model).length === 1 ? model : null;
}

/** The model span starting at `tokens[0]`, or null. `rangeMaker: null` reads it without RANGE_WORDS. */
function modelSpanAt(tokens: string[], rangeMaker: string | null): string | null {
  const plain = plainModelSpanAt(tokens);
  if (plain) return plain;
  const ranged = rangeMaker ? modelAfterRangeName(tokens, rangeMaker) : null;
  if (ranged) return ranged;
  // "Siemens SINAMICS G120C": skip at most two known series names before the model.
  let rest = tokens;
  for (let i = 0; i < MAX_SERIES_SKIP && rest[0] && SERIES_WORDS.has(rest[0].toUpperCase()); i++) rest = rest.slice(1);
  if (rest === tokens) return null;
  const span = plainModelSpanAt(rest);
  if (span) return span;
  // "SEW-Eurodrive MOVITRAC LTE-B": the series stays in a digitless variant's model.
  // Only after exactly ONE series name — two ("VLT AutomationDrive XX-Y") would
  // either drop a word or disagree with the ambiguity scan (#4248 review F1).
  return tokens.length - rest.length === 1 && isVariantCode(rest[0]) ? `${tokens[0]} ${rest[0]}` : null;
}

function plainModelSpanAt(tokens: string[]): string | null {
  // "Siemens PLC S7-1200": skip one generic device word before the model.
  if (tokens[0] && GENERIC_DEVICE_WORDS.has(tokens[0].toUpperCase())) tokens = tokens.slice(1);
  const [t1, t2, t3] = tokens;
  if (!t1) return null;
  if (GENERIC_DEVICE_WORDS.has(t1.toUpperCase())) return null;
  if (isModelToken(t1)) return splitJoinedModels(t1).length > 1 ? null : t1;
  // An all-caps family code followed by a digit-bearing token: "SLC 5/03", "AC 01.2" —
  // but not a rating with its unit spelled out after it ("DC 24 V").
  // Never a technology word ("MODBUS 40001", "NEMA 4") — Codex #4120 r14 F18.
  if (
    ALLCAPS_CODE_RE.test(t1) &&
    !GENERIC_TECH_WORDS.has(t1.toUpperCase()) &&
    t2 &&
    isFamilyNumber(t2) &&
    !(t3 && UNIT_WORD_RE.test(t3))
  )
    return `${t1} ${t2}`;
  return null;
}

/**
 * The parser narrows ABB's ACS series to its digits ("ACS580" → "580") so
 * retrieval can substring-match `model_number`. That is right for scoping and
 * wrong for an identity: "ACS" is part of the manufacturer's model name, and a
 * manual search for model "580" cannot confirm the ACS580 manual (Golden Walk
 * 2026-10-05). PowerFlex/PF and Micro keep their reviewed family-number form
 * (Codex #4120 r3 F8). Returns the series-prefixed model, or null.
 */
function withSeriesPrefix(parsedModel: string | null, tokens: string[]): string | null {
  if (!parsedModel || !/^\d+$/.test(parsedModel)) return null;
  const m = tokens.join(" ").match(new RegExp(`(?<![A-Za-z0-9])ACS\\s*${parsedModel}(?![A-Za-z0-9])`, "i"));
  return m ? `ACS${parsedModel}` : null;
}

/**
 * The model-like span right after ONE manufacturer mention, or null. Pure;
 * exported for tests. `rangeNames: false` gives the reading without RANGE_WORDS,
 * so proposeIdentityFromText can tell a proposal that needed a range name.
 */
export function modelAfterManufacturer(message: string, manufacturer: string, rangeNames = true): string | null {
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(manufacturer)}(?![A-Za-z0-9])`, "ig");
  for (const m of message.matchAll(re)) {
    const rest = message.slice((m.index ?? 0) + m[0].length);
    // The plain parse reads four tokens; the series fallback needs that much
    // lookahead AFTER the skipped series names, or a trailing unit ("DC 24 V")
    // falls outside the window and a rating is proposed as a model (Codex #4228 F1).
    const wide = rest.trim().split(/\s+/).slice(0, 4 + MAX_SERIES_SKIP).map(cleanToken);
    const tokens = wide.slice(0, 4);
    // "Siemens SN: PF525" names a serial, not a model — never parse past a label.
    if (tokens[0] && tokens[0] === tokens[0].toUpperCase() && LABEL_WORDS.has(tokens[0])) continue;
    // The existing parser first, scoped to THIS mention's window, so a model is
    // always bound to the manufacturer named before it (Codex #4120 F1).
    const parsed = resolveModelFromObservationText(tokens.join(" "));
    if (parsed.ambiguous) continue;
    const span =
      withSeriesPrefix(parsed.model, tokens) ??
      parsed.model ??
      modelSpanAt(wide, rangeNames ? manufacturer : null) ??
      (rangeNames ? faultShapedModelAt(wide, manufacturer) : null);
    if (span) return span;
  }
  return null;
}

/**
 * Every manufacturer mention in the message (any vendor-group spelling of a
 * library manufacturer), as written, with its position. Pure; exported for tests.
 */
export function manufacturerMentions(message: string, corpus: readonly string[]): { text: string; index: number }[] {
  const out: { text: string; index: number; end: number }[] = [];
  for (const name of corpus) {
    const spellings = new Set([name.toLowerCase(), ...manufacturerSearchNames(name)]);
    for (const sp of spellings) {
      if (sp.length < 2) continue;
      for (const m of message.matchAll(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(sp)}(?![A-Za-z0-9])`, "ig"))) {
        const index = m.index ?? 0;
        const end = index + m[0].length;
        // Keep the longest match at an overlapping position ("Allen-Bradley" vs "Allen").
        const clash = out.findIndex((o) => index < o.end && o.index < end);
        if (clash === -1) out.push({ text: m[0], index, end });
        else if (end - index > out[clash].end - out[clash].index) out[clash] = { text: m[0], index, end };
      }
    }
  }
  return out.sort((a, b) => a.index - b.index).map(({ text, index }) => ({ text, index }));
}

/** The first corpus manufacturer mentioned, as written (kept for callers/tests). */
export function manufacturerMentionInText(message: string, corpus: readonly string[]): string | null {
  return manufacturerMentions(message, corpus)[0]?.text ?? null;
}

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Words the shared equipment vocabulary (equipment-type.ts) recognizes that
 * name a TECHNOLOGY, not a product line: a protocol, a sensing principle, a
 * motor kind. "Modbus 40001" and "encoder 1024" are not machines; "Kinetix
 * 5500" and "Stratix 5700" are (Codex #4120 r11 F14, r12 F16).
 */
const GENERIC_TECH_WORDS = new Set([
  "MODBUS", "PROFINET", "DEVICENET", "ETHERNET", "ETHERNETIP", "ENCODER", "PHOTOELECTRIC", "PROXIMITY",
  "LOAD", "CELL", "POINT", "FLEX", "COMPACT", "INDUCTION", "SERVO", "STEPPER", "GEARMOTOR", "MOTOR",
  "NEMA", "VARIABLE", "FREQUENCY", "DRIVE", "VFD", "TIA", "PORTAL",
]);
/**
 * Nameplate LABEL words: the token after one is a serial, part, lot or
 * revision VALUE, never a model — whatever its shape ("SN: 123456",
 * "SN: AB1234", "SN: PF525") — Codex #4120 r15/r16 F19.
 */
const LABEL_WORDS = new Set([
  "SN", "S/N", "SERIAL", "SER", "PN", "P/N", "PART", "CAT", "CATALOG", "ORDER", "ID", "NO", "NR", "LOT",
  "BATCH", "REV", "REVISION", "VER", "VERSION", "FW", "FIRMWARE", "MFG", "DATE", "QTY",
]);
for (const w of LABEL_WORDS) GENERIC_TECH_WORDS.add(w);

const LABEL_ALT = [...LABEL_WORDS].map((w) => w.replace(/\//g, "\\/")).join("|");
/** An UPPERCASE label, then its value ("SN 123456", "REV B"). */
const LABEL_VALUE_UPPER_RE = new RegExp(`(?<![A-Za-z0-9])(?:${LABEL_ALT})(?:\\s*[:#.]\\s*|\\s+)[^\\s,;]+`, "g");
/** A label in any case with an explicit separator ("sn: pf525", "Serial#123", "SN=PF525"; r20 adds a spaced "="). */
const LABEL_VALUE_SEP_RE = new RegExp(`(?<![A-Za-z0-9])(?:${LABEL_ALT})\\s*[:#=]\\s*[^\\s,;]+`, "gi");
/**
 * STRONG labels never occur in ordinary prose, so they take their value in ANY
 * case with ANY separator, including a plain space ("Serial PF525", "serial
 * PF525", "sn PF525") — Codex #4120 r19 F19. Weak labels ("no", "id", "part",
 * "order", "date", "rev") keep the stricter rules above, because they are
 * everyday words.
 */
const STRONG_LABEL_ALT = ["SERIAL", "S/N", "SN", "P/N", "PN", "FW", "FIRMWARE", "LOT", "BATCH"]
  .map((w) => w.replace(/\//g, "\\/"))
  .join("|");
const STRONG_LABEL_VALUE_RE = new RegExp(`(?<![A-Za-z0-9])(?:${STRONG_LABEL_ALT})(?:\\s*[:#=.]\\s*|\\s+)[^\\s,;]+`, "gi");
/**
 * A COMPOUND label in any case — the label, then "Number"/"Num"/"No."/"Nr."
 * — then its value ("Serial Number: PF525", "S/N No. PF525") — Codex #4120 r18 F19.
 */
const LABEL_VALUE_COMPOUND_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${LABEL_ALT})[\\s.]+(?:number|num|no|nr)\\b\\.?\\s*[:#.=]?\\s*[^\\s,;]+`,
  "gi",
);

/**
 * Blank every nameplate label and its VALUE before ANY extraction step — the
 * parser, the manufacturer windows and the ambiguity scan all see the same
 * label-free text, so a serial never becomes a model or a second machine
 * (Codex #4120 r15–r17 F19). Lowercase prose words ("no power", "part of")
 * are only treated as labels when followed by ":" or "#".
 */
function withoutLabelValues(message: string): string {
  const blank = (m: string) => " ".repeat(m.length);
  return message
    .replace(LABEL_VALUE_COMPOUND_RE, blank)
    .replace(STRONG_LABEL_VALUE_RE, blank)
    .replace(LABEL_VALUE_SEP_RE, blank)
    .replace(LABEL_VALUE_UPPER_RE, blank);
}
/** A family word in any case, for the ambiguity scan only ("slc", "micrologix"). */
const LOWER_FAMILY_RE = /^[A-Za-z]{2,14}$/;

/** CamelCase product-family word ("MicroLogix", "PowerFlex", "CompactLogix"). */
const CAMEL_FAMILY_RE = /^[A-Z][a-z]+[A-Z][A-Za-z]*$/;

/**
 * Every machine-model mention anywhere in the message, as written: a standalone
 * model token ("S7-1200", "PF525", "TP700"), or a family word followed by its
 * number — CamelCase ("MicroLogix 1400") or all-caps ("SLC 5/04", "PLC 5/40").
 * A generic device word only counts as a family with a separated number
 * ("PLC 5/40", not "PLC 5"), and "PLC S7-1200" yields the model alone.
 */
function modelMentions(message: string, chosenModel: string): string[] {
  const chosenFamily = chosenModel.includes(" ") ? chosenModel.split(" ")[0].toUpperCase() : null;
  // Commas/semicolons separate mentions ("S7-1200,TP700"), and a slash-joined
  // pair of whole models ("S7-1200/S7-1500") is two mentions — Codex #4120 r16 F20.
  const tokens = message
    .split(/[\s,;]+/)
    .map((t) => cleanToken(t.replace(/^[("'‘“[]+/u, "")))
    .filter(Boolean)
    .flatMap(splitJoinedModels);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    // A label and its VALUE are never a model ("SN: AB1234") — r16 F19. Labels
    // are blanked beforehand (withoutLabelValues); this catches an UPPERCASE
    // label the pre-pass left (e.g. at end of text) — never lowercase prose.
    if (t === t.toUpperCase() && LABEL_WORDS.has(t)) {
      i++;
      continue;
    }
    // Case-insensitive here, so a lowercase second model ("fx3u", "s7-1500")
    // still counts against the proposal (Codex #4120 r8 F12). This scan can
    // only REMOVE a proposal, never create one, so the looser reading is safe.
    if (isModelToken(t) || (t.length >= 3 && isModelToken(t.toUpperCase()))) {
      out.push(t);
      continue;
    }
    // A listed fault-shaped machine name ("G120") is a machine mention too, in
    // any case: "Siemens G120C or g120" names two drives. This scan can only
    // REMOVE a proposal.
    if (FAULT_SHAPED_MODELS.has(t.toUpperCase())) {
      out.push(t);
      continue;
    }
    // A series name and its digitless variant ("MOVITRAC LTP-B") is a machine.
    // Case-insensitive, like every other mention here: this scan can only REMOVE
    // a proposal ("MOVITRAC LTE-B and movitrac ltp-b" — #4248 review F2).
    if (SERIES_WORDS.has(t.toUpperCase()) && isVariantCode(next?.toUpperCase())) {
      out.push(`${t} ${next}`);
      i++;
      continue;
    }
    // A next token that is a model on its own ("the s7-1200") is scanned at its
    // own position — never glued to the word before it.
    const nextIsModel = next && (isModelToken(next) || (next.length >= 3 && isModelToken(next.toUpperCase())));
    if (!next || nextIsModel || !isFamilyNumber(next) || NON_MACHINE_TOKEN_RE.test(next)) continue;
    if (tokens[i + 2] && UNIT_WORD_RE.test(tokens[i + 2])) continue;
    const allCapsFamily =
      ALLCAPS_CODE_RE.test(t) && (!GENERIC_DEVICE_WORDS.has(t) || /[/.\-]/.test(next));
    // A lowercase family ("slc 5/04", "micrologix 1400") counts too — but only
    // a RECOGNIZED one: the chosen machine's own family, or a family the shared
    // equipment vocabulary knows (equipment-type.ts). An ordinary word before a
    // number ("has 100 inputs", "baud 19200") is never a machine (Codex #4120
    // r9 F12, r10 F13).
    // "Recognized" means a PRODUCT line the vocabulary knows (any category —
    // Kinetix, Stratix, MicroLogix), never a technology word like Modbus or
    // encoder (Codex #4120 r11 F14, r12 F16) — or a lowercase generic device
    // word with a separated number, exactly as its uppercase form ("plc 5/40"
    // like "PLC 5/40", r11 F15).
    const upper = t.toUpperCase();
    const lowerFamily =
      LOWER_FAMILY_RE.test(t) &&
      ((chosenFamily !== null && upper === chosenFamily) ||
        (GENERIC_DEVICE_WORDS.has(upper) && /[/.\-]/.test(next)) ||
        (!GENERIC_TECH_WORDS.has(upper) && inferEquipmentType({ modelNumber: `${t} ${next}` }) !== "Other"));
    // A technology word is never a family, in any case or spelling ("MODBUS",
    // "ModBus", "modbus") — Codex #4120 r13 F17.
    if (GENERIC_TECH_WORDS.has(upper)) continue;
    if (CAMEL_FAMILY_RE.test(t) || allCapsFamily || lowerFamily) {
      out.push(`${t} ${next}`);
      i++;
    }
  }
  return out;
}

/** "S7-1200/S7-1500" → both models; anything else (incl. "5/03") stays one token. */
function splitJoinedModels(t: string): string[] {
  if (!t.includes("/")) return [t];
  const parts = t.split("/");
  const isModel = (p: string) => isModelToken(p) || (p.length >= 3 && isModelToken(p.toUpperCase()));
  return parts.length > 1 && parts.every((p) => p.length >= 2 && isModel(p)) ? parts : [t];
}

/** One identity per model, however it was written ("PF525" and "PowerFlex 525" are both 525).
 *  The shared key (Codex r7 on #4360) — the query expander excludes a notebook's own model
 *  from the fault-code tokens with the same computation. */
function canonicalModel(span: string): string {
  return canonicalModelKey(span);
}

/**
 * Is this mention the chosen machine? Its canonical model matches, or it is a
 * Siemens 6AV order number the existing parser pairs with the chosen panel
 * ("TP700 … 6AV2124-0GC01-0AX0" describes ONE nameplate — manual-rag.ts), so
 * more precise identity never removes the proposal (Codex #4120 r5 F11).
 */
function sameMachine(mention: string, model: string, chosen: string): boolean {
  if (canonicalModel(mention) === chosen) return true;
  if (!/^6AV/i.test(mention)) return false;
  const paired = resolveModelFromObservationText(`${model} ${mention}`);
  return !paired.ambiguous && paired.model !== null && norm(paired.model) === chosen;
}

/**
 * #6104 r3 F6: a Siemens 6AV order number the panel parser pairs with `model` (TP700 and
 * 6AV2124-0GC01-0AX0 describe one nameplate), by `sameMachine`'s own reading. The confirmed-number
 * reader uses it so a ticked panel number is tied to the card's panel by the proposer's rule, not a
 * second one. Pure.
 */
export function panelOrderNumberPairs(number: string, model: string): boolean {
  return /^6AV/i.test(number) && sameMachine(number, model, canonicalModel(model));
}

/**
 * A controller's plate prints its family AND its catalog number, and a
 * technician types both lines ("Allen-Bradley Micro820 2080-LC20-20QBB"). Read
 * as two models that is a comparison and proposes nothing; it is one machine.
 *
 * A closed list. Each entry is the catalog numbers the maker's own manual lists
 * on its cover for that family — never derived from the shape of the number,
 * so a look-alike ("2080-LC20-99ZZZ") or another family's number pairs with
 * nothing. `family` is the proposed model, in the parser's reviewed form.
 */
const FAMILY_CATALOG_NUMBERS: ReadonlyArray<{ maker: RegExp; family: string; catalogNumbers: ReadonlySet<string> }> = [
  {
    // Rockwell Automation publication 2080-UM005, "Micro820 Programmable Controllers" user manual, cover.
    maker: ROCKWELL,
    family: "820",
    catalogNumbers: new Set([
      "2080-LC20-20QWB", "2080-L20E-20QWB", "2080-LC20-20QBB", "2080-L20E-20QBB", "2080-LC20-20AWB",
      "2080-L20E-20AWB", "2080-LC20-20QWBR", "2080-L20E-20QWBR", "2080-LC20-20QBBK", "2080-L20E-20QBBK",
      "2080-LC20-20QBBR", "2080-L20E-20QBBR", "2080-LC20-20AWBR", "2080-L20E-20AWBR",
    ]),
  },
];

/**
 * The family, when the message's model mentions are exactly that family's name
 * and ONE of its listed catalog numbers — else null. The family is proposed and
 * not the catalog number: it is the identity the manual check protects. Two
 * catalog numbers are two machines, and any other mention is a second machine.
 *
 * Used by proposeIdentityFromText ONLY. `sameMachine` also decides
 * `namesOnlyThisMachine`, the gate of the automatic pre-confirmation manual
 * search, and that gate must not learn this pairing here. Pure; exported for tests.
 */
export function familyNamedWithItsCatalogNumber(manufacturer: string, mentions: readonly string[]): string | null {
  for (const { maker, family, catalogNumbers } of FAMILY_CATALOG_NUMBERS) {
    if (!maker.test(manufacturer)) continue;
    const listed = new Set(mentions.map((m) => m.toUpperCase()).filter((m) => catalogNumbers.has(m)));
    const rest = mentions.filter((m) => !catalogNumbers.has(m.toUpperCase()));
    if (listed.size === 1 && rest.length > 0 && rest.every((m) => canonicalModel(m) === family)) return family;
  }
  return null;
}

/**
 * A catalog number this table lists for ONE maker's family, proposed under a
 * different maker ("Schneider Electric TeSys 2080-LC20-20QBB": the number is a
 * Micro820's). Asked only of a proposal the new rules make; a number the table
 * does not hold proves nothing and is left alone.
 */
function isAnotherMakersListedNumber(manufacturer: string, model: string): boolean {
  const number = model.toUpperCase();
  return FAMILY_CATALOG_NUMBERS.some(({ maker, catalogNumbers }) => catalogNumbers.has(number) && !maker.test(manufacturer));
}

/**
 * Four closed checks for a second machine. They are asked ONLY of a proposal
 * the two rules above newly make (the family pairing, a model reached through
 * a range name), and each can only REMOVE that proposal. The reading without
 * those two rules runs first and its proposal is returned as it is, so a
 * proposal that was already made is never put to them and none of those
 * changes (Codex r2 on #5387, F3).
 *
 * 1. A model the shared detector reads that is NOT the proposed machine (Codex
 *    r1, F1). `modelMentions` only sees a token with a digit in it, so a
 *    product named in words alone ("SMC Flex") is invisible to it, and "… and
 *    an SMC Flex both faulted" read as one machine. The detector
 *    (model-token.ts) knows those names. One kind of its reading is not used:
 *    it lets a bare number after a comma, "and", "or" or a slash inherit the
 *    family before it, so a manual titled "PowerFlex 523 and 525" covers a
 *    525. In a technician's message that shape is usually a rating or a count
 *    ("Micro820 2080-LC20-20QBB, 24 VDC"), so an inherited number is left to
 *    check 2.
 */
function namesAnotherRecognizedModel(text: string, model: string): boolean {
  const chosen = canonicalModel(model);
  const mentions = modelMentionsInText(text);
  return [...modelIdentitiesInText(text)].some((id) => {
    if (sameMachine(id, model, chosen)) return false;
    const own = mentions.filter((m) => m.id === id);
    const inherited = own.length > 0 && own.every((m) => /^\d+$/.test(text.slice(m.start, m.end)));
    return !inherited;
  });
}

/**
 * 2. A sibling written as a bare number, anywhere in the message ("… and 850",
 *    "850 and …", "(Micro820) and the 850" beside a Micro820). The family table
 *    (FAMILY_ROOTS) decides which numbers are siblings; where the number sits
 *    and the words around it are not read, so a rating or a count with a
 *    sibling's number ("850 mA") also gives no card. The family's own number
 *    and its series number ("800 series") are not siblings, and neither is the
 *    fraction of a decimal ("12.850").
 */
function namesASiblingByNumber(message: string, model: string): boolean {
  const chosen = canonicalModel(model);
  for (const id of modelIdentitiesInText(message)) {
    if (!sameMachine(id, model, chosen)) continue;
    const family = FAMILY_ROOTS.find(([, members]) => members.test(id));
    if (!family) continue;
    const stem = id.replace(/\d+$/, "");
    for (const n of message.matchAll(/(?<![.\d])\d+/g)) {
      const sibling = stem + n[0];
      if (sibling !== id && sibling !== family[0] && family[1].test(sibling)) return true;
    }
  }
  return false;
}

/**
 * 3. A second known maker, wherever it is named and whatever follows it
 *    ("Siemens 2200 and Schneider Electric TeSys K CA3KN22BD"). Two spellings
 *    of one library name ("Allen-Bradley", "Rockwell Automation") are one maker.
 */
function namesAnotherMaker(message: string, manufacturer: string, corpus: readonly string[]): boolean {
  const libraryNames = (text: string): string[] =>
    corpus.filter((name) => [name, ...manufacturerSearchNames(name)].some((sp) => sp.toLowerCase() === text.toLowerCase()));
  const own = new Set(libraryNames(manufacturer));
  return manufacturerMentions(message, corpus).some((m) => !libraryNames(m.text).some((name) => own.has(name)));
}

/**
 * A word, then the I/O word, standing together in the sentence: a space, a
 * hyphen or a line break between them ("POINT I/O", "Flex-I/O"), never a
 * comma. One sub-family word of those lines may sit between ("POINT Guard
 * I/O", "Compact 5000 I/O"). The I/O word may be plural; "IO-Link" is another
 * word. Which first words make a product line is the shared vocabulary's
 * answer (equipment-type.ts), not this pattern's.
 */
const WORD_THEN_IO_RE = /(?<![\w-])([a-z]+)(?:[\s-]+(?:guard|ex|5000))?[\s-]*(i\/?o)(?:['’]?s)?(?![\w/-])/giu;
function namesAnIoLine(message: string): boolean {
  for (const [, word, io] of message.matchAll(WORD_THEN_IO_RE)) {
    if (GENERIC_TECH_WORDS.has(word.toUpperCase()) && inferEquipmentType({ modelNumber: `${word} ${io}` }) === "I/O") return true;
  }
  return false;
}

/**
 * 4. A second product line named in words, with no number after it: a series
 *    or range word the closed lists above hold ("… and the Altivar", "… and
 *    TeSys D"), or a word the shared equipment vocabulary (equipment-type.ts)
 *    reads as a product line ("… and a PowerFlex"), the same vocabulary the
 *    mention scan asks about a word followed by a number. A technology or
 *    device word ("drive", "PLC", "servo") is not a product line. A range name
 *    directly before the proposed model is the machine's own; named again
 *    without it, it gives no card. An I/O line the vocabulary names in two
 *    words ("POINT I/O", "FLEX I/O", "Compact I/O") is read as the pair: each
 *    word alone is an everyday one. Other two-word entries of the vocabulary
 *    ("servo motor", "load cell") are device words, not product lines.
 */
function namesAnotherProductLine(message: string, model: string): boolean {
  if (namesAnIoLine(message)) return true;
  const chosen = canonicalModel(model);
  const tokens = message
    .split(/[\s,;]+/)
    .map((t) => cleanToken(t.replace(/^[("'‘“[]+/u, "")))
    .filter(Boolean);
  return tokens.some((t, i) => {
    const upper = t.toUpperCase();
    if (RANGE_WORDS.has(upper)) {
      const after = RANGE_MEMBER_RE.test(tokens[i + 1] ?? "") ? tokens[i + 2] : tokens[i + 1];
      return !after || !sameMachine(after, model, chosen);
    }
    if (SERIES_WORDS.has(upper)) return true;
    if (/\d/.test(t) || GENERIC_TECH_WORDS.has(upper) || GENERIC_DEVICE_WORDS.has(upper)) return false;
    return inferEquipmentType({ modelNumber: t }) !== "Other";
  });
}

/**
 * 5. A joining word anywhere in the message: "and", "or", "plus", "versus",
 *    "vs", or an ampersand standing alone. What it joins is not read, so a
 *    second machine no list names ("… and a GuardLogix") gives no new card,
 *    and neither does one machine described with a joining word ("… faulted
 *    and won't reset"). Both are main's behaviour. A word that only contains
 *    one ("standby", "operator") and a name written with an ampersand ("R&D")
 *    are not joining words. A second machine named with no joining word
 *    ("… will not talk to the GuardLogix") is not seen by this check.
 */
const JOINING_WORD_RE = /(?<![\w-])(?:and|or|plus|versus|vs)(?![\w-])|(?<=\s)&(?=\s)/iu;
function joinsTwoThings(message: string): boolean {
  return JOINING_WORD_RE.test(message);
}

/**
 * The one (manufacturer, model) the message names, or null. `newRules: false`
 * reads it without the range-name rule and without the family pairing.
 */
function readProposal(message: string, knownManufacturers: readonly string[], newRules: boolean): IdentityProposal | null {
  const candidates = new Map<string, IdentityProposal>();
  for (const mention of manufacturerMentions(message, knownManufacturers)) {
    const model = modelAfterManufacturer(message.slice(mention.index), mention.text, newRules);
    if (!model) continue;
    // A maker's own fault code is never that maker's machine ("Siemens F30011
    // fault" proposed F30011 — #4095 gap 3). Tightening only: on both readings.
    if (isMakerFaultCode(model, mention.text)) continue;
    candidates.set(`${norm(mention.text)}|${canonicalModel(model)}`, { manufacturer: mention.text, model });
  }
  if (candidates.size !== 1) return null;
  const only = [...candidates.values()][0];
  const chosen = canonicalModel(only.model);
  // ...nor a second machine next to the chosen one ("Siemens G120 fault
  // F30011"). Dropped only on the reading that runs the second-machine checks.
  const mentions = modelMentions(message, only.model).filter((m) => !(newRules && isMakerFaultCode(m, only.manufacturer)));
  if (mentions.every((m) => sameMachine(m, only.model, chosen))) return only;
  const family = newRules ? familyNamedWithItsCatalogNumber(only.manufacturer, mentions) : null;
  return family ? { manufacturer: only.manufacturer, model: family } : null;
}

/**
 * Propose a machine from the technician's free text, or null. Never throws.
 * `knownManufacturers` is the shared library's manufacturer list. Proposes ONLY
 * when exactly one (manufacturer, model) pair is named and every model mention
 * in the message is that same model — a comparison or a second machine, in any
 * order or spelling, yields nothing (Codex #4120 F1/F2), while repeating the
 * chosen model, or an alias of it, still proposes (r4 F9).
 */
export function proposeIdentityFromText(
  message: string,
  knownManufacturers: readonly string[],
): IdentityProposal | null {
  try {
    message = withoutLabelValues(message);
    if (resolveModelFromObservationText(message).ambiguous) return null;
    // The reading without the range-name rule and the family pairing. A card it
    // gives is returned untouched: the new rules and their checks never change it.
    const already = readProposal(message, knownManufacturers, false);
    if (already) return already;
    const proposal = readProposal(message, knownManufacturers, true);
    if (!proposal) return null;
    if (isAnotherMakersListedNumber(proposal.manufacturer, proposal.model)) return null;
    const secondMachine =
      namesAnotherRecognizedModel(message, proposal.model) ||
      namesASiblingByNumber(message, proposal.model) ||
      namesAnotherMaker(message, proposal.manufacturer, knownManufacturers) ||
      namesAnotherProductLine(message, proposal.model) ||
      joinsTwoThings(message);
    return secondMachine ? null : proposal;
  } catch (err) {
    console.error("[identity-proposal] failed (no proposal):", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Does this message name no machine other than `part` (#4172 Codex r3 F5)? The
 * corpus-independent fallback reuses proposeIdentityFromText's multi-machine
 * rejection, so a comparison ("6ES7214-… and TP700") never yields a search for
 * one of them. Fail closed: any error means "not only this machine".
 */
export function namesOnlyThisMachine(message: string, part: string): boolean {
  try {
    const text = withoutLabelValues(message);
    if (resolveModelFromObservationText(text).ambiguous) return false;
    const chosen = canonicalModel(part);
    return modelMentions(text, part).every((m) => norm(m) === norm(part) || sameMachine(m, part, chosen));
  } catch {
    return false;
  }
}

/** A library model label that may stand alone as a typed machine name. */
function isStandaloneLabel(label: string): boolean {
  if (label.length < 3 || label.length > MAX_MODEL_CHARS) return false;
  if (!HAS_DIGIT.test(label) || !HAS_LETTER.test(label) || LONG_DIGIT_RUN.test(label)) return false;
  if (/:\/\/|^www\./i.test(label)) return false; // a URL stored as a model
  const tokens = label.split(/\s+/);
  // A fault-code-shaped label ("G120", "F004") is never matched on its own:
  // a typed fault code must never propose a machine.
  if (tokens.some((t) => FAULT_CODE_RE.test(t))) return false;
  if (tokens.length === 1) return isModelToken(label);
  // A multi-word label must itself read as a machine name, because it is
  // matched in any case: a real model token ("SMC-3 Soft Starter") or a family
  // word with its number ("PowerFlex 525", "CENTERLINE 2100"). Never a rating,
  // size or series the library happens to store as a model ("5 Ton",
  // "3/4 TON", "Series 602", "drives g vg 4 manual" — staging, 2026-11-25).
  if (tokens.some((t) => UNIT_WORD_RE.test(t) || /^tons?$/i.test(t))) return false;
  if (tokens.some((t) => isModelToken(t))) return true;
  const [first, second] = tokens;
  const familyWord = CAMEL_FAMILY_RE.test(first) || (ALLCAPS_CODE_RE.test(first) && !GENERIC_TECH_WORDS.has(first));
  return familyWord && isFamilyNumber(second);
}

/**
 * #4095 gap 1 (AI-panel battery, 2026-11-25): a blank chat that names a model
 * the shared library holds, but no maker — "What does PowerFlex 525 fault F004
 * mean?" — gets the same proposal card as one that names both. The maker comes
 * from the LIBRARY, never from the text, and only when the typed label is filed
 * under exactly one vendor group. Still propose-only: nothing binds, retrieval
 * on this turn is unchanged.
 *
 * Returns null (the corpus reader's rules stay in charge) whenever the message
 * names any library maker, names two different library models, names another
 * machine beside this one, or is ambiguous to the model parser. Pure; never throws.
 */
export function proposeFromLibraryModel(
  message: string,
  labels: readonly { manufacturer: string; model: string; rows: number }[],
  knownManufacturers: readonly string[],
): IdentityProposal | null {
  try {
    const text = withoutLabelValues(message);
    if (manufacturerMentions(text, knownManufacturers).length > 0) return null;
    if (resolveModelFromObservationText(text).ambiguous) return null;
    const hits: { label: string; index: number; end: number }[] = [];
    for (const label of new Set(labels.map((l) => l.model))) {
      if (!isStandaloneLabel(label)) continue;
      const pattern = label.split(/\s+/).map(escapeRegExp).join("\\s*");
      for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])`, "ig"))) {
        const index = m.index ?? 0;
        const end = index + m[0].length;
        const clash = hits.findIndex((h) => index < h.end && h.index < end);
        if (clash === -1) hits.push({ label, index, end });
        else if (end - index > hits[clash].end - hits[clash].index) hits[clash] = { label, index, end };
      }
    }
    if (hits.length === 0) return null;
    const key = canonicalModel(hits[0].label);
    if (hits.some((h) => canonicalModel(h.label) !== key)) return null;
    const filed = labels.filter((l) => canonicalModel(l.model) === key);
    const sameGroup = (a: string, b: string) => manufacturerInGroup(a, b) || manufacturerInGroup(b, a);
    if (!filed.every((l) => sameGroup(l.manufacturer, filed[0].manufacturer))) return null;
    const model = hits.reduce((a, b) => (b.end - b.index > a.end - a.index ? b : a)).label;
    if (!namesOnlyThisMachine(text, model)) return null;
    // The same second-machine rules as proposeIdentityFromText: a product line
    // or a joining word ("PowerFlex 525 vs Yaskawa V1000", "… and a GuardLogix").
    // Read on the text WITHOUT the matched label, so the label's own family
    // word ("PowerFlex") is not counted as another product line.
    let rest = text;
    for (const h of [...hits].sort((a, b) => b.index - a.index)) {
      rest = rest.slice(0, h.index) + " ".repeat(h.end - h.index) + rest.slice(h.end);
    }
    if (namesAnotherProductLine(rest, model) || joinsTwoThings(rest)) return null;
    const manufacturer = filed.reduce((a, b) => (b.rows > a.rows ? b : a)).manufacturer;
    return { manufacturer, model };
  } catch (err) {
    console.error("[identity-proposal] library-model proposal failed (no proposal):", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Appended to the GENERAL system prompt only when a proposal is made, so an
 * unconfirmed machine is never answered as if its manual were loaded.
 *
 * `acquisitionStatus` (#4160 S6, PRD R16-lite): when a candidate-basis
 * background search is already running or finished for this SAME proposed
 * identity, its honest status line (acquisitionDeclineText, basis
 * "candidate") is appended as a verbatim-relay instruction — the chat reply
 * says what is happening in plain words without a new SSE frame or any
 * client/presentation change. Omitted (default) → unchanged directive.
 */
export function unconfirmedMachineDirective(p: IdentityProposal, acquisitionStatus?: string | null): string {
  const name = `${p.manufacturer} ${p.model}`;
  const base =
    `\n\nUNCONFIRMED MACHINE — the technician named the ${name}, but it is NOT confirmed and none of its manuals are loaded. ` +
    `Do NOT state its ratings, specifications, settings, part numbers, wiring, fault meanings, or any reset, firmware or ` +
    `service procedure as fact. Answer only what is true in general, and say that once they confirm the ${name} you ` +
    `will look up its manual and show them the page.`;
  if (!acquisitionStatus) return base;
  // Both typed and nameplate identities can already have a lookup in flight.
  // Relay its actual status without inferring the source of the identity.
  return (
    `\n\nUNCONFIRMED MACHINE — the lookup is for the ${name}. This answer did not use its manual. ` +
    `Do NOT state its ratings, specifications, settings, part numbers, wiring, fault meanings, or any reset, firmware or ` +
    `service procedure as fact. Answer only what is true in general, and tell the technician, in your own words, this: "${acquisitionStatus}"`
  );
}
