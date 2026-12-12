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
import { modelVisibleChunks } from "@/capabilities/context-selection";

export type CitedExcerpt = { n: number; content: string };

/**
 * The excerpts the model saw, each with the `[n]` manual-rag's buildGroundedContext gave it:
 * the same model-visible dedupe and the same per-source, first-appearance numbering.
 */
export function citedExcerpts<C extends { content: string; docId?: string | null; sourceUrl: string; sourcePage: number | null }>(chunks: C[]): CitedExcerpt[] {
  const visible = modelVisibleChunks(chunks);
  const idx = new Map<string, number>();
  for (const c of visible) if (!idx.has(citationSourceKey(c))) idx.set(citationSourceKey(c), idx.size + 1);
  return visible.map((c) => ({ n: idx.get(citationSourceKey(c))!, content: c.content }));
}

const POWER_ASK = /\b(power|current)\s*(draw|consumption|requirements?|loss|dissipation|usage)\b|\bhow much (power|current)\b/i;
const POWER_ROW = /^(power\s+(dissipation|loss|consumption)\b.*|current\s+consumption\b.*|from\s+\+?\d+(\.\d+)?\s*V\s*DC\b.*)$/i;
const TABLE_HEADING = /^Table\s+[A-Z]?-?\d+/i;
const VALUE = /(\d+(?:\.\d+)?)\s*(mA|W|A)\b/g;

function values(row: string): string[] {
  return [...row.matchAll(VALUE)].map((m) => `${m[1]} ${m[2]}`);
}

function answerHas(answer: string, value: string): boolean {
  const [num, unit] = value.split(" ");
  return new RegExp(`(?<![\\d.])${num!.replace(".", "\\.")}\\s*${unit}\\b`).test(answer);
}

function tables(content: string): string[][] {
  const out: string[][] = [[]];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (TABLE_HEADING.test(line)) out.push([]);
    out[out.length - 1]!.push(line);
  }
  return out;
}

/** The answer with the missing rows appended, or null when nothing is missing. */
export function completeSpecRows(question: string, answer: string, excerpts: readonly CitedExcerpt[]): string | null {
  if (!POWER_ASK.test(question)) return null;
  const added: string[] = [];
  for (const ex of excerpts) {
    if (!answer.includes(`[${ex.n}]`)) continue;
    for (const table of tables(ex.content)) {
      const rows = table.filter((l) => POWER_ROW.test(l) && values(l).length > 0);
      if (!rows.some((r) => values(r).some((v) => answerHas(answer, v)))) continue;
      for (const r of rows) if (!values(r).some((v) => answerHas(answer, v))) added.push(`${r} [${ex.n}]`);
    }
  }
  if (added.length === 0) return null;
  return `${answer}\n\nAlso listed in the same table: ${added.join("; ")}.`;
}
