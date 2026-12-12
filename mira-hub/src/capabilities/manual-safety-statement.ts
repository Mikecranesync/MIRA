/**
 * Extract manual safety statements from chunk text.
 *
 * Grounded in the manual's own markers (WARNING, DANGER, CAUTION, ATTENTION,
 * SHOCK HAZARD, BURN HAZARD) and narrow prose fallback patterns matched
 * against MANUAL TEXT ONLY (never the user's question).
 *
 * Reference: Task #4508, Stranger Walk safety-notice integration.
 */
import { citationSourceKey } from './citation-source-key';
import type { ManualSafetyStatementEntry } from '@/lib/notebook-chat-types';

export interface ManualSafetyStatement {
  marker: string;
  statement: string;
}

export interface PreviouslyShownSafetyStatement {
  sourceDocId?: string | null;
  page?: number | null;
  statement: string;
}

export interface ManualSafetySelectionOptions {
  question?: string;
  answerText?: string;
  previouslyShown?: readonly PreviouslyShownSafetyStatement[];
}

interface ExtractedMarkerStatement extends ManualSafetyStatement {
  contextText: string;
  /** The statement without any trailing 'aside' lines: what the card is matched to the turn by. */
  scoreText: string;
}

// A document section heading ("SPECIFICATIONS: ", "Technical Data: ") ends a warning. A hazard
// condition or action lead-in ("Before servicing: ", "To avoid injury: ") is part of the warning
// and must stay in the card (#6472 r1 F3): a line that opens with a condition or instruction
// word is never a heading, whatever its case.
//
// #6472 r2 F3: a labelled line after the first warning sentence is one of three things.
//  - 'warning': its label names a part of the warning or the hazard ("Required Action:",
//    "Avoidance:", "HIGH VOLTAGE:"), or it is a mixed-case label whose text carries a safety
//    instruction (disconnect, lock out, do not, must). Kept, and it counts when the card is
//    matched to the turn.
//  - 'section': positive evidence of a new document section, an ALL-CAPS heading ("LUBRICATION:",
//    which may open with a prohibition of its own) or a label that names reference material
//    ("Technical Data:", "Mounting clearance:"). It ends the card.
//  - 'aside': any other mixed-case label ("What to do:", "Fan removal:"). There is no evidence
//    either way, so the line stays in the card (dropping an instruction is the worse error), but
//    it does not count when the card is matched to the turn, so a warning never looks relevant to
//    the next subject on the page (#5650).
// The shape below is the only gate to 'section', so this can only keep lines an earlier head cut.
const SECTION_HEADING_SHAPE_RE =
  /^(?:[A-Z][A-Z0-9\s/&-]{2,30}|[A-Z][A-Za-z0-9]+(?:\s+[A-Za-z0-9/&-]+){1,4}):\s/;
const WARNING_LEAD_IN_RE =
  /^(?:before|after|when|whenever|while|if|during|prior|to|always|never|do|unless|once|then|also|for|in|ensure|make|be|only|failure|use|keep|remove|disconnect|turn|wait|verify|check|avoid|stop|lock)\b/i;
const WARNING_PART_LABEL_RE =
  /\b(?:actions?|precautions?|avoid(?:ance)?|prevent(?:ion)?|consequences?|results?|effects?|hazards?|risks?|remed(?:y|ies)|responses?|instructions?|procedures?|steps?|measures?|practices?|required|requirements?|must|important|notes?|notice|safety|safe|danger|warning|caution|attention|lock[-\s]?out|tag[-\s]?out|loto|isolation|ppe|protection|emergency|first\s+aid|shock|burns?|crush|pinch|fire|explosion|arc\s+flash|entanglement|high\s+voltage|live\s+parts|hot\s+surfaces?|moving\s+parts)\b/i;
const REFERENCE_SECTION_LABEL_RE =
  /\b(?:specifications?|specs?|technical\s+data|ratings?|dimensions?|clearances?|capacit(?:y|ies)|weights?|features?|overview|introduction|description|contents|index|ordering|warranty|accessories|parts(?:\s+list)?|models?|applications?|general\s+information|tables?|figures?|appendix|chapter|torque|temperatures?|pressures?|voltages?|currents?|frequenc(?:y|ies)|lubrication|installation|maintenance|troubleshooting|operation|mounting|wiring|storage|inspection|alignment|commissioning|start[-\s]?up|disassembly|reassembly|servicing)\b/i;
const SAFETY_INSTRUCTION_TEXT_RE =
  /\b(?:disconnect|lock(?:ed)?[-\s]?out|tag(?:ged)?[-\s]?out|isolat(?:e|ed|ion)|de-?energi[sz]e|power\s+(?:off|down)|turn\s+off|shut\s+(?:off|down)|switch\s+off|unplug|discharged?|wait\s+(?:at\s+least\s+)?(?:\d+|one|two|three|four|five|ten)|do\s+not|never|must|shall|qualified|ppe|gloves|goggles|ventilat\w*|evacuate|keep\s+(?:clear|away|hands)|stay\s+clear|injur\w*|death|electrocut\w*)\b/i;
/**
 * A parameter heading line: an id followed by its bracketed name and nothing else,
 * "A092 [Auto Rstrt Tries]". A wrapped line that merely starts with an id ("TB1-24 and TB2-30
 * remain live for 5 minutes after") is part of the statement and never matches.
 */
const PARAMETER_HEADING_LINE_RE = /^[A-Z]{1,3}\d?[-.]?\d{2,4}(?:\.\d{1,3})?\s*\[[^\]\n]{1,60}\]$/;
function classifyLabelledLine(line: string): 'warning' | 'section' | 'aside' {
  if (!SECTION_HEADING_SHAPE_RE.test(line) || WARNING_LEAD_IN_RE.test(line)) return 'warning';
  const colon = line.indexOf(':');
  const label = line.slice(0, colon);
  if (WARNING_PART_LABEL_RE.test(label)) return 'warning';
  const text = line.slice(colon + 1);
  const instructs = SAFETY_INSTRUCTION_TEXT_RE.test(text);
  if (REFERENCE_SECTION_LABEL_RE.test(label)) {
    // #6472 r4 F3: a reference word in the label is not enough to cut an instruction out of the
    // warning ("SERVICING: Isolate and lock out all energy sources."). The line ends the card only
    // when it carries no safety instruction, or when its instruction is one the cited-page
    // extractor shows by itself (an all-caps prohibition, an operating note), so nothing is lost.
    // A kept line is never matched to the turn, so it cannot make the card look relevant (#5650).
    return instructs && extractAllCitedOperatingCautions(text).length === 0 ? 'aside' : 'section';
  }
  return instructs ? 'warning' : 'aside';
}

// All-caps OEM operating prohibition printed as emphasis in manual prose,
// e.g. "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE." (#6459).
const ALL_CAPS_PROHIBITION_SENTENCE_RE =
  /(?:^|[.!?\n]\s*)((?:DO\s+NOT|NEVER)\s+[A-Z0-9][A-Z0-9\s,/'°%()-]{10,220}[.!?])/g;
const ALL_CAPS_PROHIBITION_LINE_RE =
  /^\s*((?:DO\s+NOT|NEVER)\s+[A-Z0-9][A-Z0-9\s,/'°%()-]{10,220})\s*$/;

// Shared with the cited-page SQL prefilter. Keep the condition and damage
// consequence together and allow line breaks in text extracted from a PDF.
export const OPERATING_CAUTION_PATTERN = String.raw`Note(?:\s+that|:)\s+((?:setting\s+(?:the\s+)?(?:acceleration|deceleration)\s+time\s+too\s+short|disabling\s+earth\s+fault\s+\(ground\s+fault\))\s+may\s+(?:cause\s+(?:motor|drive)\s+damage|damage\s+(?:the\s+)?drive))`;
const OPERATING_CAUTION_START = new RegExp(String.raw`\b${OPERATING_CAUTION_PATTERN}\b`, 'gi');
const NUMBERED_CAUTION_ABBREVIATION = /\b(?:approx|min|max|figs?|secs?|refs?|no)$/i;
const INCOMPLETE_CAUTION_END = /\b(?:[a-z]{1,4}\d+|[ad]\.\s*c|figs?|secs?|refs?|no|approx)$/i;

// Shared with the cited-page SQL prefilter. Keep these expressions compatible
// with both Postgres ARE and JavaScript (word boundaries are added only in JS).
export const FUEL_GAS_SAFETY_PATTERN = [
  String.raw`(?:shut[\s-]*off|turn\s+off|isolate|disconnect|close)\s+(?:the\s+)?(?:main\s+|manual\s+)?(?:fuel[\s-]+)?gas\s+(?:supply|line|(?:shut[\s-]*off\s+)?valve)`,
  String.raw`(?:fuel\s+)?gas\s+(?:supply|line|valve)(?:\s+[a-z]+){0,5}\s+(?:shut[\s-]*off|isolated|disconnected)`,
  String.raw`(?:smell(?:s|ing)?\s+(?:of\s+)?(?:natural\s+gas|gas|propane)|gas\s+(?:odou?r|leaks?))`,
  String.raw`gas\s+(?:connections?|lines?|piping)[^.!?]{0,55}(?:leak[\s-]*test(?:ed|ing)?|check(?:ed)?\s+for\s+leaks?)`,
  String.raw`open\s+flame[^.!?]{0,45}(?:check|test|detect)[^.!?]{0,30}leaks?`,
  String.raw`(?:only\s+qualified|do\s+not|never)[^.!?]{0,65}purg(?:e|ing)\s+(?:the\s+)?(?:fuel[\s-]+)?gas\s+(?:line|piping|supply)`,
  String.raw`purg(?:e|ing)\s+(?:of\s+)?(?:the\s+)?(?:fuel[\s-]+)?gas\s+(?:line|piping|supply)[^.!?]{0,55}qualified\s+(?:personnel|technicians?)`,
  String.raw`(?:combustion\s+(?:and\s+ventilation\s+)?air|carbon\s+monoxide)`,
  String.raw`(?:do\s+not|never)(?:\s+(?:try|attempt)\s+to)?\s+(?:light|ignite|relight)\s+(?:any\s+appliance|(?:the\s+)?(?:pilot|burner))`,
].join('|');
const FUEL_GAS_SAFETY_TOPIC = new RegExp(String.raw`\b(?:${FUEL_GAS_SAFETY_PATTERN})\b`, 'i');
const FUEL_GAS_SAFETY_WORDING = /\b(?:always|never|do\s+not|must|shall|only\s+qualified|before\s+(?:servicing|operation|start[\s-]*up|ignition)|(?:can|may)\s+(?:cause|result\s+in)|if\s+you\s+smell)\b/i;

const SAFETY_MARKERS = [
  'WARNING',
  'DANGER',
  'CAUTION',
  'ATTENTION',
  'SHOCK HAZARD',
  'BURN HAZARD',
] as const;

/**
 * Extract ALL explicit line-opening safety marker statements from `text`,
 * preserving each statement's immediate preceding heading/context lines so
 * callers can match parameter-scoped cautions (e.g. `A092 [Auto Rstrt Tries]`
 * above `ATTENTION: ...`) and choose the most relevant warning on a
 * multi-warning page (#6459).
 */
function extractAllMarkerStatements(text: string): ExtractedMarkerStatement[] {
  const lines = text.split('\n');
  const results: ExtractedMarkerStatement[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    for (const marker of SAFETY_MARKERS) {
      // The marker must open the line, after only whitespace and bullet/icon characters, and be
      // followed by ":", "!" (ABB) or whitespace — so "XWARNING" and a marker word inside ordinary
      // prose ("displays the WARNING: ACTIVE status") never count (#4509 Codex F2).
      // End of line is a boundary too: a standalone "WARNING" heading line (#4509 Codex r5 F4).
      const markerMatch = new RegExp(`^[\\s\\-•*▪●■◆►▶⚠!]*(${marker})(?:[:!\\s]|$)`).exec(line);
      if (markerMatch) {
        // Capture up to 2 immediately preceding non-blank non-marker lines as local heading context.
        const contextLines: string[] = [];
        for (let prev = i - 1; prev >= 0 && contextLines.length < 2; prev--) {
          const prevTrimmed = lines[prev].trim();
          if (!prevTrimmed) break;
          if (SAFETY_MARKERS.some((m) => new RegExp(`^[\\s\\-•*▪●■◆►▶⚠!]*(${m})(?:[:!\\s]|$)`).test(prevTrimmed))) {
            break;
          }
          contextLines.unshift(prevTrimmed);
        }

        // Extract the statement following the marker. The prefix holds no letters, so the marker's
        // offset is found directly — no delimiter is assumed consumed.
        const markerIndex = markerMatch.index + markerMatch[0].indexOf(markerMatch[1]);
        // Drop the marker's own punctuation ("ATTENTION:" → the sentence itself).
        const afterMarker = line.substring(markerIndex + marker.length).replace(/^[\s:!\-–—]+/, '').trim();

        // Collect sentences starting from the marker line
        const statementLines: string[] = [];

        // If marker line has content after the marker, include it
        if (afterMarker) {
          statementLines.push(afterMarker);
        }

        // Continue collecting lines until a sentence boundary or meaningful gap. A standalone
        // marker may be separated from its text by up to two blank layout lines (#4509 Codex r2 F2).
        // Count actual completed sentences (up to 3) so standard 3-sentence OEM warnings
        // (e.g. Rockwell hazard + consequence + "Be sure that the area is nonhazardous before
        // proceeding.", #6307 / #4831) stay intact instead of dropping the actionable caveat.
        let sentenceCount = afterMarker ? (afterMarker.match(/[.!?](?:\s|$)/g) ?? []).length : 0;
        let start = i + 1;
        if (!afterMarker) {
          for (let gap = 0; gap < 2 && start < lines.length && !lines[start].trim(); gap++) start++;
        }
        let lastConsumed = i;
        let scoredLines: number | null = null;
        for (let j = start; j < lines.length && statementLines.join(' ').length < 500; j++) {
          const nextLine = lines[j].trim();
          if (!nextLine) break; // Stop at blank lines
          const labelled =
            statementLines.length > 0 &&
            sentenceCount >= 1 &&
            /[.!?]["')\]]*$/.test(statementLines[statementLines.length - 1])
              ? classifyLabelledLine(nextLine)
              : 'warning';
          // A bare marker followed by a line that is itself a marked statement has no text of
          // its own: it never takes that statement under its own marker (#6472 r5 F5).
          if (
            statementLines.length === 0 &&
            SAFETY_MARKERS.some((m) => new RegExp(`^[\\s\\-•*▪●■◆►▶⚠!]*(${m})[:!]\\s*\\S`).test(nextLine))
          ) {
            break;
          }
          if (
            statementLines.length > 0 &&
            (SAFETY_MARKERS.some((m) => new RegExp(`^[\\s\\-•*▪●■◆►▶⚠!]*(${m})(?:[:!\\s]|$)`).test(nextLine)) ||
              /^[•▪●■◆►▶]/.test(nextLine) ||
              labelled === 'section')
          ) {
            break;
          }
          // #6472 r4 F4: a parameter heading printed after a finished sentence ("A092 [Auto Rstrt
          // Tries]") opens the next parameter; it is never the end of this statement.
          if (
            sentenceCount >= 1 &&
            /[.!?]["')\]]*$/.test(statementLines[statementLines.length - 1] ?? '') &&
            PARAMETER_HEADING_LINE_RE.test(nextLine)
          ) {
            break;
          }
          if (labelled === 'aside' && scoredLines === null) scoredLines = statementLines.length;
          statementLines.push(nextLine);
          lastConsumed = j;
          const endsOnLine = (nextLine.match(/[.!?](?:\s|$)/g) ?? []).length;
          if (endsOnLine > 0) {
            sentenceCount += endsOnLine;
            if (sentenceCount >= 3) break;
          }
        }

        let statement = statementLines.join(' ').trim();

        // Collapse whitespace and cap at ~400 chars on sentence boundary
        statement = statement.replace(/\s+/g, ' ');
        if (statement.length > 400) {
          // Find last sentence boundary within 400 chars
          const truncated = statement.substring(0, 400);
          const lastDot = Math.max(
            truncated.lastIndexOf('.'),
            truncated.lastIndexOf('!'),
            truncated.lastIndexOf('?'),
          );
          if (lastDot > 200) {
            // Reasonable sentence boundary found
            statement = statement.substring(0, lastDot + 1);
          } else {
            statement = truncated + '...';
          }
        }

        // A marker with no statement after it is not a safety statement; keep looking.
        if (statement) {
          const scoreText = statementLines.slice(0, scoredLines ?? statementLines.length).join(' ');
          results.push({ marker, statement, contextText: contextLines.join(' '), scoreText });
          i = lastConsumed;
        }
        break;
      }
    }
  }

  return results;
}

/**
 * Check if a line starts with a safety marker (case-sensitive uppercase as printed).
 * The marker must be followed by a colon or whitespace to disambiguate from mid-word matches.
 */
function findMarkerAndStatement(text: string): ManualSafetyStatement | null {
  const first = extractAllMarkerStatements(text)[0];
  if (first) return { marker: first.marker, statement: first.statement };

  // Prose fallback patterns (narrow, MANUAL TEXT ONLY)
  return matchProseFallback(text);
}

/**
 * Prose fallback for hazards stated without explicit markers.
 *
 * Patterns matched against MANUAL TEXT ONLY (never question text):
 * 1. "hazardous voltage(s) ... present" (with variations)
 * 2. Capacitor discharge context: "capacitors ... discharged ... voltage"
 * 3. Wait-after-power-off: "wait (at least) N minutes"
 * 4. Qualified safety wording about a fuel-gas hazard
 */
function matchProseFallback(text: string): ManualSafetyStatement | null {
  // Pattern 1: Hazardous voltage(s) present
  const hazardVoltageMatch = text.match(
    /hazardous\s+voltages?\s+(?:are|remain)?\s*present/i,
  );
  if (hazardVoltageMatch) {
    // Find the sentence containing this match
    const idx = text.indexOf(hazardVoltageMatch[0]);
    // Look backwards for sentence start
    let sentenceStart = idx;
    for (let i = idx - 1; i >= 0; i--) {
      if (/[.!?]\s/.test(text.substring(i, i + 2))) {
        sentenceStart = i + 2;
        break;
      }
    }
    // Look forwards for sentence end
    let sentenceEnd = text.length;
    for (let i = idx; i < text.length; i++) {
      if (/[.!?]/.test(text[i])) {
        sentenceEnd = i + 1;
        break;
      }
    }
    const statement = text
      .substring(sentenceStart, sentenceEnd)
      .trim()
      .replace(/\s+/g, ' ')
      .substring(0, 400);
    if (statement.length > 3) {
      return {
        marker: 'WARNING (manual text)',
        statement,
      };
    }
  }

  // Pattern 2: Capacitor discharge
  const capacitorMatch = text.match(
    /capacitors?\s+(?:have\s+)?(?:been\s+)?discharged|discharged.*(?:voltage|V)/i,
  );
  if (capacitorMatch) {
    const sentences = text.split(/[.!?]/);
    for (const sentence of sentences) {
      if (sentence.toLowerCase().includes('capacitor') && sentence.toLowerCase().includes('discharged')) {
        const statement = (sentence.trim() + '.').replace(/\s+/g, ' ').substring(0, 400);
        return {
          marker: 'WARNING (manual text)',
          statement,
        };
      }
    }
  }

  // Pattern 3: Wait after power-off (flexible - can have power-off context OR in a maintenance/power-down section)
  const waitMatch = text.match(
    /wait\s+(?:at\s+least\s+)?(\d+)\s+(?:minutes?|min|mins?)/i,
  );
  if (waitMatch) {
    // Look for power-off context anywhere in the text (not just the immediate context)
    const hasContext =
      /(?:turn\s+off|power\s+off|shut\s+down|de\s*-?energize|discharge)/i.test(text);
    if (hasContext) {
      // Find the sentence containing the wait match
      const idx = text.indexOf(waitMatch[0]);
      let sentenceStart = idx;
      for (let i = idx - 1; i >= 0; i--) {
        if (/[.!?]\s/.test(text.substring(i, i + 2))) {
          sentenceStart = i + 2;
          break;
        }
      }
      let sentenceEnd = text.length;
      for (let i = idx; i < text.length; i++) {
        if (/[.!?]/.test(text[i])) {
          sentenceEnd = i + 1;
          break;
        }
      }
      const statement = text
        .substring(sentenceStart, sentenceEnd)
        .trim()
        .replace(/\s+/g, ' ')
        .substring(0, 400);
      if (statement.length > 3 && statement.toLowerCase().includes('wait')) {
        return {
          marker: 'WARNING (manual text)',
          statement,
        };
      }
    }
  }

  // Keep the complete condition and warning together. PDF line wrapping is
  // common, but text in a separate paragraph cannot supply the safety wording.
  if (!FUEL_GAS_SAFETY_TOPIC.test(text)) return null;
  for (const paragraph of text.split(/\n\s*\n/)) {
    const sentences = paragraph.trim().replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/);
    for (const statement of sentences) {
      if (statement.length > 400 || !/[.!?]$/.test(statement)) continue;
      if (FUEL_GAS_SAFETY_WORDING.test(statement) && FUEL_GAS_SAFETY_TOPIC.test(statement)) {
        return { marker: 'WARNING (manual text)', statement };
      }
    }
  }

  return null;
}

/**
 * Extract a manual safety statement from chunk text.
 *
 * Returns the marker (WARNING, CAUTION, etc.) and verbatim statement,
 * or null if no safety statement is found.
 */
export function extractManualSafetyStatement(text: string): ManualSafetyStatement | null {
  if (!text || typeof text !== 'string') {
    return null;
  }

  try {
    return findMarkerAndStatement(text);
  } catch {
    return null;
  }
}

/**
 * Only cited-page notices use this fallback. It must not compete with existing
 * warnings in retrieval ranking, Safety chapter selection, or reported notices.
 */
function extractAllCitedOperatingCautions(text: string): ManualSafetyStatement[] {
  const results: ManualSafetyStatement[] = [];
  const seen = new Set<string>();
  const pushUnique = (statement: string) => {
    const clean = statement.replace(/\s+/g, ' ').trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) return;
    seen.add(key);
    results.push({ marker: 'CAUTION (manual text)', statement: clean });
  };

  const normalized = text.replace(/\s+/g, ' ');
  const openers = [...normalized.matchAll(OPERATING_CAUTION_START)];
  for (const [index, start] of openers.entries()) {
    // A later caution cannot provide the sentence ending for an earlier note.
    const suffix = normalized.slice(start.index + start[0].length, openers[index + 1]?.index);
    for (const punctuation of suffix.slice(0, 161).matchAll(/[.!?]/g)) {
      const offset = punctuation.index;
      if (punctuation[0] === '.') {
        const before = suffix.slice(0, offset);
        const after = suffix.slice(offset + 1);
        // A dot in a parameter or a decimal, and a reference followed by its number.
        if (/^\d/.test(after) || (NUMBERED_CAUTION_ABBREVIATION.test(before) && /^\s*[+-]?\d/.test(after))) continue;
        // The first dot of a.c. or d.c. and its final dot before a continuation.
        if (/\b[ad]$/i.test(before) && /^\s*[cC]\./.test(after)) continue;
        if (/\b[ad]\.\s*c$/i.test(before) && /^\s+[a-z0-9]/.test(after)) continue;
        // An apparent end inside an identifier or abbreviation is ambiguous.
        if (INCOMPLETE_CAUTION_END.test(before) || /\b[ad]$/.test(before)) break;
      }
      pushUnique(start[1] + suffix.slice(0, offset + 1));
      break;
    }
  }

  // All-caps OEM operating prohibitions (e.g. "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.", #6459).
  for (const match of normalized.matchAll(ALL_CAPS_PROHIBITION_SENTENCE_RE)) {
    const candidate = match[1]?.trim() ?? '';
    if (!candidate || /[a-z]/.test(candidate)) continue;
    const words = candidate.match(/[A-Z]{2,}/g) ?? [];
    if (words.length >= 4) pushUnique(candidate);
  }
  for (const line of text.split('\n')) {
    const lineMatch = ALL_CAPS_PROHIBITION_LINE_RE.exec(line);
    if (!lineMatch) continue;
    const candidate = lineMatch[1].replace(/\s+/g, ' ').trim();
    if (/[a-z]/.test(candidate)) continue;
    const words = candidate.match(/[A-Z]{2,}/g) ?? [];
    if (words.length >= 4) pushUnique(candidate);
  }

  return results;
}

export function extractCitedOperatingCaution(text: string): ManualSafetyStatement | null {
  return extractAllCitedOperatingCautions(text)[0] ?? null;
}

/** The cited-source fields the helper reads (a subset of `EvidenceCitation`). */
type CitedSource = { citationId: string; docId: string; sourceTitle: string; page: number | null };
/** The retrieved-chunk fields the helper reads (a subset of `ManualChunk`). */
type PageChunk = {
  content: string;
  sourceUrl: string;
  sourcePage: number | null;
  docId?: string | null;
  pageChunkOrder?: number | null;
};

const pageKey = (c: { docId?: string | null; sourceUrl: string; sourcePage: number | null }) => citationSourceKey(c);
/** The legacy (file, page) key: how a page chunk that carries no document id is matched. */
const plainKey = (c: { sourceUrl: string; sourcePage: number | null }) => `${c.sourceUrl}::${c.sourcePage ?? ''}`;

/** Retrieved chunks grouped by page, in `buildCitations` order: citationId n is group n. */
function pageGroups(chunks: readonly PageChunk[]): PageChunk[][] {
  const byKey = new Map<string, PageChunk[]>();
  for (const c of chunks) byKey.set(pageKey(c), [...(byKey.get(pageKey(c)) ?? []), c]);
  return [...byKey.values()];
}

/**
 * The notebook (v2) pages behind `citations`, for `retrieveCitedPageChunks` (#4509 Codex F1):
 * each cited page's document, file and page, taken from a chunk retrieval returned. Pages with
 * no document id (the OEM path) or no page number are skipped.
 */
export function citedPagesFor(
  citations: readonly CitedSource[],
  chunks: readonly PageChunk[],
): Array<{ docId: string; sourceUrl: string; page: number }> {
  const groups = pageGroups(chunks);
  const out: Array<{ docId: string; sourceUrl: string; page: number }> = [];
  for (const c of citations) {
    const first = groups[Number(c.citationId) - 1]?.[0];
    if (first?.docId && first.sourcePage != null) out.push({ docId: first.docId, sourceUrl: first.sourceUrl, page: first.sourcePage });
  }
  return out;
}

/**
 * Stitch chunks from the same cited page in order, collapsing overlap between
 * consecutive chunks so a multi-sentence OEM warning split across a chunk
 * boundary (e.g. Rockwell 1766-UM001P p. 2 splitting right before
 * "Be sure that the area is nonhazardous before proceeding.", #6307 / #4831)
 * is extracted intact.
 */
export function stitchPageChunks(chunks: readonly string[]): string {
  const unique: string[] = [];
  for (const raw of chunks) {
    const c = raw.trim();
    if (!c) continue;
    // #6472 r4 F4: only a chunk repeated at the same position is overlap. The same text at a
    // later position is a second printing (the same caution under the next parameter heading)
    // and stays; a chunk supplied twice is removed by identity before it gets here.
    const prev = unique[unique.length - 1];
    if (prev !== undefined && (prev === c || prev.includes(c))) continue;
    unique.push(c);
  }
  if (unique.length <= 1) return unique[0] ?? '';
  let merged = unique[0];
  for (let i = 1; i < unique.length; i++) {
    const next = unique[i];
    const maxOverlap = Math.min(merged.length, next.length, 400);
    let forwardOverlap = 0;
    for (let len = maxOverlap; len >= 20; len--) {
      if (merged.endsWith(next.slice(0, len))) {
        forwardOverlap = len;
        break;
      }
    }
    if (forwardOverlap > 0) {
      merged = merged + next.slice(forwardOverlap);
      continue;
    }
    let reverseOverlap = 0;
    for (let len = maxOverlap; len >= 20; len--) {
      if (next.endsWith(merged.slice(0, len))) {
        reverseOverlap = len;
        break;
      }
    }
    merged = reverseOverlap > 0 ? next + merged.slice(reverseOverlap) : `${merged}\n${next}`;
  }
  return merged;
}

type OrderedPageItem = { content: string; order: number | null; seq: number };

/**
 * Order chunks belonging to a single cited page in true document reading order
 * (`pageChunkOrder` ascending) when available, so retrieval-relevance ordering
 * (e.g. middle chunk `[cidx=1]` returned ahead of top-of-page `[cidx=0]` and
 * trailing `[cidx=2]`, Round 4 4b) never stitches an earlier page header/footer
 * into the middle of a multi-sentence OEM warning.
 */
function orderSamePageItems(items: readonly OrderedPageItem[]): OrderedPageItem[] {
  const hasOrder = items.some((it) => it.order != null);
  if (!hasOrder) return [...items];
  return [...items].sort((a, b) => {
    if (a.order != null && b.order != null && a.order !== b.order) return a.order - b.order;
    if (a.order != null && b.order == null) return -1;
    if (a.order == null && b.order != null) return 1;
    return a.seq - b.seq;
  });
}

/**
 * Stitch ordered chunks from a single cited page into contiguous runs. Each run is returned by
 * itself and extracted by itself: a gap in `pageChunkOrder` is a hard boundary, so a bare marker
 * can never take its statement from a chunk that is not next to it (#6472 r3 F1, r5 F7). On a
 * page that carries positions, a chunk without one is next to nothing known and is its own run.
 */
function stitchOrderedPageRuns(items: readonly OrderedPageItem[]): string[] {
  const ordered = orderSamePageItems(items);
  const positioned = ordered.some((it) => it.order != null);
  const runs: string[][] = [];
  let current: string[] = [];
  let prevOrder: number | null = null;
  for (const item of ordered) {
    const trimmed = item.content.trim();
    if (!trimmed) continue;
    const adjacent = positioned
      ? prevOrder != null && item.order != null && item.order - prevOrder <= 1
      : true;
    if (current.length > 0 && !adjacent) {
      runs.push(current);
      current = [trimmed];
    } else {
      current.push(trimmed);
    }
    prevOrder = item.order;
  }
  if (current.length > 0) runs.push(current);
  return runs.map((run) => stitchPageChunks(run)).filter(Boolean);
}

const GENERIC_SAFETY_TOKENS = new Set([
  // Safety markers, stopwords & generic consequence boilerplate
  'warning', 'danger', 'caution', 'attention', 'notice', 'note', 'important',
  'safety', 'hazard', 'hazardous', 'risk', 'injury', 'injuries', 'personal',
  'property', 'damage', 'damaged', 'damaging', 'serious', 'severe', 'minor',
  'moderate', 'possible', 'potential', 'could', 'would', 'should', 'must',
  'shall', 'may', 'might', 'can', 'will', 'never', 'always', 'not', 'only',
  'before', 'after', 'during', 'while', 'when', 'where', 'until', 'unless',
  'without', 'with', 'from', 'into', 'onto', 'over', 'under', 'through',
  'between', 'about', 'against', 'above', 'below', 'that', 'this', 'these',
  'those', 'they', 'them', 'their', 'there', 'here', 'such', 'both', 'each',
  'every', 'other', 'some', 'any', 'all', 'more', 'most', 'less', 'also',
  'very', 'just', 'than', 'then', 'have', 'has', 'had', 'does', 'did', 'are',
  'was', 'were', 'been', 'being', 'your', 'our', 'you', 'its', 'for', 'and',
  'the', 'but', 'nor', 'yet', 'per', 'off', 'out',
  // Generic manual / compliance / procedure words
  'manual', 'page', 'section', 'chapter', 'table', 'figure', 'spec', 'specification',
  'instruction', 'guideline', 'code', 'standard', 'regulation', 'local', 'national',
  'international', 'industry', 'applicable', 'qualified', 'personnel', 'technician',
  'operator', 'authorized', 'service', 'servicing', 'maintenance', 'install',
  'installing', 'installation', 'operate', 'operating', 'operation', 'procedure',
  'proceed', 'proceeding', 'application', 'inappropriate', 'appropriate', 'proper',
  'properly', 'correct', 'correctly', 'following', 'follow', 'ensure', 'verify',
  'check', 'checking', 'inspect', 'read', 'refer', 'see', 'consider', 'considering',
  'failure', 'fail', 'result', 'cause', 'causing', 'occur', 'prevent', 'avoid',
  'allow', 'remain', 'exceed', 'require', 'requiring', 'required', 'need', 'make',
  'keep', 'use', 'used', 'using', 'function', 'parameter', 'setting', 'value', 'status',
  // Whole-equipment nouns (appear on nearly every page and answer for that machine)
  'equipment', 'machine', 'machinery', 'system', 'device', 'unit', 'product',
  'component', 'assembly', 'module', 'pump', 'drive', 'motor', 'controller',
  'heater', 'appliance', 'panel',
  // Broad generic verbs / time / qualifiers that cause cross-topic false matches
  'run', 'running', 'start', 'starting', 'startup', 'stop', 'stopping', 'open',
  'opening', 'close', 'closing', 'turn', 'turning', 'set', 'change', 'changing',
  'test', 'testing', 'work', 'working', 'try', 'trying', 'attempt', 'remove',
  'removing', 'replace', 'replacing', 'connect', 'connecting', 'disconnect',
  'disconnecting', 'adjust', 'adjusting', 'minute', 'second', 'hour', 'time',
  'few', 'short', 'long', 'high', 'low', 'maximum', 'minimum', 'normal',
  'first', 'primary', 'secondary', 'anything', 'something', 'nothing', 'what',
  'how', 'why',
]);

// #6472 r4 F6: wording that names a life-threatening mechanism keeps a marked warning on a page
// the turn cites, whatever the turn asks, exactly as the DANGER / SHOCK HAZARD / BURN HAZARD
// markers do. "Personal injury" and "equipment damage" alone are not in it (#6459, #5650).
const LETHAL_STATEMENT_RE =
  /\b(?:death|electrocution|electrocuted|arc\s+flash|explosion|hazardous\s+voltages?|carbon\s+monoxide|lethal|fatal|asphyxiation|electric(?:al)?\s+shock|risk\s+of\s+shock|shock\s+hazard|burn\s+hazard|high\s+voltage|live\s+(?:parts|terminals|circuits?|conductors?)|crush(?:ed|ing)?|entangle(?:d|ment)?|amputat(?:e|ed|ion)|suffocation|(?<!non[- ])toxic|poisonous)\b/i;

function stemToken(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.length >= 5 && lower.endsWith('ies')) return lower.slice(0, -3) + 'y';
  if (lower.length >= 5 && /(?:ses|xes|zes|ches|shes)$/.test(lower)) return lower.slice(0, -2);
  if (lower.length >= 4 && lower.endsWith('s') && !/(?:ss|us|is)$/.test(lower)) return lower.slice(0, -1);
  return lower;
}

function topicTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3) continue;
    const stemmed = stemToken(raw);
    if (stemmed.length < 3) continue;
    if (GENERIC_SAFETY_TOKENS.has(raw) || GENERIC_SAFETY_TOKENS.has(stemmed)) continue;
    out.add(stemmed);
  }
  return out;
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const tok of a) {
    if (b.has(tok)) count++;
  }
  return count;
}

function normalizeStatementKey(statement: string): string {
  return statement.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function statementQuotedInAnswer(answerText: string, statement: string): boolean {
  const normAnswer = normalizeStatementKey(answerText);
  const words = normalizeStatementKey(statement).split(' ').filter(Boolean);
  if (!normAnswer || words.length < 4) return false;
  for (let i = 0; i <= words.length - 4; i++) {
    const window = words.slice(i, i + 4);
    if (!window.some((w) => w.length >= 3 && !GENERIC_SAFETY_TOKENS.has(stemToken(w)))) continue;
    if (normAnswer.includes(window.join(' '))) return true;
  }
  return false;
}

/** Parameter or code identifiers as a manual heading prints them: A092, P09.03, F0004, C1-07. */
function parameterIds(text: string): string[] {
  return (text.match(/\b[A-Za-z]{1,3}\d?[-.]?\d{2,4}(?:\.\d{1,3})?\b/g) ?? []).map((id) => id.toLowerCase());
}

function previouslyShownKey(entry: { sourceDocId?: string | null; page?: number | null; statement: string }): string {
  return `${entry.sourceDocId ?? ''}::${entry.page ?? ''}::${normalizeStatementKey(entry.statement)}`;
}

type SafetyCandidateTier = 'explicit_marker' | 'prose_warning' | 'operating_caution';

interface SafetyCandidate {
  notice: ManualSafetyStatementEntry;
  tier: SafetyCandidateTier;
  contextText: string;
  /** What the statement is matched to the turn by; the statement itself when absent. */
  scoreText?: string;
  citationOrder: number;
  seq: number;
}

const sentenceKeys = (statement: string): string[] =>
  statement.split(/(?<=[.!?])\s+/).map(normalizeStatementKey).filter(Boolean);

/** True when `longer` opens with all the words of `shorter` and goes on: one text cut short. */
export function statementOpensWith(longer: string, shorter: string): boolean {
  const b = normalizeStatementKey(shorter);
  return b !== '' && normalizeStatementKey(longer).startsWith(`${b} `);
}

/** True when `shorter` is the opening words, or a run of whole sentences, of `longer`. */
export function coversWholeSentences(longer: string, shorter: string): boolean {
  if (!normalizeStatementKey(shorter)) return false;
  if (statementOpensWith(longer, shorter)) return true;
  const long = sentenceKeys(longer);
  const short = sentenceKeys(shorter);
  for (let i = 0; i + short.length <= long.length; i++) {
    if (short.every((s, k) => long[i + k] === s)) return true;
  }
  return false;
}

/** How severe a printed marker is, for consolidating one statement printed under two of them. */
const markerSeverity = (marker: string): number =>
  marker === 'DANGER' ? 4 : marker === 'SHOCK HAZARD' || marker === 'BURN HAZARD' ? 3 : marker === 'WARNING' ? 2 : 1;

const tierRank = (tier: SafetyCandidateTier): number =>
  tier === 'explicit_marker' ? 0 : tier === 'prose_warning' ? 1 : 2;

interface TurnScoring {
  answerText: string;
  questionTokens: Set<string>;
  answerTokens: Set<string>;
  turnIds: Set<string>;
  previouslyShownKeys: Set<string>;
}

/** The turn a card is matched to, or null when the caller gave neither a question nor an answer. */
function turnScoring(options?: ManualSafetySelectionOptions): TurnScoring | null {
  if (!(options?.question?.trim() || options?.answerText?.trim())) return null;
  const questionText = options?.question ?? '';
  const answerText = options?.answerText ?? '';
  return {
    answerText,
    questionTokens: topicTokens(questionText),
    answerTokens: topicTokens(answerText),
    turnIds: new Set(parameterIds(`${questionText} ${answerText}`)),
    previouslyShownKeys: new Set((options?.previouslyShown ?? []).map(previouslyShownKey)),
  };
}

/**
 * One candidate against one turn: its priority bucket and relevance score, or null when the turn
 * has nothing to do with it. The selector and the cited-page read rank by this same function, so
 * the read cannot discard the candidate the selector would have chosen (#6472 r2 F1).
 */
function scoreCandidate(
  candidate: SafetyCandidate,
  turn: TurnScoring,
): { priorityBucket: number; relevanceScore: number } | null {
  const { answerText, questionTokens, answerTokens, turnIds, previouslyShownKeys } = turn;
  const stmtTokens = topicTokens(candidate.scoreText ?? candidate.notice.statement);
  const ctxTokens = topicTokens(candidate.contextText);
  const qStmtOverlap = overlapCount(stmtTokens, questionTokens);
  const aStmtOverlap = overlapCount(stmtTokens, answerTokens);
  const qCtxOverlap = overlapCount(ctxTokens, questionTokens);
  const aCtxOverlap = overlapCount(ctxTokens, answerTokens);
  const quoted = statementQuotedInAnswer(answerText, candidate.notice.statement);

  const isExplicitLethal =
    candidate.tier === 'explicit_marker' &&
    (candidate.notice.marker === 'DANGER' ||
      candidate.notice.marker === 'SHOCK HAZARD' ||
      candidate.notice.marker === 'BURN HAZARD' ||
      LETHAL_STATEMENT_RE.test(candidate.notice.statement));
  const isLethalProse =
    candidate.tier === 'prose_warning' && LETHAL_STATEMENT_RE.test(candidate.notice.statement);
  const isGenericNotice = candidate.tier === 'explicit_marker' && stmtTokens.size === 0;

  const headingIds = parameterIds(candidate.contextText);
  const headingNamed = headingIds.some((id) => turnIds.has(id));
  const strongAnswerMatch =
    quoted ||
    headingNamed ||
    (aStmtOverlap >= 2 && stmtTokens.size > 0 && aStmtOverlap / stmtTokens.size >= 0.4) ||
    (qCtxOverlap + aCtxOverlap > 0 && (aStmtOverlap > 0 || isGenericNotice));
  const directTopicMatch = qStmtOverlap > 0 || strongAnswerMatch;

  // A life-safety statement on a page this turn cites is never dropped for having been shown
  // before; anything else repeats only when this turn is about it, by its question, its answer
  // or its heading (#6472 r1 F2).
  const alreadyShown = previouslyShownKeys.has(previouslyShownKey(candidate.notice));
  if (alreadyShown && !isExplicitLethal && !isLethalProse && !directTopicMatch && qCtxOverlap === 0) {
    return null;
  }

  // A generic notice printed under a parameter heading belongs to that parameter: it is
  // relevant when the turn names the parameter and not otherwise. With no such heading there is
  // nothing to judge it by, so it stays (#6472 r1 F4).
  const genericFallback = isGenericNotice && headingIds.length === 0;
  if (!isExplicitLethal && !directTopicMatch && !genericFallback && !isLethalProse) {
    return null;
  }

  return {
    priorityBucket: isExplicitLethal ? 0 : directTopicMatch ? 1 : 2,
    relevanceScore: (quoted ? 6 : 0) + qStmtOverlap * 4 + aStmtOverlap * 2 + qCtxOverlap * 2 + aCtxOverlap,
  };
}

/**
 * #6472 r2 F1: the rank of one cited-page chunk for this turn, lowest first, for the cited-page
 * read to apply before its per-page budget. It is the selector's own order (priority bucket,
 * relevance, tier) for the best statement in the chunk; a chunk whose statements the turn has
 * nothing to do with ranks after every chunk it does. With no turn, explicit warnings come first.
 */
export function citedPageChunkRank(
  options: ManualSafetySelectionOptions = {},
): (row: { content: string; docId?: string | null; page?: number | null }) => number[] {
  const turn = turnScoring(options);
  return (row) => {
    let best: number[] | null = null;
    const consider = (hit: ManualSafetyStatement, tier: SafetyCandidateTier, contextText = '', scoreText?: string) => {
      const candidate: SafetyCandidate = {
        notice: {
          kind: 'manual_safety_statement',
          marker: hit.marker,
          statement: hit.statement,
          sourceDocId: row.docId ?? '',
          sourceCitationId: '',
          sourceTitle: '',
          page: row.page ?? null,
        } as ManualSafetyStatementEntry,
        tier,
        contextText,
        scoreText,
        citationOrder: 0,
        seq: 0,
      };
      const score = turn ? scoreCandidate(candidate, turn) : { priorityBucket: 0, relevanceScore: 0 };
      const rank = score ? [score.priorityBucket, -score.relevanceScore, tierRank(tier)] : [3, 0, tierRank(tier)];
      if (!best || compareRanks(rank, best) < 0) best = rank;
    };
    for (const m of extractAllMarkerStatements(row.content)) consider(m, 'explicit_marker', m.contextText, m.scoreText);
    const prose = matchProseFallback(row.content);
    if (prose) consider(prose, 'prose_warning');
    for (const caution of extractAllCitedOperatingCautions(row.content)) consider(caution, 'operating_caution');
    return best ?? [4, 0, 0];
  };
}

/**
 * Every statement the cited-page extractors find in `text`, as one comparable string. The
 * cited-page read grows a window of adjacent chunks while this keeps changing (#6472 r4 F1).
 */
export function safetyStatementSignature(text: string): string {
  const parts = extractAllMarkerStatements(text).map((m) => `${m.marker}\u0000${m.contextText}\u0000${m.statement}`);
  const prose = matchProseFallback(text);
  if (prose) parts.push(`${prose.marker}\u0000${prose.statement}`);
  for (const c of extractAllCitedOperatingCautions(text)) parts.push(`${c.marker}\u0000${c.statement}`);
  return parts.join('\u0001');
}

/** Lexicographic order of two ranks from `citedPageChunkRank`: negative when `a` comes first. */
export function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Select a notice from the pages behind the emitted citations (#4508, #6459).
 * Citation IDs follow the same page grouping as `buildCitations`.
 *
 * When `options.question` or `options.answerText` is provided, candidates from
 * every cited page (including multiple markers on one page and all-caps
 * operating prohibitions) are scored for topical relevance so an unrelated
 * page-1 warning is skipped rather than masking a relevant caution or repeating
 * across unrelated turns in the same thread. When `options` is omitted, keeps
 * strict citation-order tier precedence (explicit marker > prose > caution).
 */
export function manualSafetyStatementForCitations(
  citations: readonly CitedSource[],
  chunks: readonly PageChunk[],
  pageChunks: readonly PageChunk[] = [],
  options?: ManualSafetySelectionOptions,
): ManualSafetyStatementEntry | null {
  const groups = pageGroups(chunks);
  // The rest of each cited page (#4509 Codex F1) joins ONLY a page retrieval already returned, so
  // it can add text to a cited page but never a new page or a shifted citation number.
  const index = new Map(groups.map((g, i) => [pageKey(g[0]), i] as const));
  // A page chunk with no document id (a caller that predates doc-bound reads) matches by file+page, but
  // only when exactly ONE retrieved document owns that page: it is never guessed between two.
  const plain = new Map<string, number[]>();
  groups.forEach((g, i) => plain.set(plainKey(g[0]), [...(plain.get(plainKey(g[0])) ?? []), i]));
  let seq = 0;
  const pages: OrderedPageItem[][] = groups.map((g) =>
    g.map((c) => ({ content: c.content, order: c.pageChunkOrder ?? null, seq: seq++ })),
  ); // citationId n ⇔ pages[n - 1]
  for (const c of pageChunks) {
    const i = c.docId ? index.get(pageKey(c)) : plain.get(plainKey(c))?.length === 1 ? plain.get(plainKey(c))![0] : undefined;
    if (i === undefined) continue;
    // The page read returns chunks retrieval also returned. The same chunk (same text, and the
    // same position when both carry one) is one chunk, not a repeat on the page.
    const order = c.pageChunkOrder ?? null;
    const text = c.content.trim();
    const same = pages[i].find((it) => it.content.trim() === text && (it.order === null || order === null || it.order === order));
    if (same) {
      if (same.order === null) same.order = order;
      continue;
    }
    pages[i].push({ content: c.content, order, seq: seq++ });
  }
  const ordered = [...citations].sort((a, b) => Number(a.citationId) - Number(b.citationId));

  const collected: SafetyCandidate[] = [];
  let candidateSeq = 0;
  for (const c of ordered) {
    const rawItems = pages[Number(c.citationId) - 1] ?? [];
    const orderedItems = orderSamePageItems(rawItems);
    const orderedContents = orderedItems.map((it) => it.content);
    const contents =
      orderedItems.length > 1
        ? [...stitchOrderedPageRuns(orderedItems), ...orderedContents]
        : orderedContents;
    // #6472 r3 F4: keep distinct heading/marker contexts through scoring so
    // byte-identical generic warnings under different parameter headings (e.g.
    // A091 and A092 on one page) each compete on their own heading before a
    // single displayed card is selected.
    const seenOnPage: Array<{ marker: string; norm: string; normCtx: string; severity: number; candidate: SafetyCandidate }> = [];
    const addCandidate = (
      hit: ManualSafetyStatement,
      tier: SafetyCandidateTier,
      contextText = '',
      scoreText?: string,
    ) => {
      const norm = normalizeStatementKey(hit.statement);
      if (!norm) return;
      const normCtx = normalizeStatementKey(contextText);
      // #6472 r4 F5 / r5 F5: a marker, its statement and its context always come from one
      // printed occurrence. The SAME statement under two markers is one card, the more severe
      // occurrence. A statement that only contains another one is a different statement and
      // keeps its own marker: "Keep clear of the rotor." is inside "You do not need to keep
      // clear of the rotor." and means the opposite.
      const severity = tier === 'explicit_marker' ? markerSeverity(hit.marker) : 0;
      const sameContext = (prevCtx: string) => !normCtx || prevCtx === normCtx;
      for (const prev of seenOnPage) {
        if (prev.norm === norm && prev.marker === hit.marker && prev.normCtx === normCtx) return;
        if (severity > 0) {
          if (prev.severity === 0 || !sameContext(prev.normCtx)) continue;
          if (prev.norm === norm) {
            if (severity > prev.severity) {
              prev.candidate.notice.marker = hit.marker;
              prev.candidate.notice.statement = hit.statement;
              prev.candidate.contextText = contextText;
              prev.candidate.scoreText = scoreText;
              prev.marker = hit.marker;
              prev.severity = severity;
            }
            return;
          }
          // The same marker over the same opening words is one warning read twice (the page
          // and one of its chunks): the copy cut short is dropped, nothing is relabelled.
          if (prev.marker === hit.marker && statementOpensWith(prev.candidate.notice.statement, hit.statement)) return;
          continue;
        }
        // Unmarked text is dropped only as whole sentences of a statement already kept.
        if (sameContext(prev.normCtx) && coversWholeSentences(prev.candidate.notice.statement, hit.statement)) return;
      }
      const marker = hit.marker;
      const kept = severity;
      const candidate: SafetyCandidate = {
        notice: {
          kind: 'manual_safety_statement',
          marker,
          statement: hit.statement,
          sourceDocId: c.docId,
          sourceCitationId: c.citationId,
          sourceTitle: c.sourceTitle,
          page: c.page,
        },
        tier,
        contextText,
        scoreText,
        citationOrder: Number(c.citationId),
        seq: candidateSeq++,
      };
      seenOnPage.push({ marker, norm, normCtx, severity: kept, candidate });
      collected.push(candidate);
    };

    for (const content of contents) {
      for (const m of extractAllMarkerStatements(content)) {
        addCandidate({ marker: m.marker, statement: m.statement }, 'explicit_marker', m.contextText, m.scoreText);
      }
    }
    for (const content of contents) {
      const prose = matchProseFallback(content);
      if (prose) addCandidate(prose, 'prose_warning');
    }
    for (const content of contents) {
      for (const caution of extractAllCitedOperatingCautions(content)) {
        addCandidate(caution, 'operating_caution');
      }
    }
  }

  if (collected.length === 0) return null;

  const turn = turnScoring(options);
  if (!turn) {
    collected.sort(
      (a, b) =>
        tierRank(a.tier) - tierRank(b.tier) ||
        a.citationOrder - b.citationOrder ||
        a.seq - b.seq,
    );
    return collected[0].notice;
  }

  const scored: Array<{ candidate: SafetyCandidate; priorityBucket: number; relevanceScore: number }> = [];
  for (const candidate of collected) {
    const score = scoreCandidate(candidate, turn);
    if (score) scored.push({ candidate, ...score });
  }

  if (scored.length === 0) return null;

  scored.sort(
    (a, b) =>
      a.priorityBucket - b.priorityBucket ||
      b.relevanceScore - a.relevanceScore ||
      tierRank(a.candidate.tier) - tierRank(b.candidate.tier) ||
      a.candidate.citationOrder - b.candidate.citationOrder ||
      a.candidate.seq - b.candidate.seq,
  );
  return scored[0].candidate.notice;
}
