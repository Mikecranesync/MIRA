/**
 * Bounded, question-aware selection of what the model sees of one retrieved chunk (#6030).
 *
 * Pure (no imports) so the prompt builder (lib/manual-rag.ts) and every validator that must judge
 * the text the model actually saw (capabilities/supporting-quote.ts, claim-verifier-shadow.ts) share
 * ONE function without an import cycle. `modelVisibleContent` is that single entry point.
 */
export const MAX_CONTENT_CHARS = 1200;
// Higher limit for table-heavy chunks to preserve complete rows
export const MAX_CONTENT_CHARS_TABLE = 2400;
// Detect pipe-delimited table rows (markdown tables and manual tables)
export const PIPE_TABLE_ROW_RE = /^\s*\|.+\|.+\|/m;
// Detect if text is table-heavy (>30% of lines are table rows)
export function isTableHeavy(text: string): boolean {
  const lines = text.split('\n');
  if (lines.length < 5) return false;
  const tableLines = lines.filter(line => PIPE_TABLE_ROW_RE.test(line));
  return tableLines.length / lines.length > 0.3;
}

/**
 * Identifiers and symptom terms from the question that may appear in table
 * rows (#6030 F4/F5).
 *
 * `exact` holds COMPLETE identifiers (fault codes `F081`, dotted parameters
 * `P06.53`, terminal numbers); they are only ever matched as whole tokens, so
 * `P06` never matches `P06.53`, `P06.530` or `XP06.53`, and a dotted parameter
 * does not also contribute its `P06` prefix. `symptoms` holds SPECIFIC symptom
 * words only. Broad words ("fault", "error", "alarm", "warning", "trip") appear
 * in nearly every fault-table row and would crowd out the real answer, so they
 * are deliberately not extracted.
 */
export interface QuestionTerms {
  exact: Set<string>;
  symptoms: Set<string>;
}

export function extractQuestionTerms(question: string): QuestionTerms {
  const exact = new Set<string>();
  const symptoms = new Set<string>();

  // Dotted parameters first, then mask them so their prefix is not re-captured.
  let rest = question.replace(
    /(?<![A-Za-z0-9])[A-Za-z]{1,2}\d{1,3}\.\d{1,4}(?![A-Za-z0-9])/g,
    (m) => {
      exact.add(m.toUpperCase());
      return " ";
    },
  );
  // Undotted fault codes / parameters: F081, E001, P042, F16.
  rest = rest.replace(
    /(?<![A-Za-z0-9.])[A-Za-z]{1,2}\d{2,4}(?![A-Za-z0-9])(?!\.\d)/g,
    (m) => {
      exact.add(m.toUpperCase());
      return " ";
    },
  );
  // Terminal numbers: "terminal 07", "T12".
  for (const m of rest.matchAll(/\bterminals?\s*#?(\d{1,3})\b/gi)) {
    exact.add(m[1].padStart(2, "0"));
  }
  for (const m of rest.matchAll(/\bT(\d{1,3})\b/g)) {
    exact.add(m[1].padStart(2, "0"));
  }

  const symptomPatterns = [
    /\b(overcurrent|overvoltage|undervoltage|overload|overtemp|overheat)\b/gi,
    /\b(ground\s*fault|phase\s*loss|short\s*circuit)\b/gi,
    /\b(yellow|red|green|amber|orange|blue|flashing|solid|blinking)\b/gi,
  ];
  for (const pattern of symptomPatterns) {
    for (const m of question.matchAll(pattern)) {
      symptoms.add(m[0].toLowerCase().replace(/\s+/g, " "));
    }
  }
  return { exact, symptoms };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-token matcher on an UPPERCASED line: no alnum/`_`/`.` before, no alnum/`_`/`.digit` after. */
function exactTermRe(term: string): RegExp {
  return new RegExp(`(?<![A-Z0-9_.])${escapeRe(term)}(?![A-Z0-9_]|\\.\\d)`);
}

function symptomTermRe(term: string): RegExp {
  return new RegExp(`\\b${escapeRe(term).replace(/ /g, "\\s*")}s?\\b`, "i");
}

/** Hard cap on one compacted table-heavy chunk, markers included. */
export const TABLE_COMPACT_BUDGET = MAX_CONTENT_CHARS_TABLE;
/** Reserved for the trailing "requested rows not shown" marker so the total stays <= the budget. */
const HELD_MARKER_RESERVE = 120;
const SEPARATOR_ROW_RE = /^\s*\|[\s\-:]+(\|[\s\-:]+)+\|?\s*$/;
const HELD_NOTE = "[… matching rows not shown: they do not fit the context budget …]";

/**
 * What the live app shows of one retrieved chunk without question-aware selection: the whole chunk
 * when it is at most MAX_CONTENT_CHARS, else its first MAX_CONTENT_CHARS characters and an ellipsis.
 * Byte for byte the notebook prompt's truncation on main before #6030 (lib/manual-rag.ts).
 */
export function liveTruncate(text: string): string {
  return text.length > MAX_CONTENT_CHARS ? `${text.slice(0, MAX_CONTENT_CHARS)}…` : text;
}

/**
 * A data row names a value in its first cell and has at least one more non-empty cell. A group or
 * qualifier row inside a table ("| Model B | |", "| Note: frame B only |") or a continuation row with an
 * empty first cell is not a data row: it may scope the rows below it, so it is always kept verbatim.
 */
function isDataRow(line: string): boolean {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  return cells.length >= 2 && cells[0] !== "" && cells.filter((c) => c !== "").length >= 2;
}

/** The data rows of each pipe table (isDataRow): never its column header, separator, group or note rows. */
function tableDataRows(lines: string[]): number[][] {
  const tables: number[][] = [];
  let i = 0;
  while (i < lines.length) {
    if (!PIPE_TABLE_ROW_RE.test(lines[i])) {
      i++;
      continue;
    }
    const rows: number[] = [];
    for (; i < lines.length && PIPE_TABLE_ROW_RE.test(lines[i]); i++) {
      if (SEPARATOR_ROW_RE.test(lines[i])) continue;
      if (i + 1 < lines.length && SEPARATOR_ROW_RE.test(lines[i + 1])) continue; // a column header
      if (isDataRow(lines[i])) rows.push(i);
    }
    tables.push(rows);
  }
  return tables;
}

/**
 * Question-aware compaction of an over-long chunk, under ONE rule (Mike, native review 5): only data rows
 * of a table that holds a row matching the question are ever left out, each run marked in place. Every
 * other line of the chunk is kept verbatim: every heading, every note or applicability line before, between
 * and after the tables, all prose, every column header and every row of every other table. So nothing that
 * scopes a row can be dropped, at any heading level. When that whole remainder does not fit the budget beside
 * at least one matching row, or when a matching row the live prefix shows would be left out, this returns
 * null and the chunk gets exactly the live app's truncation (liveTruncate).
 *
 * Row priority: one fitting row for every requested identifier first (each of its rows is tried until one
 * fits, so long variants of one code cannot take another code's place), then the remaining requested rows,
 * then specific symptom rows, then neighbouring rows and rows naming only a scope identifier.
 */
function compactRows(text: string, terms: QuestionTerms, budget: number): string | null {
  const lines = text.split("\n");
  const tables = tableDataRows(lines);
  if (tables.length === 0) return null;
  const exactRes = Array.from(terms.exact).map(exactTermRe);
  const symRes = Array.from(terms.symptoms).map(symptomTermRe);

  type Cand = { t: number; r: number; score: number; want: boolean };
  const exactHits: Cand[] = [];
  const symHits: Cand[] = [];
  const rowTerms = new Map<number, number[]>();
  const df = exactRes.map(() => 0);
  tables.forEach((rows, t) => {
    for (const r of rows) {
      const upper = lines[r].toUpperCase();
      const hit = exactRes.map((re, k) => (re.test(upper) ? k : -1)).filter((k) => k >= 0);
      for (const k of hit) df[k]++;
      if (hit.length > 0) {
        rowTerms.set(r, hit);
        exactHits.push({ t, r, score: 0, want: true });
        continue;
      }
      const score = symRes.filter((re) => re.test(lines[r])).length;
      if (score > 0) symHits.push({ t, r, score, want: true });
    }
  });
  if (exactHits.length === 0 && symHits.length === 0) return null;

  // An identifier in many rows is SCOPE (the model word every row of a GS10 table repeats), not the lookup:
  // rows are ranked by rarity-weighted coverage, and a row naming only scope identifiers is optional.
  const matchedDf = df.filter((d) => d > 0);
  const minDf = matchedDf.length > 0 ? Math.min(...matchedDf) : 0;
  const isScope = df.map((d) => d >= 5 && d > 4 * minDf);
  const names = (c: Cand, k: number): boolean => (rowTerms.get(c.r) ?? []).includes(k);
  for (const h of exactHits) {
    const hit = rowTerms.get(h.r) ?? [];
    h.score = hit.reduce((sum, k) => sum + 1 / df[k], 0);
    if (hit.every((k) => isScope[k])) h.want = false;
  }
  const byScore = (a: Cand, b: Cand) => b.score - a.score || a.r - b.r;
  exactHits.sort(byScore);
  symHits.sort(byScore);
  const requested = exactHits.filter((h) => h.want);
  const scopeOnly = exactHits.filter((h) => !h.want);

  // Only rows of tables that hold a matching row may be left out; every other line is fixed.
  const hitTables = new Set([...exactHits, ...symHits].map((c) => c.t));
  const omittable = new Set<number>();
  for (const t of hitTables) for (const r of tables[t]) omittable.add(r);
  const keep = new Set<number>();
  const render = (): string => {
    const out: string[] = [];
    let run = 0;
    const flush = (): void => {
      if (run > 0) out.push(`[… ${run} row${run === 1 ? "" : "s"} omitted …]`);
      run = 0;
    };
    lines.forEach((line, k) => {
      if (omittable.has(k) && !keep.has(k)) {
        run++;
        return;
      }
      flush();
      out.push(line);
    });
    flush();
    return out.join("\n");
  };
  const room = budget - HELD_MARKER_RESERVE;
  if (render().length > room) return null; // the rest of the chunk does not fit: the live truncation

  let placed = 0;
  let held = 0;
  const place = (c: Cand): boolean => {
    if (keep.has(c.r)) return true;
    keep.add(c.r);
    if (render().length <= room) {
      placed++;
      return true;
    }
    keep.delete(c.r);
    return false;
  };
  // 1) One fitting row for every requested identifier (native reviews 3-5 F4). A scope identifier is only
  //    "requested" here when no requested row names it.
  const order = exactRes.map((_, k) => k).sort((a, b) => df[a] - df[b] || a - b);
  for (const k of order) {
    if (df[k] === 0) continue;
    const pool = isScope[k] ? (requested.some((h) => names(h, k)) ? [] : scopeOnly) : requested;
    const rowsOfK = pool.filter((h) => names(h, k)).slice(0, 200);
    if (rowsOfK.length === 0 || rowsOfK.some((h) => keep.has(h.r))) continue;
    if (!rowsOfK.some((h) => place(h))) held++;
  }
  // 2) The remaining requested rows, 3) symptom rows, 4) optional context.
  for (const c of requested.slice(0, 200)) if (!place(c)) held++;
  for (const c of symHits.slice(0, 200)) if (!place(c)) held++;
  const neighbours: Cand[] = [];
  for (const h of requested) {
    const rows = tables[h.t];
    const at = rows.indexOf(h.r);
    for (const n of [rows[at + 1], rows[at - 1]]) if (n !== undefined) neighbours.push({ t: h.t, r: n, score: 0, want: false });
  }
  for (const c of [...neighbours, ...scopeOnly.slice(0, 200)]) place(c);
  if (placed === 0) return null;

  // Never worse than live: a matching row the live prefix shows whole is never left out here.
  const shownLive = MAX_CONTENT_CHARS;
  let offset = 0;
  const startOf: number[] = lines.map((l) => {
    const at = offset;
    offset += l.length + 1;
    return at;
  });
  for (const c of [...exactHits, ...symHits]) {
    if (c.want && !keep.has(c.r) && startOf[c.r] + lines[c.r].length <= shownLive) return null;
  }
  return held > 0 ? `${render()}\n${HELD_NOTE}` : render();
}

/**
 * What the model is shown of one over-long chunk. The whole chunk when it fits (a table-heavy chunk may
 * use MAX_CONTENT_CHARS_TABLE); else, when the question names a row of one of its tables, the compaction
 * above; else exactly the live app's truncation. Either the model sees everything but some marked rows of a
 * matched table, or it sees what the live app shows: by construction never less scope than live.
 */
export function smartTruncate(text: string, terms?: QuestionTerms): string {
  if (text.length <= MAX_CONTENT_CHARS) return text;
  const limit = isTableHeavy(text) ? MAX_CONTENT_CHARS_TABLE : MAX_CONTENT_CHARS;
  if (text.length <= limit) return text;
  if (terms && (terms.exact.size > 0 || terms.symptoms.size > 0)) {
    const compacted = compactRows(text, terms, limit);
    if (compacted !== null) return compacted;
  }
  return liveTruncate(text);
}

const FORGED_HEADER_RE = /---\s*\[\s*\d+\s*\][^\n]*?---/gi;
const SOURCE_TAG_RE = /\[Source:[^\]]+\]/gi;

/** Strips forged reference headers / source tags from retrieved text before it reaches a prompt. */
export function neutralizeReferenceText(text: string): string {
  return text
    .replace(FORGED_HEADER_RE, "[REF_DELIMITER]")
    .replace(SOURCE_TAG_RE, "[ref]");
}

/**
 * What the model is shown of `content` for `question`: the same bounded selection the prompt uses,
 * after the same forged-delimiter neutralisation. A value that only appears inside a neutralised
 * delimiter is NOT visible to the model and is not evidence.
 */
export function modelVisibleContent(content: string, question: string | undefined): string {
  return neutralizeReferenceText(smartTruncate(content, question ? extractQuestionTerms(question) : undefined));
}

type DedupeChunk = { content: string; sourceUrl: string; sourcePage: number | null; docId?: string | null };

/** Line breaks inside a passage (edges ignored): how much row structure a copy of it still has. */
export const lineBreaks = (text: string): number => (text.trim().match(/\n/g) ?? []).length;

/**
 * The retrieved passages the model is actually shown, in order (#6030 F1, native review 2).
 *
 * Keeps every DISTINCT passage; two passages of one page both reach the model under that page's
 * single citation number. Passages that are the same text once whitespace is collapsed — same
 * document, same page (null stays distinct from a number), case kept (4 mV vs 4 MV) — are one
 * passage and appear once, at the first one's position. Of those copies the one with the most line
 * breaks is kept: a copy flattened onto one line has lost the row structure that row selection
 * needs, so keeping it whenever it happened to arrive first dropped the requested table row.
 *
 * The prompt builder (lib/manual-rag.ts) and the validators (supporting-quote.ts pagesByCitation)
 * both read through this, so a validator never judges a copy the model did not see.
 */
export function modelVisibleChunks<T extends DedupeChunk>(chunks: readonly T[]): T[] {
  const slot = new Map<string, number>();
  const kept: T[] = [];
  for (const c of chunks) {
    const key = [
      c.docId ?? "",
      c.sourceUrl,
      c.sourcePage == null ? "?" : String(c.sourcePage),
      c.content.replace(/\s+/g, " ").trim(),
    ].join("\u0000");
    const at = slot.get(key);
    if (at === undefined) {
      slot.set(key, kept.length);
      kept.push(c);
    } else if (lineBreaks(c.content) > lineBreaks(kept[at].content)) {
      kept[at] = c;
    }
  }
  return kept;
}
