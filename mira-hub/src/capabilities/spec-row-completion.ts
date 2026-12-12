/**
 * #6532 / #6368: deterministic completion of dense spec-table power rows.
 *
 * The answer prompt already asks the model to report every power and current
 * row of a module's table, and the model sometimes drops some (SM 1232: 1.8 W
 * kept, 80 mA and 45 mA dropped). This step runs on the complete draft: when
 * the question asks for power or current draw and the answer quotes a value
 * from one table's power rows in a cited excerpt, the table's other power rows
 * whose values the answer lacks are appended verbatim with that excerpt's [n].
 *
 * Bounded on purpose: only excerpts the answer cites, only the table (between
 * "Table X-n" headings) the answer already quotes from, only rows whose label
 * is a power or current row, never a value already in the answer. Rows are
 * quoted as written, so a multi-column row keeps its columns.
 */

import { citationSourceKey } from "@/capabilities/citation-source-key";
import { modelVisibleChunks, neutralizeReferenceText } from "@/capabilities/context-selection";

/** `order` is the passage's physical position on its page (pageChunkOrder), when known. */
export type CitedExcerpt = { n: number; content: string; order?: number | null };

/**
 * The passages the model was shown, each with the `[n]` manual-rag's buildGroundedContext gave it:
 * the same model-visible dedupe, per-source numbering, character limit and neutralisation
 * (#6543 R1 F2). A cut passage loses its last, possibly partial, line.
 */
export function citedExcerpts<C extends { content: string; docId?: string | null; sourceUrl: string; sourcePage: number | null; pageChunkOrder?: number | null }>(chunks: C[], maxChars: number): CitedExcerpt[] {
  const visible = modelVisibleChunks(chunks);
  const idx = new Map<string, number>();
  for (const c of visible) if (!idx.has(citationSourceKey(c))) idx.set(citationSourceKey(c), idx.size + 1);
  return visible.map((c) => {
    const cut = c.content.length > maxChars;
    const shown = cut ? c.content.slice(0, maxChars).split("\n").slice(0, -1).join("\n") : c.content;
    return { n: idx.get(citationSourceKey(c))!, content: neutralizeReferenceText(shown), order: c.pageChunkOrder ?? null };
  });
}

const POWER_ASK = /\b(power|current)\s*(draw|consumption|requirements?|loss|dissipation|usage)\b|\bhow much (power|current)\b/i;
const POWER_ROW = /^(power\s+(dissipation|loss|consumption)\b.*|current\s+consumption\b.*|from\s+\+?\d+(\.\d+)?\s*V\s*DC\b.*)$/i;
const TABLE_HEADING = /^Table\s+[A-Z]?-?\d+/i;
const VALUE = /(\d+(?:\.\d+)?)\s*(mA|W|A)\b/g;
/** A module designation such as "SM 1232" or "CM 1241" (letters, then a 3-4 digit number). */
const MODULE = /\b([A-Z]{2,4})\s?-?(\d{3,4})\b/g;

type Table = { heading: string | null; text: string; rows: string[]; modules: Set<string> };

const values = (text: string): string[] => [...text.matchAll(VALUE)].map((m) => `${m[1]} ${m[2]}`);
const modules = (text: string): Set<string> => new Set([...text.matchAll(MODULE)].map((m) => `${m[1]}${m[2]}`.toUpperCase()));
const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

function has(text: string, value: string): boolean {
  const [num, unit] = value.split(" ");
  return new RegExp(`(?<![\\d.])${num!.replace(".", "\\.")}\\s*${unit}\\b`).test(text);
}

function tables(content: string): Table[] {
  const out: { heading: string | null; lines: string[] }[] = [{ heading: null, lines: [] }];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (TABLE_HEADING.test(line)) out.push({ heading: line, lines: [] });
    out[out.length - 1]!.lines.push(line);
  }
  return out.map((t) => ({
    heading: t.heading,
    text: t.lines.join("\n"),
    rows: t.lines.filter((l) => POWER_ROW.test(l) && values(l).length > 0),
    modules: modules(t.lines.join("\n")),
  }));
}

/** The row's supply or condition, e.g. "SM Bus" or "+5 V DC": what tells two equal values apart. */
function qualifier(row: string): string {
  const paren = row.match(/\(([^)]*)\)/);
  if (paren) return squash(paren[1]!);
  const from = row.match(/^from\s+(\+?\d+(?:\.\d+)?\s*V\s*DC)/i);
  return from ? squash(from[1]!) : "";
}

type Clause = { text: string; q: string; modules: Set<string> };

/**
 * The answer's clauses (split at sentence ends, semicolons and lines), each with the modules it is
 * about: its own, or those of the heading line above it when it names none (#6543 R2 F1, F7).
 */
function clauses(answer: string): Clause[] {
  const out: Clause[] = [];
  let heading = new Set<string>();
  for (const line of answer.split(/\n+/)) {
    const own = modules(line);
    if (own.size > 0 && !/\[\d+\]/.test(line) && values(line).length === 0) heading = own;
    for (const text of line.split(/;|(?<=[.!?])\s+/).map((t) => t.trim()).filter(Boolean)) {
      const m = modules(text);
      out.push({ text, q: squash(text), modules: m.size > 0 ? m : own.size > 0 ? new Set<string>() : heading });
    }
  }
  return out;
}

/** Passages of one cited page, in physical order; read together only when that order is known (#6543 R2 F4). */
function pageTexts(passages: readonly CitedExcerpt[]): string[] {
  const orders = passages.map((p) => p.order);
  const known = orders.every((o) => typeof o === "number") && new Set(orders).size === orders.length;
  if (passages.length > 1 && !known) return passages.map((p) => p.content);
  return [[...passages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((p) => p.content).join("\n")];
}

/** The answer with the missing rows appended, or null when nothing is missing or the match is ambiguous. */
export function completeSpecRows(question: string, answer: string, excerpts: readonly CitedExcerpt[]): string | null {
  if (!POWER_ASK.test(question)) return null;
  const byN = new Map<number, CitedExcerpt[]>();
  for (const ex of excerpts) byN.set(ex.n, [...(byN.get(ex.n) ?? []), ex]);
  const parts = clauses(answer);
  const groups: string[] = [];
  for (const [n, passages] of byN) {
    const all = pageTexts(passages).flatMap(tables);
    const done = new Set<Table>();
    for (const anchor of parts) {
      // #6543 R1 F1 / R2 F1: one clause cites [n], is about exactly one module, and quotes one of its power values.
      if (!anchor.text.includes(`[${n}]`) || anchor.modules.size !== 1) continue;
      const [module] = [...anchor.modules];
      const matches = all.filter((t) => t.modules.has(module!) && t.rows.some((r) => values(r).some((v) => has(anchor.text, v))));
      if (matches.length !== 1 || done.has(matches[0]!)) continue;
      const table = matches[0]!;
      done.add(table);
      // #6543 R1 F3 / R2 F3: a row is present only in a clause about this module (or citing [n] and naming
      // no module); when another row shares its value, the same clause must name the row's supply.
      const about = parts.filter((c) => (c.modules.size === 0 ? c.text.includes(`[${n}]`) : c.modules.has(module!)));
      // #6543 R2 F6: a row with one value per model column is never appended, since its column cannot be named.
      const missing = table.rows.filter((r) => {
        if (values(r).length !== 1) return false;
        const shared = table.rows.some((o) => o !== r && values(o).some((v) => values(r).includes(v)));
        const q = qualifier(r);
        return !about.some((c) => values(r).some((v) => has(c.text, v)) && (!shared || (q !== "" && c.q.includes(q))));
      });
      if (missing.length === 0) continue;
      const label = [table.heading, module].filter(Boolean).join(", ");
      groups.push(`Also listed in ${label}: ${missing.map((r) => `${r} [${n}]`).join("; ")}.`);
    }
  }
  if (groups.length === 0) return null;
  return `${answer}\n\n${groups.join("\n")}`;
}
