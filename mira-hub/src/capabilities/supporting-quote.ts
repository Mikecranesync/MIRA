/**
 * Answer-aware citation quotes (#4315, design rev 4 §12; value usability rev 5 §14).
 *
 * A citation `[n]` names a (document, page), and every retrieved chunk of that page
 * reaches the model labelled `[n]` (#1912). The persisted quote used to come from the
 * page's FIRST chunk, windowed by QUESTION words — so a numeric answer ("1.76–2.16 N·m
 * [2]") could ship a proof quote that does not contain the value (staging turn
 * ca12abb8: the value chunk was retrieved, the Fuses/Wiring chunk was quoted).
 *
 * Here every numeric value in the ANSWER is assigned to the nearest citation marker in
 * its region (sentence / whole table row / list item). A citation's quote is the window,
 * across ALL model-visible chunks of its page, holding the most of ITS values, matched on
 * number AND unit. Nothing matches ⇒ the citation keeps today's quote untouched.
 * Deterministic and zero-token: no model call.
 */
import { claimIdentifiers } from "@/lib/quote-window";
import { citationSourceKey } from "./citation-source-key";
import { modelVisibleChunks } from "./context-selection";
import { hasNegation } from "./manual-applicability";
import { extractManualSafetyStatement } from "./manual-safety-statement";
import { diagnosticFaultCodes, diagnosticLampConditions, diagnosticLampStates, diagnosticProsePassages, diagnosticRowScope, lampStateQuestion, printsLampHeader, proseLampStatements, sameLedState, tableContinuation } from "./table-rows";
import { startsWithSafetyMarker } from "./manual-safety-statement";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Root } from "mdast";

/** manual-rag.ts MAX_CONTENT_CHARS: the prefix of each chunk the model actually sees. */
export const MODEL_VISIBLE_CHARS = 1200;
const SPAN = 240; // relevantQuoteWindow's default span
const MAX_MARKER_DISTANCE = 300;

// Design rev 5 (#4315 §14): a value is usable only when EVERY part of it is recognized. Its
// unit must be in this closed table. Symbols are matched exactly as written — case carries
// meaning (mW ≠ MW, mΩ ≠ MΩ, N·m ≠ nm) — and only unambiguous case variants are listed. A
// spelled-out name matches in any case. An unknown unit, or no unit, makes a value unusable.
// Maps, not object literals: a lookup must never reach an inherited property ("constructor").
const UNIT_SYMBOLS = new Map<string, string>(Object.entries({
  V: "V", v: "V", mV: "mV", kV: "kV", KV: "kV", MV: "MV", Vrms: "Vrms", VRMS: "Vrms",
  VAC: "VAC", Vac: "VAC", "V AC": "VAC", "V ac": "VAC", VDC: "VDC", Vdc: "VDC", "V DC": "VDC", "V dc": "VDC",
  // Arms = amps rms = amps for an AC rating (#5450: GS10 p.394 prints "VT Rated Current (Arms)"); Vrms stays its own
  // symbol as before — not changed here.
  A: "A", Arms: "A", ARMS: "A", mA: "mA", kA: "kA", W: "W", mW: "mW", kW: "kW", KW: "kW", kw: "kW", MW: "MW",
  VA: "VA", kVA: "kVA", KVA: "kVA", kva: "kVA", Hz: "Hz", hz: "Hz", HZ: "Hz", kHz: "kHz", KHz: "kHz", khz: "kHz", MHz: "MHz",
  rpm: "rpm", RPM: "rpm", "°C": "°C", "ºC": "°C", "℃": "°C", "°F": "°F", "ºF": "°F", "℉": "°F", "%": "%",
  "Ω": "Ω", "kΩ": "kΩ", "MΩ": "MΩ", "mΩ": "mΩ", "N·m": "N·m", "N-m": "N·m", Nm: "N·m", "N m": "N·m",
  "lb·in": "lb·in", "lb-in": "lb·in", "lb·ft": "lb·ft", "lb-ft": "lb·ft",
  mm: "mm", cm: "cm", m: "m", km: "km", in: "in", ft: "ft", mm2: "mm²", m2: "m²", AWG: "AWG", awg: "AWG",
  s: "s", ms: "ms", "µs": "µs", min: "min", h: "h", Pa: "Pa", kPa: "kPa", MPa: "MPa", bar: "bar",
  psi: "psi", PSI: "psi", hp: "hp", HP: "hp",
}));
const UNIT_NAMES = new Map<string, string>(Object.entries({
  volt: "V", volts: "V", amp: "A", amps: "A", ampere: "A", amperes: "A", watt: "W", watts: "W",
  kilowatt: "kW", kilowatts: "kW", hertz: "Hz", second: "s", seconds: "s", sec: "s", secs: "s",
  minute: "min", minutes: "min", mins: "min", hour: "h", hours: "h", hr: "h", hrs: "h", percent: "%",
  ohm: "Ω", ohms: "Ω", millimeter: "mm", millimeters: "mm", millimetre: "mm", millimetres: "mm", inch: "in", inches: "in",
}));
/** The table unit a token names, or null. `N · m` and `lb - in` close up before lookup. */
export function tableUnit(token: string): string | null {
  const k = token.replace(/\s*([·-])\s*/g, "$1").replace(/\s+/g, " ");
  return UNIT_SYMBOLS.get(k) ?? UNIT_NAMES.get(k.toLowerCase()) ?? null;
}
// Words that follow a number without being its unit ("525 is", "12 and 13", "12 per shift").
// Any OTHER word after a number is taken as its unit, so an explicit unit outside the table
// ("12 furlongs") is captured — and is unusable — rather than silently dropped.
const STOPWORDS =
  "and|or|nor|to|of|at|the|for|is|are|was|were|be|on|per|with|from|by|as|if|not|it|its|this|that|than|then|when|while|each|every|between|into|over|under|after|before|so|but|also|only|plus";
const UNKNOWN_UNIT = `(?!(?:${STOPWORDS})(?![\\p{L}\\d]))[\\p{L}°µ][\\p{L}\\d]*`;
const UNIT_SRC =
  "n[ \\t]*[·\\-]?[ \\t]*m|lb[ \\t]*[·\\-]?[ \\t]*(?:in|ft)|v[ \\t]*(?:ac|dc)|v|ma|a|khz|hz|kw|hp|kva|°c|°f|℃|℉|%|mm2|mm|in|awg|ms|s|rpm|bar|psi|ohms?|ω";
// A number is digits with at most one dot decimal. A comma never joins a number: "1,000",
// "1,76", "0,125" and "12,3456" each read as a thousands group in one locale and a decimal in
// another, so their pieces are fragments — unusable (Codex r6 F10/F11).
const NUM = "\\d+(?:\\.\\d+)?";
// A letter, digit, dot, slash or exponent sign right before the number (F004, v1.2, 1/2, m^2,
// ×10), a letter-hyphen code (A-20), or a letter/digit right after it (10x) means it is not a
// value of its own. Each number may
// carry a minus sign, also across spacing or markup ("- 20", "-**20**"): -20 °C is not
// 20 °C, and a range keeps both endpoint signs (-20 to -10). A ± tolerance or a comparator
// is part of the unit, so "±0.5 mm" only ever matches "±0.5 mm" and "<40 °C" only "<40 °C".
// A value, its range and its unit sit on ONE line: "Step 12" above "A. Remove…" is not 12 A.
const VALUE_RE = new RegExp(
  `(?<![\\p{L}\\d./^×])((?:[±≤≥]|[<>]=?)[ \\t]*)?(-[ \\t]*)?(?<!\\p{L}-)(${NUM})(?:[ \\t]*(?:-|…|\\.\\.\\.|to)[ \\t]*(-[ \\t]*)?(${NUM}))?(?:[ \\t]*(${UNIT_SRC}|${UNKNOWN_UNIT}))?(?![\\p{L}\\d])`,
  "giu",
);
// What follows a value must not continue the quantity. A "/" (A/mm², 12 V/24 V, 1/2 in), "^",
// "×", "±" (12 V ±5%), an AC/DC mark ("~", "⎓", "="), a superscript or subscript, "·" (kW·h), a joined
// "-word" (V-DC, 400 V-class), any punctuation then a digit (1.2.3, 10,20, 12:30), or a waveform qualifier
// (12 volts DC, 12 V rms, 12 V (AC)) makes the value unusable. The qualifier set is closed:
// ac, dc, a.c., d.c., rms, r.m.s., peak, pk, pk-pk, p-p, pp, avg.
const INCOMPLETE_TAIL =
  /^(?:[ \t]*[/^×±~⎓=·⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻₀₁₂₃₄₅₆₇₈₉]|[-.,]\p{L}|[^\s\p{L}\d]\d|[ \t]*[-(]?[ \t]*(?:ac|dc|a\.c\.|d\.c\.|rms|r\.m\.s\.|peak|pk-pk|pk|p-p|pp|avg)(?![\p{L}\d]))/u;
// "1.000" / "2.500" is a thousands group in one locale and three decimals in another: unusable.
// A leading zero ("0.125") can only be a decimal.
const AMBIGUOUS_GROUP = /^[1-9]\d{0,2}\.\d{3}$/;

/** Does the text after a value continue its quantity? `tail` is lowercase-normalized,
 *  `tailKeep` the same text with case kept (unit symbols are case-sensitive). */
function continues(tail: string, tailKeep: string): boolean {
  if (INCOMPLETE_TAIL.test(tail)) return true;
  // A second table unit after a space (12 kW h, 12 m s⁻¹). "in" is the one table word that is
  // overwhelmingly the English preposition ("24 V in the cabinet"), so it never continues.
  const word = /^[ \t]+([\p{L}°µΩ%℃℉][\p{L}\d·]*)/u.exec(tailKeep)?.[1];
  return word !== undefined && word !== "in" && tableUnit(word) !== null;
}

/** The next `max` characters from `from`, each run of spaces/tabs collapsed to one space: a run
 *  of any length can neither hide what follows it nor cost backtracking. Linear in the run. */
function tailAt(s: string, from: number, max = 64): string {
  let out = "";
  for (let i = from; i < s.length && out.length < max; i++) {
    const ch = s[i] === "\t" ? " " : s[i];
    if (ch === " " && out.endsWith(" ")) continue;
    out += ch;
  }
  return out;
}

/** Split original GFM cells: an odd backslash run escapes a pipe, an even
 * run does not. Inline normalization must never invent delimiters. */
function originalTableCells(row: string, trimOuter = true): string[] {
  const text = trimOuter ? row.trim() : row;
  const cells: string[] = [];
  let cell = "";
  let slashes = 0;
  for (const char of text) {
    if (char === "|" && slashes % 2 === 0) {
      cells.push(cell);
      cell = "";
    } else cell += char;
    slashes = char === "\\" ? slashes + 1 : 0;
  }
  cells.push(cell);
  if (trimOuter && cells[0] === "") cells.shift();
  if (trimOuter && cells.at(-1) === "") cells.pop();
  return cells;
}

/** Left boundary: is the value at `start` a later piece of one number? It is when a digit
 *  precedes it across same-line spaces/tabs (1 000), a number-joining mark with or without
 *  spaces around it (1,000 / 1 ,000 / 1,**234** / 1:30 / 12 / 24 / 12'6), or any other mark
 *  glued with no space on either side. Brackets, table pipes and a sentence's ". " are not
 *  joins, so "mm2 (10 AWG)", "| 5 | 3.09 N·m" and "Step 1. 12 V" stay separate values. The
 *  leading piece is unitless or followed by a joint, so it is unusable too. */
function laterPieceOfNumber(n: string, start: number, original: string, tableCells: ReadonlyArray<readonly [number, number]>, tables: ReadonlyArray<readonly [number, number]>, htmlBlockRows: ReadonlySet<number>, sourceRows: readonly string[], sourceOffsets: readonly number[]): boolean {
  // A GFM row may have ignored extra cells, regardless of its leading pipe.
  // Quantities inside the table must belong to a cell the parser actually kept.
  if (tables.some(([from, to]) => start >= from && start < to)
    && !tableCells.some(([from, to]) => start >= from && start < to)) return true;
  const isWs = (i: number) => n[i] === " " || n[i] === "\t";
  // #4320: screen the WHOLE match, not only its digits. ≈/~ remain the existing
  // approximation decoration; scan opening quotes/brackets too, across inline markup.
  let boundary = start;
  let enclosed = false;
  let cellBoundary = false;
  while (boundary > 0) {
    let at = boundary - 1;
    while (at >= 0 && isWs(at)) at--;
    if (at < 0 || !/[≈~"'“‘([{|]/u.test(n[at])) break;
    enclosed ||= /[([{|]/u.test(n[at]);
    cellBoundary ||= n[at] === "|";
    boundary = at;
  }
  const priorCellUnit = cellBoundary && /\d[ \t]*[%℃℉][ \t]*$/u.test(n.slice(0, boundary))
    && tables.some(([from, to]) => start >= from && start < to)
    && tableCells.some(([from, to]) => start >= from && start < to);
  const left = n[boundary - 1] ?? "";
  if (left && !priorCellUnit && !/[\s([{|,;:]/u.test(left) && !(enclosed && /\p{L}/u.test(left)) && !(cellBoundary && /\d/u.test(left))) return true;
  let before = boundary;
  while (before > 0 && isWs(before - 1)) before--;
  // Formatting can separate an exponent marker from its signed exponent.
  if (/\d[ \t]*e$/u.test(n.slice(0, before))) return true;
  // Only an original bullet at an indented line start is layout. Markdown +
  // allows at most three leading spaces; code-block indentation is not a list. Normalization
  // merges • with multiplication dots, so the normalized mark is insufficient.
  const listMark = before > 0 && /[•+]/u.test(original[before - 1])
    && /^[\t\p{Zs}]*$/u.test(original.slice(Math.max(original.lastIndexOf("\n", before - 1), original.lastIndexOf("\r", before - 1)) + 1, before - 1))
    && /[\t\p{Zs}]/u.test(original[before] ?? "")
    && (original[before - 1] !== "+" || /^ {0,3}$/u.test(original.slice(Math.max(original.lastIndexOf("\n", before - 1), original.lastIndexOf("\r", before - 1)) + 1, before - 1)));
  const headingMark = before > 0 && original[before - 1] === "#"
    && /^ {0,3}#{1,6}$/.test(original.slice(Math.max(original.lastIndexOf("\n", before - 1), original.lastIndexOf("\r", before - 1)) + 1, before))
    && /[ \t]/.test(original[before] ?? "");
  // Markdown normalizes to spaces: ≠ **0** / 1e+**3** must not lose a mark.
  if (before < boundary && before > 0 && !listMark && !headingMark && !priorCellUnit && /[^\s\p{L}\d()[\]{}|.,;:]/u.test(n[before - 1])) return true;
  // A preceding numeric coefficient is only a separate cell in a real row.
  // Otherwise −2|20 V| is an expression, not a supported plain 20 V quantity.
  // Retain compact rows such as |5|12 V| and the unscaled |12 V| control.
  if (cellBoundary) {
    const lineStart = Math.max(n.lastIndexOf("\n", boundary - 1), n.lastIndexOf("\r", boundary - 1)) + 1;
    const linePrefix = n.slice(lineStart, boundary);
    if (/\d[ \t]*$/u.test(linePrefix) && !/^[ \t]*\|/u.test(linePrefix)) {
      // GFM also permits tables without outer pipes. Require a contiguous
      // matching header/alignment block, not merely a bar in nearby prose.
      // GFM body rows may have fewer or extra cells; extra cells are ignored.
      const priorCells = originalTableCells(original.slice(lineStart, boundary), false).map(cell => normalize(cell));
      // Keep ambiguous signed prose coefficients conservative while allowing
      // ordinary text or hyphenated model cells (Frame 5, Model A-20).
      if (/\p{L}[^|]*[ \t][+-][ \t]*\d+(?:\.\d*)?[ \t]*$/u.test(priorCells.at(-1) ?? "")) return true;
      const valueCell = originalTableCells(original.slice(lineStart, start), false).length - 1;
      if (valueCell < 1) return true;
      const startsBlock = /^(?: {4}|\t)|^[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:[*+-]|\d+[.)])[ \t]+|<(?:[!?]|\/?[A-Za-z])|\[[^\]]+\]:)|^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/;
      const table = tables.find(([from, to]) => start >= from && start < to);
      const inCell = tableCells.some(([from, to]) => start >= from && start < to);
      if (!table || !inCell) return true;
      // Data-cell positions begin after the parsed quote/list prefix. Inspect
      // block syntax relative to that container, not physical indentation.
      const contentStart = (from: number, to: number) => tableCells.find(([cellFrom]) => cellFrom >= from && cellFrom < to)?.[0] ?? from;
      if (startsBlock.test(original.slice(contentStart(lineStart, start), boundary))) return true;
      // Normalization blanks inline markers, including code-fence backticks.
      // Block syntax must be checked against the same-length original text.
      const currentRow = sourceOffsets.indexOf(lineStart);
      const headerRow = sourceOffsets.findIndex((from, index) => table[0] >= from
        && (index + 1 === sourceOffsets.length || table[0] < sourceOffsets[index + 1]));
      if (currentRow < 0 || headerRow < 0) return true;
      // Include the header/delimiter even when the quantity is in a header.
      const originalRows = sourceRows.slice(0, Math.max(currentRow, headerRow + 2));
      // A delimiter/header pair is only layout outside enclosing literal
      // blocks. Scan original lines forward before the backward table search;
      // otherwise a nearer delimiter hides its opening fence or HTML block.
      const blockedRows: boolean[] = [];
      const lazyListRows: boolean[] = [];
      let fence: { mark: string; width: number; indent: number } | null = null;
      let htmlEnd: RegExp | null = null;
      let htmlUntilBlank = false;
      let htmlIndent = 0;
      const listIndents: number[] = [];
      let listParagraph = false;
      for (const [rowIndex, row] of originalRows.entries()) {
        const leading = /^[ \t]*/.exec(row)?.[0] ?? "";
        const leadingIndent = [...leading].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, 0);
        // A literal block cannot outlive its list container. Blank lines may
        // remain inside it; a nonblank outdent is reprocessed in its new scope.
        if (row.trim() && (fence && leadingIndent < fence.indent
          || (htmlEnd || htmlUntilBlank) && leadingIndent < htmlIndent)) {
          fence = null;
          htmlEnd = null;
          htmlUntilBlank = false;
          listParagraph = false;
        }
        if (fence) {
          blockedRows.push(true);
          const close = /^([ \t]*)(`+|~+)[ \t]*$/.exec(row);
          const indent = [...(close?.[1] ?? "")].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, 0);
          if (close && indent >= fence.indent && indent <= fence.indent + 3
            && close[2][0] === fence.mark && close[2].length >= fence.width) fence = null;
          continue;
        }
        if (htmlEnd) {
          blockedRows.push(true);
          if (htmlEnd.test(row)) htmlEnd = null;
          continue;
        }
        if (htmlUntilBlank) {
          blockedRows.push(true);
          if (!row.trim()) htmlUntilBlank = false;
          continue;
        }
        // List context survives indented continuation lines and blank lines.
        // Lazy paragraph prose may be outdented, but cannot introduce a literal
        // block; new block syntax or an outdent after a block ends its container.
        lazyListRows[blockedRows.length] = listParagraph && listIndents.length > 0
          && leadingIndent < (listIndents.at(-1) ?? 0);
        if (!row.trim()) listParagraph = false;
        else if (!listParagraph || startsBlock.test(row)) {
          while (listIndents.length && (listIndents.at(-1) ?? 0) > leadingIndent) listIndents.pop();
        }
        const inheritedIndent = leadingIndent >= (listIndents.at(-1) ?? 0) ? listIndents.at(-1) ?? 0 : 0;
        const relativeRow = " ".repeat(leadingIndent - inheritedIndent) + row.slice(leading.length);
        const alignmentCells = originalTableCells(relativeRow);
        const alignmentRow = alignmentCells.length > 1 && alignmentCells.every(cell => /^[ \t]*:?-+:?[ \t]*$/.test(cell));
        let container = alignmentRow ? "" : /^(?: {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]+|$))+/.exec(relativeRow)?.[0] ?? "";
        for (const marker of container.matchAll(/ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]+|$)/g)) {
          const prefix = container.slice(0, marker.index + marker[0].length);
          const rawEnd = [...prefix].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, inheritedIndent);
          const markerEnd = [...prefix.replace(/[ \t]+$/, "")].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, inheritedIndent);
          const padding = rawEnd - markerEnd;
          // CommonMark: empty items and padding over four columns use one
          // content column. Excess padding remains content, not a nested list.
          const emptyItem = !relativeRow.slice(prefix.length).trim();
          listIndents.push(markerEnd + (emptyItem || padding === 0 || padding > 4 ? 1 : padding));
          if (padding > 4) { container = prefix; break; }
        }
        const containerIndent = container ? listIndents.at(-1) ?? inheritedIndent : inheritedIndent;
        const rawContainerEnd = [...container].reduce((column, char) => char === "\t" ? column + 4 - column % 4 : column + 1, inheritedIndent);
        const blockRow = " ".repeat(Math.max(0, rawContainerEnd - containerIndent)) + relativeRow.slice(container.length);
        const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(blockRow);
        if (open && (open[1][0] !== "`" || !open[2].includes("`"))) {
          fence = { mark: open[1][0], width: open[1].length, indent: containerIndent };
          listParagraph = false;
          blockedRows.push(true);
          continue;
        }
        const html = /^ {0,3}</.test(blockRow);
        if (html) {
          if (/^ {0,3}<!--/.test(blockRow)) htmlEnd = /-->/;
          else if (/^ {0,3}<\?/.test(blockRow)) htmlEnd = /\?>/;
          else if (/^ {0,3}<!\[CDATA\[/.test(blockRow)) htmlEnd = /\]\]>/;
          else if (/^ {0,3}<![A-Za-z]/.test(blockRow)) htmlEnd = />/;
          else {
            const rawTag = /^ {0,3}<(pre|script|style|textarea)(?:[ \t>]|$)/i.exec(blockRow);
            if (rawTag) htmlEnd = /<\/(?:pre|script|style|textarea)[ \t]*>/i;
            // CommonMark HTML block types 6/7. A URI autolink or inline tag
            // followed by text is not a block extending to the next blank.
            else if (/^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/>|$)/i.test(blockRow)
              || (htmlBlockRows.has(rowIndex) || listIndents.length > 0 && !listParagraph)
                && /^ {0,3}(?:<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>|<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>)[ \t]*$/.test(blockRow)) htmlUntilBlank = true;
          }
          if (htmlEnd || htmlUntilBlank) {
            htmlIndent = containerIndent;
            listParagraph = false;
            blockedRows.push(true);
            if (htmlEnd?.test(row)) htmlEnd = null;
            continue;
          }
        }
        listParagraph = listIndents.length > 0 && Boolean(blockRow.trim()) && !startsBlock.test(blockRow);
        blockedRows.push(/^(?: {4}|\t)/.test(blockRow));
      }
      // Table membership comes from the SAME GFM parser as the notebook UI,
      // with ORIGINAL offsets. Keep conservative source-literal exclusions:
      // empty-list padding differs between parser implementations, so renderer
      // membership alone must not loosen an existing literal-block refusal.
      if (blockedRows[headerRow] || blockedRows[headerRow + 1] || lazyListRows[headerRow]) return true;
      // An over-indented delimiter must not complete a lazy header. The
      // renderer admits this in some list contexts; retain the source refusal.
      const columns = (row: string) => [...(/^[ \t]*/.exec(row)?.[0] ?? "")]
        .reduce((n, ch) => ch === "\t" ? n + 4 - n % 4 : n + 1, 0);
      if (columns(originalRows[headerRow + 1] ?? "") - columns(originalRows[headerRow] ?? "") >= 4) return true;
      // Preserve conservative interruption handling inside table bodies.
      for (let index = headerRow + 2; index < currentRow; index++) {
        const row = originalRows[index];
        const bodyOffset = sourceOffsets[index];
        if (startsBlock.test(row.slice(contentStart(bodyOffset, bodyOffset + row.length) - bodyOffset))) return true;
      }
    }
    return false;
  }
  let k = start;
  while (k > 0 && isWs(k - 1)) k--;
  const spaced = k < start;
  if (k > 0 && /[,:'’/×^]/.test(n[k - 1])) {
    k--;
    while (k > 0 && isWs(k - 1)) k--;
  } else if (k > 0 && !spaced && /[^\s\p{L}\d]/u.test(n[k - 1]) && !isWs(k - 2)) {
    k--;
  }
  return k < start && /\d/.test(n[k - 1] ?? "");
}

/** Same-length normalization: matching runs on this; quotes are cut from the original text.
 *  `keepCase` keeps letter case, for unit lookup. */
export function normalize(s: string, keepCase = false): string {
  const chars = [...s];
  return chars
    .map((ch, i) => {
      if ("·•⋅∙・‧".includes(ch)) return "·";
      if ("–—‑‒−".includes(ch)) return "-"; // incl. U+2212 MINUS SIGN
      if ("*_`".includes(ch)) return " "; // inline markdown never separates a number from its unit
      if (ch === "²") return /\p{L}/u.test(chars[i - 1] ?? "") ? "2" : ch; // mm² is mm2; 10² stays a power
      if (ch === "\u03bc") return "\u00b5"; // Greek mu is the micro sign
      if (ch === "\u2126" || ch === "\u03a9") return keepCase ? "\u03a9" : "\u03c9"; // OHM SIGN is Omega
      if (/\p{Zs}/u.test(ch)) return " "; // every Unicode space: NBSP, thin, narrow NBSP, hair, figure, ideographic…
      if (keepCase) return ch;
      const lower = ch.toLowerCase();
      return lower.length === ch.length ? lower : ch;
    })
    .join("");
}

/** The table unit, `raw:<token>` for a unit outside the table, or null for no unit. */
function canonUnit(u: string | undefined): string | null {
  if (!u) return null;
  return tableUnit(u) ?? `raw:${u}`;
}

/** "1.76" → 1.76 (the grammar admits only digits and one dot). */
function parseNum(raw: string): number {
  return Number(raw);
}

/** `complete`: nothing before or after continues the quantity. `usable`: complete AND its
 *  unit is in the table — only usable values ever support, or are supported. */
export type Value = {
  nums: number[];
  unit: string | null;
  start: number;
  end: number;
  text: string;
  complete: boolean;
  usable: boolean;
};

/** `side` matters for one case only: a sign spaced from its number at the start of a line. */
export function findValues(text: string, side: "answer" | "source"): Value[] {
  const out: Value[] = [];
  const tableCells: Array<readonly [number, number]> = [];
  const tables: Array<readonly [number, number]> = [];
  const htmlBlockRows = new Set<number>();
  // Preserve supported short alignment cells without moving original quotes.
  // Only alignment rows expand; source line/column positions map back below.
  const breaks = [...text.matchAll(/\r\n|\r|\n/g)];
  const sourceOffsets = [0, ...breaks.map(match => match.index! + match[0].length)];
  const sourceRows = sourceOffsets.map((from, index) => text.slice(from, breaks[index]?.index ?? text.length));
  const projectedRows = sourceRows.map(row => {
    const cells = originalTableCells(row);
    const alignment = cells.length > 1 && cells.every(cell => /^[ \t]*:?-+:?[ \t]*$/.test(cell));
    let projected = "";
    const offsets = [0];
    for (let index = 0; index < row.length;) {
      const run = alignment && row[index] === "-" ? /^-+/.exec(row.slice(index))?.[0] : undefined;
      if (run) {
        for (let char = 0; char < Math.max(3, run.length); char++) {
          projected += "-";
          offsets.push(index + Math.min(char + 1, run.length));
        }
        index += run.length;
      } else {
        projected += row[index++];
        offsets.push(index);
      }
    }
    return { text: projected, offsets };
  });
  const parserText = projectedRows.map(row => row.text).join("\n");
  const mapPoint = (point: NonNullable<Root["position"]>["start"]) => {
    const relative = projectedRows[point.line - 1]?.offsets[point.column - 1];
    return typeof relative === "number" ? sourceOffsets[point.line - 1] + relative : undefined;
  };
  if (text.includes("|")) ReactMarkdown({
    children: parserText,
    remarkPlugins: [remarkGfm, () => (tree: Root) => {
      // HTML nodes inside paragraphs are inline; type-7 block tags cannot
      // interrupt them. Reuse parser structure instead of guessing prose state.
      type MarkdownNode = { type: string; position?: Root["position"]; children?: MarkdownNode[] };
      const stack: Array<{ node: MarkdownNode; parent: string }> = [{ node: tree, parent: "" }];
      while (stack.length) {
        const { node, parent } = stack.pop()!;
        if (node.type === "html" && parent !== "paragraph" && node.position)
          htmlBlockRows.add(node.position.start.line - 1);
        for (const child of node.children ?? []) stack.push({ node: child, parent: node.type });
      }
    }],
    allowElement(node) {
      const start = node.position?.start;
      const end = node.position?.end;
      if (start && end) {
        const from = mapPoint(start);
        const to = mapPoint(end);
        if (from === undefined || to === undefined || from > to) return true;
        if (node.tagName === "td" || node.tagName === "th") tableCells.push([from, to]);
        if (node.tagName === "table") tables.push([from, to]);
      }
      return true;
    },
  });
  const n = normalize(text);
  const keep = normalize(text, true);
  for (const m of n.matchAll(VALUE_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    let sign: string | undefined = m[2];
    let complete = !continues(tailAt(n, end), tailAt(keep, end)) && !laterPieceOfNumber(n, start, text, tableCells, tables, htmlBlockRows, sourceRows, sourceOffsets);
    // Decided on the ORIGINAL text: a sign, then real whitespace, with only indentation before
    // it on its line. U+2212 is always a minus. In the answer, an ASCII "- " there is Markdown
    // list syntax — rendered as a bullet, so the number is unsigned. Anywhere else (source text,
    // or another dash in the answer) it is bullet-or-minus: ambiguous, so the value is unusable.
    const at = start + (m[1]?.length ?? 0);
    if (sign && /\s/.test(text[at + 1] ?? "") && text[at] !== "−" && /^[ \t]*$/.test(text.slice(Math.max(text.lastIndexOf("\n", start - 1), text.lastIndexOf("\r", start - 1)) + 1, start))) {
      if (side === "answer" && text[at] === "-") sign = undefined;
      else complete = false;
    }
    // The unit group ends the match, so its case-kept text is the match's last m[6].length chars.
    const unit = canonUnit(m[6] ? keep.slice(end - m[6].length, end) : undefined);
    const prefix = m[1]?.replace(/\s+/g, "").replace("<=", "≤").replace(">=", "≥");
    const parts = [
      { sign, raw: m[3] },
      { sign: m[4], raw: m[5] },
    ].filter((x): x is { sign: string | undefined; raw: string } => Boolean(x.raw));
    if (parts.some((x) => AMBIGUOUS_GROUP.test(x.raw))) complete = false;
    out.push({
      nums: parts.map((x) => (x.sign ? -1 : 1) * parseNum(x.raw)),
      unit: prefix ? `${prefix}${unit ?? ""}` : unit,
      start,
      end,
      text: text.slice(start, end),
      complete,
      usable: complete && unit !== null && !unit.startsWith("raw:"),
    });
  }
  return out;
}

const MARKER_RE = /\[(\d+)\]/g;

/** Regions: a whole table row; else sentences/list items within a line. A sentence end
 *  followed by a citation marker is not a boundary, so `… N·m. [2]` binds backward; nor is a
 *  period followed by a lowercase word (an abbreviation mid-sentence). */
function regions(answer: string): [number, number][] {
  const out: [number, number][] = [];
  for (const match of answer.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = match[1];
    const ls = match.index ?? 0;
    if (/^\s*\|?\s*:?-{3,}/.test(line)) continue; // table alignment row
    if (/^\s*\|.*\|\s*$/.test(line)) {
      out.push([ls, ls + line.length]); // the complete row is one region
      continue;
    }
    let s = ls;
    // A lowercase word after the period continues the sentence ("max. per frame", "i.e. the").
    for (const m of line.matchAll(/[.!?](?!\s*\[\d+\])\s+(?![\s\p{Ll}])/gu)) {
      const idx = m.index ?? 0;
      out.push([s, ls + idx + 1]);
      s = ls + idx + m[0].length;
    }
    out.push([s, ls + line.length]);
  }
  return out;
}

const PAGE_RE = /\b(?:p\.|pp\.|page|pages)\s*$/i;

/** The numeric values the answer assigns to each citation id (nearest marker in region). */
export function assignValues(answer: string, question: string): Map<string, Value[]> {
  const res = new Map<string, Value[]>();
  // "<word> <n>" pairs the QUESTION names ("powerflex 525"): a unitless match is the machine.
  const identity = new Set(
    [...normalize(question).matchAll(/([\p{L}][\p{L}-]*)[\s-]?(\d+)/gu)].map((m) => `${m[1]}|${m[2]}`),
  );
  const masked = answer.replace(MARKER_RE, (m) => " ".repeat(m.length)); // keep offsets
  // Parsed once over the whole answer, so "start of a line" means the real line, not a region.
  const values = findValues(masked, "answer");
  for (const [rs, re] of regions(answer)) {
    const groups: { ids: string[]; start: number; end: number }[] = [];
    for (const m of answer.slice(rs, re).matchAll(/(?:\[\d+\]\s*)+/g)) {
      const at = rs + (m.index ?? 0);
      groups.push({ ids: [...m[0].matchAll(MARKER_RE)].map((x) => x[1]), start: at, end: at + m[0].trimEnd().length });
    }
    if (groups.length === 0) continue;
    for (const v of values) {
      const vs = v.start;
      const ve = v.end;
      if (vs < rs || ve > re) continue;
      const before = normalize(masked.slice(Math.max(rs, vs - 24), vs));
      if (v.unit === null) {
        // A footnote marker "(1)". Any other unitless number is a claim, and an unusable one: a
        // bare 5 in "between 5 and 10 V" is a voltage read without its unit, never an ordinal.
        if (masked[vs - 1] === "(" && masked[ve] === ")" && v.nums.length === 1 && Number.isInteger(v.nums[0]) && v.nums[0] < 10) continue;
        if (PAGE_RE.test(before)) continue;
        if (/^\s*(?:[-*•]\s+)?$/.test(masked.slice(rs, vs)) && /^[.)]\s/.test(masked.slice(ve, ve + 2))) continue; // "12. "
      }
      // The machine the QUESTION names ("PowerFlex 525", "525 drive", "525-series") is identity,
      // unless the number carries a known unit ("525 V" is a rating).
      if (v.unit === null || v.unit.startsWith("raw:")) {
        const word = before.match(/([\p{L}][\p{L}-]*)[\s-]?$/u)?.[1] ?? "";
        if (word && v.nums.length === 1 && identity.has(`${word}|${v.nums[0]}`)) continue;
        if (/^\s*-?series/i.test(masked.slice(ve, ve + 8))) continue;
      }
      let best: (typeof groups)[number] | null = null;
      let bestD = Infinity;
      for (const g of groups) {
        const d = ve <= g.start ? g.start - ve : vs >= g.end ? vs - g.end : 0;
        // nearest; a tie goes to the FOLLOWING marker (the common "value [n]" style)
        if (d < bestD || (d === bestD && g.start >= ve)) {
          best = g;
          bestD = d;
        }
      }
      if (!best || bestD > MAX_MARKER_DISTANCE) continue;
      for (const id of best.ids) res.set(id, [...(res.get(id) ?? []), v]);
    }
  }
  return res;
}

/** Units must agree exactly. The one compatibility runs one way: a source "24 VAC"/"24 VDC"
 *  supports a claim of "24 V", but a bare "24 V" never proves a claim that it is AC or DC. */
function unitsAgree(claim: string | null, src: string | null): boolean {
  if (claim === src) return true;
  return claim === "V" && (src === "VAC" || src === "VDC");
}

/** A source value supports a claimed one: both usable, units agree, and every claimed number
 *  literally present (a range claim needs both endpoints). */

function satisfies(src: Value, claim: Value): boolean {
  if (!src.usable || !claim.usable) return false; // a partly recognized quantity never matches
  if (!unitsAgree(claim.unit, src.unit)) return false;
  return claim.nums.every((c) => src.nums.some((x) => x === c));
}

export type SupportingQuote = {
  /** null ⇒ no claimed value matched: keep the citation's existing quote (today's behavior). */
  quote: string | null;
  support: "claim" | "partial" | "question_fallback";
  /** Claimed values found nowhere in this citation's model-visible page text. */
  unsupported: string[];
};

export function supportingQuote(
  chunks: readonly string[],
  answer: string,
  citationId: string,
  question: string,
): SupportingQuote {
  const claims = assignValues(answer, question).get(citationId) ?? [];
  if (claims.length === 0 || chunks.length === 0) return { quote: null, support: "question_fallback", unsupported: [] };
  const markerAt = answer.indexOf(`[${citationId}]`);
  const qterms = normalize(question).split(/[^\p{L}\p{N}.]+/u).filter((t) => t.length >= 3);
  const ids = [...claimIdentifiers(question)];
  type Cand = { chunk: number; start: number; covered: number; idHits: number; q: number; prox: number };
  const cands: Cand[] = [];
  const everMatched = new Set<number>();
  chunks.forEach((full, ci) => {
    const text = full.slice(0, MODEL_VISIBLE_CHARS);
    const srcVals = findValues(text, "source");
    for (const sv of srcVals) {
      if (!claims.some((c) => satisfies(sv, c))) continue;
      let start = Math.max(0, Math.min(sv.start - Math.floor(SPAN / 4), text.length - SPAN));
      if (start > 0) {
        const sp = text.indexOf(" ", start);
        if (sp !== -1 && sp - start < 40 && sp < sv.start) start = sp + 1;
      }
      const end = Math.min(text.length, start + SPAN);
      const inWin = srcVals.filter((x) => x.start >= start && x.end <= end);
      const covered = claims.map((c, k) => (inWin.some((x) => satisfies(x, c)) ? k : -1)).filter((k) => k >= 0);
      if (covered.length === 0) continue; // the window cannot hold the whole value (Codex r6 F12)
      covered.forEach((k) => everMatched.add(k));
      const win = normalize(text.slice(start, end));
      cands.push({
        chunk: ci,
        start,
        covered: covered.length,
        idHits: ids.filter((t) => win.includes(t)).length,
        q: qterms.filter((t) => win.includes(t)).length,
        prox: Math.min(...covered.map((k) => Math.abs(claims[k].start - markerAt))),
      });
    }
  });
  const unsupported = claims.filter((_, k) => !everMatched.has(k)).map((c) => c.text.trim());
  if (cands.length === 0) return { quote: null, support: "question_fallback", unsupported };
  cands.sort(
    (a, b) =>
      b.covered - a.covered || b.idHits - a.idHits || b.q - a.q || a.prox - b.prox || a.chunk - b.chunk || a.start - b.start,
  );
  const w = cands[0];
  const text = chunks[w.chunk].slice(0, MODEL_VISIBLE_CHARS);
  return {
    quote: (w.start > 0 ? "…" : "") + text.slice(w.start, w.start + SPAN),
    support: w.covered === claims.length ? "claim" : "partial",
    unsupported,
  };
}

type QuotableCitation = { citationId: string; quote: string | null };
type PageChunk = { content: string; sourceUrl: string; sourcePage: number | null; docId?: string | null; pageChunkOrder?: number | null };

/** Chunk texts grouped by page exactly as buildCitations numbers them — key
 *  `${sourceUrl}::${sourcePage ?? ""}`, citationId = first-appearance order — so
 *  pages[n - 1] is the page the model saw as [n]. Only the passages the model was shown
 *  (modelVisibleChunks, #6030 F1): a duplicate copy dropped from the prompt is not evidence. */
export function pagesByCitation(chunks: readonly PageChunk[]): string[][] {
  const byKey = new Map<string, string[]>();
  for (const c of modelVisibleChunks(chunks)) {
    const key = citationSourceKey(c);
    byKey.set(key, [...(byKey.get(key) ?? []), c.content]);
  }
  return [...byKey.values()];
}

// Words too generic to show that a page supports a step: function words, plus the
// isolation/restart vocabulary the #5941 redraft instruction itself asks for (a step the
// instruction made the model add is never evidence the page says it).
const SUPPORT_NEUTRAL = new Set(
  (
    "about above across after again against along also among another any area around before behind being below " +
    "beside between beyond both check checked checking clear complete could does done during each ensure every " +
    "first from have inside into just keep last later make more most must next once only other outside over same " +
    "should some still such sure than that their them then there these they this those through toward towards " +
    "under until upon used using very what when where which while will with within without would your " +
    "absence adjusted afterwards back bring brought circuit component components energize energized energizing " +
    "energy equipment guard guards isolate isolated isolating isolation known lock locked locking lockout lockouts " +
    "loosened machine manual meter open opens person power powered pressure procedure proven qualified reach reaching reads " +
    "refit release releases relieve relieved remove removed reset restart restarted safeguard service servicing site " +
    "start started step steps stop stopped stored tagout technician test verify verified voltage work zero"
  ).split(" "),
);

// A page reference ("see page 41", "p. 12-13") points at the source; it claims nothing about it.
const PAGE_REF_RE = /\b(?:p\.|pp\.|pages?)\s*\d+(?:\s*[-–]\s*\d+)?/gi;

function supportTerms(text: string, minWordLength = 4): string[] {
  const toks = normalize(text.replace(MARKER_RE, " ").replace(PAGE_REF_RE, " ")).match(/[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]/gu) ?? [];
  return toks.filter((t) => (/\d/.test(t) ? t.length >= 2 : t.length >= minWordLength) && !SUPPORT_NEUTRAL.has(t));
}

function termOnPage(term: string, pageTokens: readonly string[]): boolean {
  // An exact token, or one a plain inflection away ("hose"/"hoses", "inspect"/"inspection").
  return pageTokens.some((p) => p === term || (Math.min(p.length, term.length) >= 4 && (p.startsWith(term) || term.startsWith(p))));
}

type RowScope = NonNullable<ReturnType<typeof diagnosticRowScope>>;

/** Diagnostic rows of each physical page, read across every model-visible chunk of that page in
 *  printed chunk order (#6430 R2 F2): a fault table stored one row per chunk is still one table.
 *  A chunk that opens with a fault-code row continues the previous chunk's table (see
 *  tableContinuation for how unsure layouts fail closed). Any other chunk is read on its own; an
 *  LED table is never joined across chunks. */
function pageRowScopes(chunks: readonly PageChunk[], question: string): Map<string, RowScope> {
  const byPage = new Map<string, PageChunk[]>();
  for (const chunk of modelVisibleChunks(chunks)) {
    const key = citationSourceKey(chunk);
    byPage.set(key, [...(byPage.get(key) ?? []), chunk]);
  }
  const scopes = new Map<string, RowScope>();
  const explicitLamp = lampStateQuestion(question);
  const parsesAsLamp = diagnosticLampConditions(question).length > 0;
  for (const [key, page] of byPage) {
    const visibleText = (chunk: PageChunk): string => chunk.content.slice(0, MODEL_VISIBLE_CHARS);
    // Chunks with a printed position keep it among themselves; the rest follow (#6430 R6 F2).
    const ordered = [...page.filter((chunk) => chunk.pageChunkOrder != null)
      .sort((a, b) => (a.pageChunkOrder ?? 0) - (b.pageChunkOrder ?? 0)), ...page.filter((chunk) => chunk.pageChunkOrder == null)];
    // Consecutive chunks that continue a fault table form one segment; every other chunk is read alone.
    const segments = ordered.map(visibleText)
      .reduce<string[]>((acc, part, index) => {
        const row = index > 0 ? tableContinuation(part, question) : null;
        if (row === null) {
          acc.push(part);
          return acc;
        }
        acc[acc.length - 1] += "\n" + row;
        // Only the first line of a possible heading joins the table; its body is read alone.
        const rest = part.trimStart().slice(row.length);
        if (rest.trim()) acc.push(rest);
        return acc;
      }, []);
    const found = segments.map((segment) => diagnosticRowScope(segment, question)).filter((scope) => scope !== null);
    // A lamp-state question is answered only from rows bound under a header in their own chunk
    // (#6430 R8 F1). Every page gets a scope, with or without such a row, so nothing else on it
    // reaches the prompt or a citation quote: no line is passed through because its shape was not
    // recognized as a row. A question that only parses as a lamp state ("what does it run on")
    // is held to this on a page that prints a lamp header, and left alone elsewhere.
    const lampQuestion = explicitLamp || (parsesAsLamp && page.some((chunk) => printsLampHeader(visibleText(chunk))));
    // #6430 R10 F4: on a lamp question, a sentence that binds the one asked lamp, its state and a
    // meaning is that lamp's own row, whatever the page's table shape.
    const asked = diagnosticLampConditions(question);
    const prose = lampQuestion && asked.length === 1
      ? [...new Set(segments.flatMap((segment) => proseLampStatements(segment, asked[0])))]
        .filter((sentence) => !found.some((scope) => scope.own.includes(sentence)))
      : [];
    if (found.length > 0 || lampQuestion) {
      scopes.set(key, {
        own: [...found.flatMap((scope) => scope.own), ...prose],
        lampRows: [...found.flatMap((scope) => scope.lampRows), ...prose.map((text) => ({
          text, lampStates: diagnosticLampStates(text),
        }))],
        adjacent: found.flatMap((scope) => scope.adjacent),
        excerpt: [...found.map((scope) => scope.excerpt), ...prose].filter(Boolean).join("\n"),
      });
    }
  }
  return scopes;
}

/** The page's selected rows this chunk prints, each preceded by the table header the page scope
 *  read it under when this chunk does not print that header itself (#6430 R5 F2): a lamp state row
 *  without its RUN | ERR | CH0 labels cannot show which lamp is meant. Each header is sent once per page. */
function splitRowsWithHeader(pageScope: RowScope, text: string, page: string, headersSent: Set<string>): string {
  const lines: string[] = [];
  let from = 0;
  for (const row of pageScope.own) {
    const at = pageScope.excerpt.indexOf(row, from);
    const header = at < 0 ? "" : pageScope.excerpt.slice(from, at).trim();
    if (at >= 0) from = at + row.length;
    if (!text.includes(row)) continue;
    if (header && !text.includes(header) && !headersSent.has(page + "\n" + header)) {
      headersSent.add(page + "\n" + header);
      lines.push(header);
    }
    lines.push(row);
  }
  return lines.join("\n");
}

/** Supply the same row text to the prompt and every citation reader. Keep physical page identity. */
export function diagnosticEvidence<T extends PageChunk>(chunks: T[], question: string): T[] {
  const pageScopes = pageRowScopes(chunks, question);
  if (pageScopes.size === 0) return chunks;
  const visible = new Set<PageChunk>(modelVisibleChunks(chunks));
  const headersSent = new Set<string>();
  const codes = diagnosticLampConditions(question).length === 0 ? diagnosticFaultCodes(question) : [];
  return chunks.flatMap((chunk) => {
    const pageScope = pageScopes.get(citationSourceKey(chunk));
    if (!pageScope) return [chunk];
    if (!visible.has(chunk)) return [];
    const text = chunk.content.slice(0, MODEL_VISIBLE_CHARS);
    const own = diagnosticRowScope(text, question);
    // A chunk holding only part of a split table keeps just the selected rows it prints (#6430 R2 F2).
    const scope = own ?? (codes.length === 1 && declaresFaultProcedure(text, codes[0]) ? null
      : { excerpt: splitRowsWithHeader(pageScope, text, citationSourceKey(chunk), headersSent) });
    if (scope?.excerpt) {
      // A paragraph in the table's own chunk headed by the requested fault alone is that
      // fault's procedure: keep it with the selected row under the same citation (R5 F13).
      const procedures = codes.length === 1 ? chunk.content.slice(0, MODEL_VISIBLE_CHARS).split(/\r?\n[ \t]*\r?\n/)
        .map((paragraph) => paragraph.trim())
        .filter((paragraph) => !scope.excerpt.includes(paragraph) && declaresFaultProcedure(paragraph, codes[0])) : [];
      return [{ ...chunk, content: [scope.excerpt, ...procedures].join("\n\n") }];
    }
    // A separate passage headed by the requested fault alone is that fault's own procedure,
    // not a table row: keep it under the same physical page (R4 F11).
    return codes.length === 1 && declaresFaultProcedure(text, codes[0]) ? [chunk] : [];
  });
}

/** Retain bounded OEM warning statements on the exact selected diagnostic pages for generation and validation. */
export function withDiagnosticWarnings<T extends PageChunk>(scoped: T[], original: T[], question: string): T[] {
  if (scoped === original) return scoped;
  const retained = new Set(scoped);
  const selectedPages = new Set(scoped.map(citationSourceKey));
  const pageScopes = pageRowScopes(original, question);
  const warnings = modelVisibleChunks(original).flatMap((chunk) => {
    if (retained.has(chunk) || chunk.sourcePage == null || !selectedPages.has(citationSourceKey(chunk))) return [];
    const text = chunk.content.slice(0, MODEL_VISIBLE_CHARS);
    // A table chunk can also carry a separate warning paragraph. Read only the prose left
    // after every recognized row is removed, so no row's own advice becomes a warning.
    // Rows of a table split across chunks are rows too, not prose (#6430 R2 F2).
    const scopes = [diagnosticRowScope(text, question), pageScopes.get(citationSourceKey(chunk))];
    const rowLines = new Set(scopes.flatMap((scope) => scope ? [...scope.own, ...scope.adjacent] : [])
      .flatMap((row) => row.split(/\r?\n/).map((line) => line.trim())));
    const segments = text.split(/\r?\n/).reduce<string[][]>((acc, line) => {
      if (rowLines.has(line.trim())) acc.push([]);
      else acc[acc.length - 1].push(line);
      return acc;
    }, [[]]);
    const prose = segments.flatMap((segment) => diagnosticProsePassages(segment.join("\n")));
    const notice = prose.map(extractManualSafetyStatement).find(Boolean);
    // A plain restriction on the kept text ("Do not check the input fuses while powered") reaches
    // generation too, so the model can give the qualified step the verifier accepts (#6430 R3 F1).
    const kept = supportTerms(scoped.filter((c) => citationSourceKey(c) === citationSourceKey(chunk))
      .map((c) => c.content).join(" ")).filter((term) => !termOnPage(term, DIAGNOSTIC_CONTEXT_TERMS));
    // A positively phrased precondition ("Check the input fuses only after isolating power") restricts
    // the step just as a negation does (#6430 R4 F1).
    const restrictions = prose.flatMap(logicalStatements).map((statement) => statement.trim())
      .filter((statement) => (hasNegation(statement) || PREREQUISITE_RE.test(statement)) &&
        supportTerms(statement).some((term) => termOnPage(term, kept)) &&
        !(notice && notice.statement.includes(statement)));
    const lines = [...(notice ? [notice.marker + ": " + notice.statement] : []), ...restrictions];
    return lines.length ? [{ ...chunk, content: lines.join("\n") }] : [];
  });
  return warnings.length ? [...scoped, ...warnings] : scoped;
}

export type CitationSupportGap = { citationId: string; reason: "no_page" | "value" | "terms" | "row" };

// Generic equipment and fault terminology can describe the selected row even
// when only a neighboring row uses those exact words. It is not evidence of a row switch.
const DIAGNOSTIC_CONTEXT_TERMS = [
  "bus", "cause", "current", "drive", "fault", "input", "line", "load", "loss", "model",
  "motor", "output", "parameter", "signal", "supply", "time",
];

const faultClause = (text: string): string =>
  normalize(text.replace(MARKER_RE, " "))
    // A list separator joins targets like "and" does: "input, output" and "input/output" both name two.
    .replace(/\s*[,;&/]\s*(?=[\p{L}\p{N}])/gu, " and ")
    .replace(/[^\p{L}\p{N}-]+/gu, " ")
    .replace(/\b(?:a|an|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Words that make an instruction conditional, ordered, restricted or coordinated. Dropping one
// changes the step: skipping "and" drops one of two required targets (R4 F8).
const CLAUSE_QUALIFIERS = new Set(
  ("after before until unless when whenever while if once only first then except without never not no " +
    "and or nor plus").split(" "),
);

/** A passage whose heading declares exactly the requested fault and which names no other code. */
function declaresFaultProcedure(text: string, faultCode: string): boolean {
  const codes = diagnosticFaultCodes(text);
  if (codes.length !== 1 || codes[0] !== faultCode) return false;
  const heading = text.trimStart().split(/[:\r\n]/, 1)[0];
  const declaredFault = faultClause(heading)
    .replace(/^(?:(?:fault|alarm)(?: code)?|troubleshooting(?: for)?) /, "")
    .split(" ", 1)[0];
  return declaredFault === faultCode && !hasNegation(heading);
}

/** A faithful shortening keeps the source's action word first, follows its word order, and only
 *  drops plain modifiers inside the clause ("inspect fuses" for "inspect input fuses"). A changed
 *  action, an added word, a dropped condition ("only after isolating power") or a dropped tail fails. */
function faithfulClause(claim: string, source: string): boolean {
  if (claim === source) return true;
  const said = claim.split(" ");
  const printed = source.split(" ");
  if (said.length < 2 || said[0] !== printed[0]) return false;
  let at = 0;
  for (const word of said) {
    const next = printed.findIndex((p, i) => i >= at && termOnPage(word, [p]));
    if (next < 0 || printed.slice(at, next).some((skipped) => CLAUSE_QUALIFIERS.has(skipped))) return false;
    at = next + 1;
  }
  return at === printed.length;
}

/** Statements of a page read as logical clauses (#6430 R3 F2): a PDF line break inside a sentence
 *  does not end it. A blank line, a table row, a list item, a safety marker, or a line after one
 *  that ended a sentence or label still starts a new clause, so one row's negation never reads
 *  into its neighbor. */
function logicalStatements(page: string): string[] {
  const out: string[] = [];
  for (const paragraph of page.split(/\r?\n[ \t]*\r?\n/)) {
    const lines: string[] = [];
    for (const line of paragraph.split(/\r?\n/)) {
      const starts = /^\s*(?:\||[-*\u2022\u25aa]\s|\d{1,2}[.)]\s|[a-z][.)]\s)/i.test(line) ||
        tableContinuation(line, "") !== null || startsWithSafetyMarker(line);
      if (lines.length > 0 && !starts && !/[.!?:|]\s*$/.test(lines[lines.length - 1])) {
        lines[lines.length - 1] += " " + line.trim();
      } else {
        lines.push(line);
      }
    }
    const joined = lines.join("\n");
    out.push(...regions(joined).map(([start, end]) => joined.slice(start, end)));
  }
  return out.filter((statement) => statement.trim());
}

/** A statement on the page that prohibits the claimed step: a negated clause holding every word of
 *  the step, in order (#6430 R3 F1). Unsure means blocked: this applies to every cited step on a
 *  diagnostic page, not only to steps already suspected of borrowing another row. */
function pageProhibits(claim: string, passages: readonly string[]): boolean {
  return passages.some((passage) => logicalStatements(passage.slice(0, MODEL_VISIBLE_CHARS))
    .some((statement) => {
      const clause = faultClause(statement);
      if (!claimsRestrictedAction(claim, clause, statement)) return false;
      if (hasNegation(statement)) {
        if (saysInOrder(claim, clause)) return true;
        // A step forbidden only under a condition ("while the drive is powered") stands when the claim
        // states its own condition and does not repeat the forbidden one (#6430 R3 F1, R5 F1).
        const { condition } = splitStep(clause, statement);
        return condition.length === 0 || !claim.split(" ").some((word) => CONDITION_WORDS.has(word)) ||
          saysInOrder(condition.join(" "), claim);
      }
      // A positively phrased precondition on the same step restricts it too: the claim must keep
      // it (#6430 R4 F1).
      return dropsPrerequisite(claim, clause);
    }));
}

// Words that open an explicit prerequisite on a step ("only after isolating power", "before servicing").
const PREREQUISITE_RE = /\b(?:after|before|prior\s+to|until|unless|only\s+(?:when|once|if|while|with))\b/i;
const PREREQUISITE_WORDS = new Set(["after", "before", "prior", "until", "unless", "only"]);

/** The printed step carries a prerequisite and the claim leaves any of its words out. The
 *  prerequisite runs from its opening word to the end of the clause, wherever it sits in the step
 *  ("check the fuses only after isolating power", "after isolating power, check the fuses"); the
 *  claim may keep it in either order. "only" alone is not required: the condition is. */
function dropsPrerequisite(claim: string, clause: string): boolean {
  if (!PREREQUISITE_RE.test(clause)) return false;
  const printed = clause.split(" ");
  const start = printed.findIndex((word, index) => PREREQUISITE_WORDS.has(word) &&
    PREREQUISITE_RE.test(printed.slice(index, index + 2).join(" ")));
  if (start < 0) return false;
  const said = claim.split(" ");
  return printed.slice(start).some((word) => word !== "only" && word !== "to" && !said.some((s) => termOnPage(s, [word])));
}

// Words of a printed restriction that mark it as one rather than say what it requires.
const RESTRICTION_FRAMING = new Set("warning caution danger notice note important attention must should shall always only".split(" "));

// Words an answer may put around a bound lamp row's own text.
const LAMP_FRAMING = new Set(("indicates indicate indicating indicated means mean meaning shows show lamp lamps light lights " +
  "indicator indicators state status module manual according").split(" "));

// A label printed ahead of a rule, not part of what the rule says.
const SAFETY_LABELS = new Set("warning caution danger notice note important attention".split(" "));
const LINKING_WORDS = new Set("of in on at to with for by from as or and has have had was were been its their them they there here which".split(" "));
const FAULT_HEADING_RE = /^(?:(?:fault|alarm)(?: code)? |troubleshooting(?: for)? )?[a-z]{0,4}-?\d[a-z0-9-]*(?: (?:troubleshooting|procedure|corrective action))? /;
// What may stand around a quoted prohibition in the sentence that quotes it.
const QUOTE_FRAMING = new Set(("the manual page table says states warns notes reads according to note that warning caution danger " +
  "notice important attention it this as printed").split(" "));

// Words by which a sentence orders, conditions, negates or turns around a step.
const ORDERING_WORDS = new Set(("after before until unless when whenever while if once only first then except without never not no " +
  "rather instead skip skipping even regardless afterwards afterward later now immediately live energized powered").split(" "));

// Words a sentence may add around what the page prints: advice framing and the verb "to be".
const SENTENCE_FRAMING = new Set("you should must need to make sure that please always be is are it this do".split(" "));

// A statement worded as a rule rather than a description.
const RULE_RE = /\b(?:do\s+not|don't|never|must\s+not|shall\s+not|should\s+not|may\s+not|only\s+(?:after|when|once|if|while|with))\b/i;
// Words that turn a stated condition around ("now rather than only after isolating power").
const CONTRARY_WORDS = new Set("rather instead without skip skipping except unless even regardless".split(" "));

/** The sentence states a printed restriction (#6430 R6). Deliberately close to quoting it:
 *   - its condition ("after isolating power", "while drive is powered") appears word for word, in
 *     the printed order with nothing between, so "before isolating power", "isolate power
 *     afterwards" and "after checking the fuses, isolate power" do not count;
 *   - every other content word of the restriction that the selected row does not itself print
 *     ("isolate power" in "Isolate power before checking the input fuses") appears too;
 *   - a prohibition is kept only by a sentence that negates, a precondition only by one that
 *     does not ("you do not need to isolate power").
 *  A correct paraphrase in other words is held. That is the intended direction of error. */
function keepsRestriction(sentence: string, statement: string, rowTerms: readonly string[]): boolean {
  if (hasNegation(sentence) !== hasNegation(statement)) return false;
  // A heading joined to the rule ("F004 troubleshooting Inspect ... only after ...") says where the
  // rule is printed; it is not part of what the rule requires.
  const clause = faultClause(statement).replace(FAULT_HEADING_RE, "");
  const said = faultClause(sentence).split(" ");
  // A prohibition is kept only whole: its words in a row, so a negation elsewhere in the sentence
  // ("check the fuses while powered; do not wait") is not taken for it. A word that turns a
  // condition around must be the printed one in the printed place: "never check them unless power
  // is isolated", quoted, is the rule itself (#6430 R7 F2). Words added around the quote are the
  // page allow-list's to judge (dropsPageRestriction).
  if (hasNegation(statement)) {
    // Every printed word counts, in place and exactly: only a leading safety label is set aside
    // ("WARNING: Do not ..."). A "must" or "only" inside the rule is part of it (#6430 R8 F2).
    const words = clause.split(" ");
    const printed = words.slice(words.findIndex((word) => !SAFETY_LABELS.has(word)));
    // And the sentence is that rule and nothing else: outside the quote only framing stands
    // ("The manual warns: ..."). A word added to the rule's exception is not vouched for by
    // appearing in another restriction or in the question (#6430 R9 F3).
    return said.some((_, at) => printed.every((word, offset) => said[at + offset] === word) &&
      said.every((word, index) => (index >= at && index < at + printed.length) || word === "" || QUOTE_FRAMING.has(word) || /\d/.test(word)));
  }
  const printedWords = clause.split(" ");
  if (said.some((word) => CONTRARY_WORDS.has(word) && !printedWords.includes(word))) return false;
  const { action, condition } = splitStep(clause, statement);
  const phrase = condition.filter((word) => word !== "only");
  const heardAt = (at: number): boolean => phrase.every((word, offset) => {
    const heard = said[at + offset];
    return heard !== undefined && (CONDITION_WORDS.has(word) || CONDITION_WORDS.has(heard) ? heard === word : termOnPage(heard, [word]));
  });
  // The whole sentence must preserve the printed prerequisite. Words in the selected
  // diagnostic row cannot add an alternative before or after it.
  const onlyRuleOrFraming = (at: number): boolean => said.every((word, index) =>
    (index >= at && index < at + phrase.length) || word === "" || word === "only" || word === "and" ||
    /^\d+$/.test(word) || QUOTE_FRAMING.has(word) || SENTENCE_FRAMING.has(word) || termOnPage(word, action));
  const printsPhrase = phrase.length === 0 || said.some((_, at) => heardAt(at) && onlyRuleOrFraming(at));
  if (!printsPhrase) return false;
  // Plain words, not supportTerms: that reader drops isolation vocabulary, which is what a restriction requires.
  const required = action.filter((word) => word.length >= 4 &&
    !RESTRICTION_FRAMING.has(word) && !termOnPage(word, rowTerms) && !termOnPage(word, DIAGNOSTIC_CONTEXT_TERMS));
  return required.every((word) => termOnPage(word, said));
}

// Words that negate a printed step rather than name its action or targets.
const NEGATION_WORDS = new Set(["do", "don", "t", "not", "never", "no"]);
// Words that open the condition of a printed step ("while the drive is powered", "only after ...").
const CONDITION_WORDS = new Set(
  "after before prior until unless when whenever while if once only except without".split(" "),
);

/** The restricted action of a printed statement (its action word and targets, without negation and
 *  without its condition) and that condition ("check input fuses" for "Check the input fuses only after isolating
 *  power", "After isolating power, check the input fuses" and "Do not check the input fuses"). */
function splitStep(clause: string, statement: string): { action: string[]; condition: string[] } {
  const printed = clause.split(" ");
  const start = printed.findIndex((word) => CONDITION_WORDS.has(word));
  let action = printed;
  let condition: string[] = [];
  if (start > 0) {
    action = printed.slice(0, start);
    condition = printed.slice(start);
  } else if (start === 0) {
    // A leading condition ends at its comma; without one the action cannot be separated.
    const comma = statement.indexOf(",");
    action = comma < 0 ? [] : faultClause(statement.slice(comma + 1)).split(" ");
    condition = comma < 0 ? printed : faultClause(statement.slice(0, comma)).split(" ");
  }
  return { action: action.filter((word) => word && !NEGATION_WORDS.has(word) && !CLAUSE_QUALIFIERS.has(word)), condition };
}

/** The claim states the printed step whatever its framing (#6430 R5 F1): from the restricted
 *  action word onward the claim is a shortening of the printed clause ("You should check fuses"),
 *  or it carries the whole restricted action among other words ("Check the input fuses right
 *  away"). Advisory or extra words never take a step out of a restriction's reach. */
function claimsRestrictedAction(claim: string, clause: string, statement: string): boolean {
  if (saysInOrder(claim, clause)) return true;
  const { action } = splitStep(clause, statement);
  if (action.length < 2) return false;
  if (saysInOrder(action.join(" "), claim)) return true;
  const said = claim.split(" ");
  return said.some((word, index) => termOnPage(word, [action[0]]) && index + 1 < said.length &&
    saysInOrder(said.slice(index).join(" "), clause));
}

/** Every word of the claim appears, in order, in the clause. A prohibition of the full printed step
 *  ("do not check the input fuses") also prohibits a shortening of it ("check fuses") (#6430 R2 F1). */
function saysInOrder(claim: string, clause: string): boolean {
  const printed = clause.split(" ");
  let at = 0;
  for (const word of claim.split(" ")) {
    const next = printed.findIndex((p, i) => i >= at && termOnPage(word, [p]));
    if (next < 0) return false;
    at = next + 1;
  }
  return true;
}

/** A separately cited procedure must affirm the same clause under the exact fault identifier. */
function citedFaultProcedureSupports(
  region: string,
  passages: readonly string[],
  faultCode: string,
  ownRows: readonly string[],
  pagePassages: readonly string[] = passages,
): boolean {
  if (hasNegation(region)) return false;
  const claim = faultClause(region);
  if (!claim) return false;
  // A statement anywhere on the cited physical page that negates the step, or the fault outside
  // the selected row's own text, blocks it. The veto reads every chunk of the page, including
  // chunks the scoped view dropped, before any passage may support the step (#6430 F1).
  const vetoed = [...pagePassages, ...passages].some((passage) =>
    logicalStatements(passage.slice(0, MODEL_VISIBLE_CHARS)).some((statement) => {
      if (!hasNegation(statement)) return false;
      if (saysInOrder(claim, faultClause(statement))) return true;
      return diagnosticFaultCodes(statement).includes(faultCode) && !ownRows.some((row) => row.includes(statement.trim()));
    }));
  if (vetoed) return false;
  // diagnosticEvidence keeps a recovered procedure as its own paragraph under the row's citation.
  // Read each paragraph as a passage too, so the selected row's wording can't veto it (R6 F14).
  return passages.some((passage) => {
    const page = passage.slice(0, MODEL_VISIBLE_CHARS);
    const paragraphs = page.split(/\r?\n[ \t]*\r?\n/);
    return [page, ...(paragraphs.length > 1 ? paragraphs : [])].some((text) => procedureSupports(text));
  });

  function procedureSupports(text: string): boolean {
    if (!declaresFaultProcedure(text, faultCode)) return false;
    const statements = regions(text).map(([start, end]) => text.slice(start, end));
    if (logicalStatements(text).some((statement) => hasNegation(statement) &&
      (diagnosticFaultCodes(statement).includes(faultCode) || saysInOrder(claim, faultClause(statement))))) {
      return false;
    }
    return statements.some((statement) => {
      if (!hasNegation(statement) && diagnosticFaultCodes(statement).every((code) => code === faultCode) &&
        faithfulClause(claim, faultClause(statement))) return true;
      const colon = statement.indexOf(":");
      return colon >= 0 && !hasNegation(statement) &&
        diagnosticFaultCodes(statement.slice(0, colon))[0] === faultCode &&
        faithfulClause(claim, faultClause(statement.slice(colon + 1)));
    });
  }
}

/** Catch adjacent-row text even if the same sentence also contains a correct term.
 * Compare against the original table; the answer and proof quote only see its selected rows.
 */
export function diagnosticRowSupportGaps(
  answer: string,
  original: readonly PageChunk[],
  visible: readonly PageChunk[],
  question: string,
): CitationSupportGap[] {
  // Rows are bound per physical page, across chunks, so a table split one row per chunk
  // still has neighbors to catch (#6430 R2 F2).
  const scoped = pageRowScopes(original, question);
  const scopes = [...scoped.values()];
  if (scopes.length === 0) return [];
  const own = scopes.flatMap((scope) => scope.own);
  const targetTerms = supportTerms(own.join(" "));
  const alternatives = supportTerms(scopes.flatMap((scope) => scope.adjacent).join(" "))
    .filter((term) => !termOnPage(term, targetTerms) && !termOnPage(term, DIAGNOSTIC_CONTEXT_TERMS));
  const pages = pagesByCitation(visible);
  // Every original chunk of each cited physical page, for the procedure veto (#6430 F1).
  const originalPages = new Map<string, string[]>();
  for (const chunk of modelVisibleChunks(original)) {
    const key = citationSourceKey(chunk);
    originalPages.set(key, [...(originalPages.get(key) ?? []), chunk.content]);
  }
  const pageKeys = [...new Set(modelVisibleChunks(visible).map((chunk) => citationSourceKey(chunk)))];
  const questionTerms = supportTerms(question);
  const askedLamps = diagnosticLampConditions(question);
  // Short nouns such as "bus" can distinguish otherwise similar lamp meanings.
  const lampTerms = askedLamps.length
    ? supportTerms(own.join(" "), 3).filter((word) => !LINKING_WORDS.has(word)) : [];
  const lampQuestionTerms = askedLamps.length ? supportTerms(question, 3) : [];
  const faultCodes = diagnosticFaultCodes(question);
  const faultCode = askedLamps.length === 0 && faultCodes.length === 1 ? faultCodes[0] : null;
  const gaps = new Map<string, CitationSupportGap>();
  const ownTermsCache = new Map<string, string[]>();
  const ownTermsOf = (pageKey: string): string[] => {
    let found = ownTermsCache.get(pageKey);
    if (!found) {
      found = supportTerms((scoped.get(pageKey)?.own ?? []).join(" "));
      ownTermsCache.set(pageKey, found);
    }
    return found;
  };
  // The restriction floor (#6430 R6). The earlier check asks whether a draft repeats a restricted
  // step in the manual's word order, which any rewording escapes: a passive ("the input fuses
  // should be checked"), another verb ("inspect"), a reversed condition ("before isolating power").
  // This one never judges a paraphrase. A statement the page prints outside the other rows that
  // negates or conditions something and names the selected row's subject applies to every answer
  // sentence naming that subject, and the answer must state it: see keepsRestriction. Unsure means held.
  const answerRegions = regions(answer).map(([start, end]) => answer.slice(start, end));
  const answerIds = [...new Set([...answer.matchAll(MARKER_RE)].map((match) => match[1]))];
  const keptTerms = targetTerms.filter((term) => !termOnPage(term, DIAGNOSTIC_CONTEXT_TERMS));
  const otherRowLines = new Set(scopes.flatMap((scope) => scope.adjacent)
    .flatMap((row) => row.split(/\r?\n/).map((line) => line.trim())));
  // Plain words of the selected rows: supportTerms drops "check" and isolation vocabulary, which a step is made of.
  // Every plain word of the selected rows, generic ones included: "Check output voltage" is made
  // of nothing else, and a warning about it must still be found (#6430 R9 F2).
  // Short ones too: a step and its warning may share only "DC", "bus" or "fan".
  const plainWords = (text: string): string[] => [...new Set(faultClause(text).split(" "))].filter((word) =>
    word.length >= 2 && !/\d/.test(word) && !CLAUSE_QUALIFIERS.has(word) && !RESTRICTION_FRAMING.has(word) &&
    !SENTENCE_FRAMING.has(word) && !ORDERING_WORDS.has(word) && !NEGATION_WORDS.has(word) && !LINKING_WORDS.has(word));
  const plainStep = plainWords(own.join(" "));
  const stepWords = plainStep.filter((word) => !termOnPage(word, DIAGNOSTIC_CONTEXT_TERMS));
  const restrictionCache = new Map<string, string[]>();
  const restrictionsOn = (pageKey: string): string[] => {
    let found = restrictionCache.get(pageKey);
    if (!found) {
      found = (originalPages.get(pageKey) ?? []).flatMap((passage) => logicalStatements(
        passage.slice(0, MODEL_VISIBLE_CHARS).split(/\r?\n/).filter((line) => !otherRowLines.has(line.trim())).join("\n")))
        .filter((statement) => {
          const rule = RULE_RE.test(statement) || startsWithSafetyMarker(statement);
          // A negation restricts only when worded as a rule: "Drive is not communicating" in the
          // selected row and "Fuses are not included" describe, they forbid nothing.
          if (hasNegation(statement) ? !rule : !PREREQUISITE_RE.test(statement)) return false;
          // And it is about the row's step, not a sentence sharing one word with it: two of the
          // row's words (its action and its target), or one in a rule. A fault code is no such word.
          const printed = faultClause(statement).split(" ");
          const shared = stepWords.filter((word) => termOnPage(word, printed));
          return shared.length >= 2 || (shared.length === 1 && rule) ||
            plainStep.filter((word) => termOnPage(word, printed)).length >= 2;
        });
      restrictionCache.set(pageKey, found);
    }
    return found;
  };
  // Which sentences of the answer are read under a page: their own markers, or the answer's.
  const underPage = (region: string, pageKey: string): boolean => {
    const own = [...region.matchAll(MARKER_RE)].map((match) => match[1]);
    return (own.length > 0 ? own : answerIds).some((id) => pageKeys[Number(id) - 1] === pageKey);
  };
  const heldPages = new Map<string, boolean>();
  /** The answer breaks a restriction of this page (#6430 R6 F1). Every restriction the page
   *  prints about the selected row's step is in play for any answer read under that page: whether
   *  a sentence "names its subject" is not asked, because a reworded step names nothing
   *  (#6430 R9 F2). Then, on that page:
   *   - every restriction in play is stated by some sentence;
   *   - a sentence that shares a plain word with a restriction, or orders, conditions or negates
   *     anything, states one itself: a quote in one sentence never covers an instruction in another;
   *   - no sentence adds a word that the selected row, the question and the restrictions that
   *     sentence itself states do not print ("with the supply on", "and restoring it"). Another
   *     restriction's words vouch for nothing (#6430 R9 F3). What may be said is listed. */
  const dropsPageRestriction = (pageKey: string): boolean => {
    const cached = heldPages.get(pageKey);
    if (cached !== undefined) return cached;
    const sentences = answerRegions.filter((region) => underPage(region, pageKey) && supportTerms(region).length + faultClause(region).length > 0);
    const names = (region: string, statement: string): boolean => {
      const printed = plainWords(statement);
      return plainWords(region).some((word) => termOnPage(word, printed));
    };
    // The selected row's own wording ("F004 ... Do not restart until the line is stable") is in
    // play for a sentence that shares a plain word with it; it is the row, not a rule about it.
    // A restriction is out of play only for an answer that cannot be giving its step: no sentence
    // shares a plain word with it, and every sentence is made of the selected row's words, the
    // question's and framing ("F004 is an undervoltage fault"). A step given in other words
    // brings a word from outside that list, and the restriction with it.
    const ownText = faultClause(own.join(" "));
    const listed = faultClause([...own, question].join(" ")).split(" ");
    const inert = (region: string, statement: string): boolean => !names(region, statement) &&
      faultClause(region).split(" ").filter(Boolean).every((word) => SENTENCE_FRAMING.has(word) || QUOTE_FRAMING.has(word) ||
        /\d/.test(word) || listed.includes(word) || termOnPage(word, DIAGNOSTIC_CONTEXT_TERMS));
    // The selected row's own wording ("F004 ... Do not restart until the line is stable") is the
    // row, not a rule about another step: it is in play for a sentence that shares a plain word
    // with it or with the rest of the row that prints it ("Check the input fuses. Do not check
    // them with power applied." restricts "Inspect the input fuses").
    const rowOf = (statement: string): string[] => plainWords(own.filter((row) => faultClause(row).includes(faultClause(statement))).join(" "));
    const inPlay = restrictionsOn(pageKey).filter((statement) => ownText.includes(faultClause(statement))
      ? sentences.some((region) => plainWords(region).some((word) => termOnPage(word, rowOf(statement))))
      : sentences.some((region) => !inert(region, statement)));
    // For a sentence that states a restriction, the question vouches for its subject and not for
    // a condition it proposes ("... while powered?"): its words count up to the first one that
    // orders or conditions (#6430 R9 F3).
    const asked = faultClause(question).split(" ");
    const cut = asked.findIndex((word) => ORDERING_WORDS.has(word));
    const askedSubject = (cut < 0 ? asked : asked.slice(0, cut)).join(" ");
    let held = false;
    if (inPlay.length > 0) {
      const kept = (region: string): string[] => inPlay.filter((statement) => keepsRestriction(region, statement, keptTerms));
      const keeps = (region: string): boolean => kept(region).length > 0;
      held = !inPlay.every((statement) => sentences.some((region) => keepsRestriction(region, statement, keptTerms))) ||
        sentences.some((region) => {
          const printed = faultClause([...own, askedSubject, ...kept(region)].join(" ")).split(" ");
          const allowed = (word: string): boolean => SENTENCE_FRAMING.has(word) || QUOTE_FRAMING.has(word) || /^\d+$/.test(word) ||
            printed.some((p) => p === word || termOnPage(word, [p])) || termOnPage(word, DIAGNOSTIC_CONTEXT_TERMS);
          const words = faultClause(region).split(" ").filter(Boolean);
          if (!words.every(allowed)) return true;
          const instructs = inPlay.some((statement) => names(region, statement)) || words.some((word) => ORDERING_WORDS.has(word));
          return instructs && !keeps(region);
        });
    }
    heldPages.set(pageKey, held);
    return held;
  };
  for (const [start, end] of regions(answer)) {
    const region = answer.slice(start, end);
    const terms = supportTerms(region);
    const ids = [...region.matchAll(MARKER_RE)].map((match) => match[1]);
    const statedLamps = askedLamps.length ? diagnosticLampStates(region) : [];
    const wrongState = statedLamps.some(({ lamp, state, negated }) => askedLamps.some((asked) =>
      asked.lamp === lamp && (negated ? sameLedState(asked.state, state) : !sameLedState(asked.state, state))));
    const namesAdjacentRow = terms.some((term) => termOnPage(term, alternatives));
    const namesOwnRow = terms.some((term) => termOnPage(term, targetTerms) && !termOnPage(term, questionTerms));
    const rowWords = askedLamps.length
      ? supportTerms(region, 3).filter((term) => termOnPage(term, lampTerms) && !termOnPage(term, lampQuestionTerms))
      : terms.filter((term) => termOnPage(term, targetTerms) && !termOnPage(term, questionTerms));
    const citesOwnRow = ids.some((id) => {
      const page = Number(id) - 1;
      const key = pageKeys[page] ?? "";
      if (askedLamps.length === 0) {
        return pages[page]?.some((text) => own.some((row) => text.includes(row))) === true &&
          rowWords.every((term) => termOnPage(term, ownTermsOf(key)));
      }
      // A cited lamp interpretation belongs to one row. Where the same observed
      // lamps have different companion states on that page, identify the row's
      // companion state in the answer or in the question before using its meaning.
      const rows = scoped.get(key)?.lampRows ?? [];
      return rows.some(({ text, lampStates }) => {
        if (!pages[page]?.some((source) => source.includes(text))) return false;
        const rowTerms = supportTerms(text, 3);
        if (!rowWords.every((word) => termOnPage(word, rowTerms))) return false;
        if (statedLamps.some(({ lamp, state, negated }) =>
          negated || !lampStates.some((printed) => printed.lamp === lamp && sameLedState(state, printed.state, [true])))) return false;
        return lampStates.every(({ lamp, state }) => {
          const distinguishes = rows.some((other) => other.lampStates.some((printed) =>
            printed.lamp === lamp && printed.state !== state));
          return !distinguishes || [...askedLamps, ...statedLamps].some((condition) =>
            condition.lamp === lamp && !condition.negated && condition.state === state);
        });
      });
    });
    // On a lamp-state question a sentence may say only what a bound row, the question or the
    // diagnostic context prints (#6430 R8 F1): the meaning of a row no header bound is held
    // because it is not a bound row's, whatever shape that row was stored in.
    const underScope = lampStateQuestion(question) || (ids.length > 0 ? ids : answerIds).some((id) => scoped.has(pageKeys[Number(id) - 1] ?? ""));
    const unbound = askedLamps.length > 0 && underScope && terms.some((term) => !termOnPage(term, targetTerms) &&
      !termOnPage(term, questionTerms) && !termOnPage(term, DIAGNOSTIC_CONTEXT_TERMS) && !LAMP_FRAMING.has(term));
    const wrongRow = unbound || namesAdjacentRow || (namesOwnRow && ids.length > 0 && !citesOwnRow);
    const separatelySupported = wrongRow && faultCode !== null && ids.length > 0 && ids.every((id) =>
      citedFaultProcedureSupports(region, pages[Number(id) - 1] ?? [], faultCode, own,
        originalPages.get(pageKeys[Number(id) - 1] ?? "") ?? []));
    const claim = hasNegation(region) ? "" : faultClause(region);
    const prohibited = (claim !== "" && ids.some((id) =>
      pageProhibits(claim, originalPages.get(pageKeys[Number(id) - 1] ?? "") ?? []))) ||
      // A sentence with no marker of its own is read under the answer's citations (#6430 R6).
      (ids.length > 0 ? ids : answerIds).some((id) => dropsPageRestriction(pageKeys[Number(id) - 1] ?? ""));
    if (wrongState || prohibited || (wrongRow && !separatelySupported)) {
      for (const id of ids.length > 0 ? ids : [""]) gaps.set(id, { citationId: id, reason: "row" });
    }
  }
  return [...gaps.values()];
}

/**
 * #6020: where an answer's cited steps are not supported by the pages they cite. Deterministic
 * and deliberately a low floor, read on the model-visible text of each page:
 *   - a marker that resolves to no retrieved page is a gap;
 *   - every USABLE value (a fully recognized number + table unit) the answer assigns to a
 *     citation must be found on that page: the same value printed anywhere on it. A range
 *     printed as "0-2000 ms" counts for its two printed ends only, not for the values
 *     between them. A value the reader cannot fully recognize is not compared (#6101).
 *     A zero is a value like any other (#6049): "0 psi", "0 ms" and "0 V" are each checked.
 *     There is no exemption for a zero reading. One existed and could not be made safe: a
 *     sentence can set a value to zero in more wordings than a list can name. The redraft
 *     instruction asks the model to "verify it reads zero"; a number written as a word is
 *     not a value here (a known limit, #6100), and the same reading in digits is checked;
 *   - a sentence carrying markers whose content words appear on NONE of the pages it cites is a
 *     gap. A sentence with no content words left (only isolation/restart vocabulary) is neutral.
 *     Words of the question and of `identity` (the machine's own name) are not support while the
 *     sentence has any other word: "the press" matches every page of a press manual, so a step
 *     invented about a press would otherwise pass on the title alone.
 * It does not prove entailment: a sentence that shares a word with its page but says something
 * else about it passes.
 */
export function citationSupportGaps(
  answer: string,
  chunks: readonly PageChunk[],
  question: string,
  identity = "",
): CitationSupportGap[] {
  const rowGaps = diagnosticRowSupportGaps(answer, chunks, chunks, question);
  if (rowGaps.length > 0) return rowGaps;
  const pages = pagesByCitation(chunks).map((p) => p.map((t) => t.slice(0, MODEL_VISIBLE_CHARS)));
  const gaps: CitationSupportGap[] = [];
  const used = [...new Set([...answer.matchAll(MARKER_RE)].map((m) => m[1]))];
  const assigned = assignValues(answer, question);
  for (const id of used) {
    const page = pages[Number(id) - 1];
    if (!page) {
      gaps.push({ citationId: id, reason: "no_page" });
      continue;
    }
    const srcVals = page.flatMap((t) => findValues(t, "source"));
    // Usable values only (number + table unit); a bare "step 3" is left to the word check.
    const claims = (assigned.get(id) ?? []).filter((c) => c.usable);
    if (claims.some((c) => !srcVals.some((s) => satisfies(s, c)))) gaps.push({ citationId: id, reason: "value" });
  }
  const pageTokens = pages.map((p) => supportTerms(p.join(" ")));
  const known = new Set(supportTerms(`${question} ${identity}`));
  for (const [rs, re] of regions(answer)) {
    const region = answer.slice(rs, re);
    const ids = [...new Set([...region.matchAll(MARKER_RE)].map((m) => m[1]))].filter((id) => pages[Number(id) - 1]);
    if (ids.length === 0) continue;
    const all = supportTerms(region);
    if (all.length === 0) continue;
    const own = all.filter((t) => !known.has(t));
    const terms = own.length > 0 ? own : all;
    const cited = ids.flatMap((id) => pageTokens[Number(id) - 1]);
    if (!terms.some((t) => termOnPage(t, cited))) {
      for (const id of ids) if (!gaps.some((g) => g.citationId === id)) gaps.push({ citationId: id, reason: "terms" });
    }
  }
  return gaps;
}

/**
 * Re-derive each EMITTED citation's quote from the answer. Chunks are grouped exactly as
 * buildCitations numbers them (pagesByCitation), so [n] here is the same page the model saw
 * as [n]. A citation with no matched claimed value keeps its existing quote byte-for-byte.
 */
export function withSupportingQuotes<C extends QuotableCitation>(
  citations: readonly C[],
  chunks: readonly PageChunk[],
  answer: string,
  question: string,
): { citations: C[]; unsupportedValueCount: number; quoteFallbackCount: number } {
  const pages = pagesByCitation(chunks); // citationId n ⇔ pages[n - 1]
  let unsupportedValueCount = 0;
  let quoteFallbackCount = 0;
  const out = citations.map((c) => {
    const pageChunks = pages[Number(c.citationId) - 1];
    if (!pageChunks) return c;
    const r = supportingQuote(pageChunks, answer, c.citationId, question);
    unsupportedValueCount += r.unsupported.length;
    if (r.quote === null) {
      quoteFallbackCount += 1;
      return c;
    }
    return { ...c, quote: r.quote };
  });
  return { citations: out, unsupportedValueCount, quoteFallbackCount };
}
