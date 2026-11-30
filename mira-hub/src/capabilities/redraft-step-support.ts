/**
 * #6047 / #6049: the step-support rule for a redraft, third version ("r3"). Deterministic: it compares words, numbers
 * and tags; it does not understand meaning and cannot prove that a page supports a sentence.
 *
 * RECORD ONLY. Nothing in the product serves or stops an answer on this rule's verdict. It is run beside the enforced
 * source-support check so that its verdicts can be measured (see redraft-step-support-shadow.ts).
 *
 * The default is inverted: a redraft passes only when every clause of it is positively accounted for as (a) page step
 * text bound to ONE statement of a cited excerpt, (b) a closed lead-in frame, (c) a closed safety phrase taken from
 * the fixed redraft instruction, or (d) a pointer at steps the redraft already accounted for. Anything else is a gap.
 * The third version added three narrow ways of being accounted for: a name shortened by a word the question or the
 * machine identity names, when exactly one name on the excerpts fits; a lead-in frame fused to page step text by a
 * closed link word; and the pointer clause.
 *
 * This file is a port of the reviewed design prototype and is pinned row by row to that prototype's verdicts, reasons
 * and counts (__tests__/redraft-step-support.corpus.test.ts). Shared helpers of supporting-quote.ts are imported
 * read-only. The result holds reason codes and counts only, never a word of the redraft.
 */
import { pagesByCitation, tableUnit } from "./supporting-quote";

export const REDRAFT_STEP_SUPPORT_RULE = "r3" as const;

/** The chunks a turn retrieved: the same shape citationSupportGaps takes. */
type PageChunks = Parameters<typeof pagesByCitation>[0];
export type StepSupportReason = "no_page" | "terms" | "value" | "identifier" | "restriction" | "unbound" | "budget" | "error";
export type StepSupportGap = { citationId: string | null; reason: StepSupportReason };
export type StepSupportCounts = { clauses_page: number; clauses_lead_in: number; clauses_safety: number; clauses_pointer: number; clauses_unaccounted: number };

export function emptyStepSupportCounts(): StepSupportCounts {
  return { clauses_page: 0, clauses_lead_in: 0, clauses_safety: 0, clauses_pointer: 0, clauses_unaccounted: 0 };
}

const WORK_BUDGET = 4_000_000;
// a redraft longer than this is not read at all: about seven times the source text a turn can carry (12 excerpts of 1,200 characters)
const MAX_ANSWER_CHARS = 100_000;
class Budget extends Error {}

// ───────────────────────── closed word lists ─────────────────────────
const set = (s: string) => new Set(s.trim().split(/\s+/));
const FUNCTION = set(`a an the of to in is are was were be been being am it its this that these those for with by at as so
  you your yours we our i he she they them their there here which who whom whose what will shall should would could can may
  might must do does did done has have had having also too very just than using via please now first next finally lastly
  afterwards afterward means indicates shows show`);
const PRONOUN = set("it them");
const DETERMINER = set("the a an this that these those its your all any both each every");
const NUMBER_WORD = new Map(Object.entries({
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", fifteen: "15", twenty: "20", thirty: "30", sixty: "60",
}));
const UNIT_ALIAS = new Map(Object.entries({
  millisecond: "ms", milliseconds: "ms", msec: "ms", msecs: "ms", lbft: "lb·ft", lbin: "lb·in", newton: "N", newtons: "N", n: "N",
  bars: "bar", degc: "°C", degf: "°F", volt: "V", vdc: "VDC", vac: "VAC", ma: "mA", nm: "N·m", kpa: "kPa", mpa: "MPa", psi: "psi",
}));
const OBSERVE = set("check checks checked checking inspect inspects inspected inspecting verify verifies verified verifying confirm confirms confirmed confirming examine examined examining ensure ensures ensured ensuring");
const TORQUE = set("torque torques torqued torquing tighten tightens tightened tightening");
const TIME_WORD = set("hour hours day days week weeks month months year years shift shifts cycle cycles start starts use uses time");
const FREQ_ADV = new Map(Object.entries({ daily: "day", weekly: "week", monthly: "month", yearly: "year", annually: "year", hourly: "hour" }));
const NOT_ADVERB = set("only supply apply assembly reply rely multiply early family");
const NEG_AUX = set("do does did must should shall can may will could would");
const NEG_ONE = set("not never cannot can't don't dont no avoid without prohibited forbidden");
const IRREGULAR = new Map(Object.entries({ held: "hold", worn: "wear", broken: "break", torn: "tear", bent: "bend", bled: "bleed", shut: "shut" }));
const GENERIC_MACHINE = ["machine", "equipment", "unit", "system", "press"];
const REF_PREP = set("on in from into onto");
/** The end of a statement may be left out when it starts with one of these (a purpose or manner tail), at "and"/"or"/"then", at a labelled part, or at a condition word. */
// the end of a statement may be left out only when it opens with a purpose word; "with power isolated", "at zero pressure", "in accordance with the permit", "by a qualified electrician" are conditions in the shape of a manner tail and are kept
const TAIL_START = set("to for so");
/** Page labels: the word before a colon that opens a new statement-like part ("Cause: ...", "Note: ..."). A closed list. */
/** "Fault ZX-451: ...", "Step 3: ...": a label word, its code, a colon. */
const LABEL_CODE = set("fault error alarm code step warning section item");
const LABEL = set("cause causes note notes warning caution danger action actions remedy solution fix symptom symptoms important tip result check procedure steps effect reason");

/** Words are compared by stem (plural, -ed, -ing). There is no matching on the first letters of a word. */
function stem(w: string): string {
  const irregular = IRREGULAR.get(w);
  if (irregular) return irregular;
  let s = w.replace(/'s$/, "");
  const vowel = (x: string) => /[aeiouy]/.test(x);
  if (s.length > 4 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 3 && /(?:ch|sh|x|ss|z)es$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !/(?:ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith("ing") && vowel(s.slice(0, -3))) s = s.slice(0, -3);
  else if (s.length > 3 && s.endsWith("ed") && !s.endsWith("eed") && vowel(s.slice(0, -2))) s = s.slice(0, -2);
  else if (s.length > 5 && s.endsWith("ive")) s = s.slice(0, -3);
  if (/([b-df-hj-np-tv-z])\1$/.test(s) && !/(?:ll|ss)$/.test(s)) s = s.slice(0, -1);
  if (s.length >= 3 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

// ───────────────────────── lexing ─────────────────────────
type Lex = { s: string; lc: string; punct: boolean };
type Kind = "w" | "n" | "v" | "g" | "m" | "p" | "adv";
type Tok = {
  t: string; k: Kind;
  gap: boolean;   // a function word or punctuation stands between the previous token and this one
  bnd: boolean;   // a boundary (punctuation or and/or/but/then) stands before this token
  sb: boolean;    // that boundary is a strong one: a colon, dash, heading or label (a place where a clause may start)
  coord: boolean; // that boundary includes and/or/then
  or: boolean;    // that boundary includes "or"
  seg: number;    // index of the punctuation-delimited segment
  run: number;
  fw: string;     // the first function word standing between the previous token and this one ("" when none)
  comma: boolean; // the boundary before this token is a bare comma and nothing else
  ing?: boolean;  // the word is an -ing form ("Loosening the gland nut" names an action; it is not the instruction "Loosen the gland nut")
  lab: boolean;   // the boundary before this token opens a labelled part ("Cause: ...") or a new line item after a number or tag
};

const LEX_RE = /\u0001|[\p{L}\p{N}](?:[\p{L}\p{N}.,/%'°·-]*[\p{L}\p{N}%])?|[,;:()|!?.—–]|(?<=\s)-(?=\s)/gu;

function normalizeText(text: string): string {
  // a range written with an en dash between two digits ("steps 1–2", "4–20 mA") is the range written with a hyphen
  return text.replace(/(\d)–(?=\d)/g, "$1-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\bN\s?[·.‑-]\s?m\b/g, "Nm")
    .replace(/\b(?:ft[·-]lbs?|lbs?[·-]ft|ft lbs?)(?![\p{L}])/giu, "lbft")
    .replace(/\b(?:in[·-]lbs?|lbs?[·-]in)(?![\p{L}])/giu, "lbin")
    .replace(/°\s?C\b/g, " degC ")
    .replace(/°\s?F\b/g, " degF ")
    .replace(/\bE-stop/gi, "Estop")
    .replace(/,(?=\p{L})/gu, ", ")
    .replace(/(\p{L})[-/](?=\p{L})/gu, "$1 ");
}

function lex(text: string): Lex[] {
  const out: Lex[] = [];
  for (const m of normalizeText(text).matchAll(LEX_RE)) {
    const s = m[0];
    out.push({ s, lc: s.toLowerCase(), punct: !/[\p{L}\p{N}]/u.test(s) && s !== "\u0001" });
  }
  return out;
}

function num(s: string): string {
  let t = s;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) t = t.replace(/,/g, "");
  else t = t.replace(",", ".");
  const n = Number(t);
  return Number.isFinite(n) ? String(n) : s;
}
const NUM_RE = /^\d+(?:[.,]\d+)*$/;
const RANGE_RE = /^(\d+(?:[.,]\d+)?)[-–](\d+(?:[.,]\d+)?)$/;
const unitOf = (l: Lex | undefined): string | null => (l && !l.punct ? (tableUnit(l.s) ?? UNIT_ALIAS.get(l.lc) ?? null) : null);

/** Tokens of one stretch of text. `clause` keeps pronouns as wildcards and drops machine referents. */
function tokens(lexemes: Lex[], clause: boolean, referents: Set<string> | null): Tok[] {
  const out: Tok[] = [];
  let gap = false, bnd = false, coord = false, or = false, seg = 0, sb = false, fw = "", commas = 0, others = 0, lab = false;
  const push = (t: string, k: Kind) => {
    out.push({ t, k, gap: gap || bnd, bnd, sb, coord, or, seg, run: 0, fw, comma: bnd && commas > 0 && others === 0, lab });
    gap = false; bnd = false; coord = false; or = false; sb = false; fw = ""; commas = 0; others = 0; lab = false;
  };
  const numeric = (value: string, i: number): number => {
    const next = lexemes[i + 1];
    const unit = unitOf(next);
    if (unit && !(next.lc === "in" && lexemes[i + 2] && DETERMINER.has(lexemes[i + 2].lc))) { push(`${value}|${unit}`, "v"); return i + 1; }
    if (next && (next.lc === "times" || next.lc === "x")) { push(`x${value}`, "v"); return i + 1; }
    push(value, "n");
    return i;
  };
  for (let i = 0; i < lexemes.length; i++) {
    const l = lexemes[i];
    const next = lexemes[i + 1];
    const w = l.lc;
    if (l.s === "\u0001") { bnd = true; others++; seg++; continue; }
    if (!clause && next?.s === ":" && LABEL.has(w) && out.length) { bnd = true; lab = true; others++; seg++; }
    if (!clause && out.length && !gap && !bnd && /^\p{Lu}\p{Ll}+$/u.test(l.s) && (out[out.length - 1].k === "n" || out[out.length - 1].k === "g")) { bnd = true; sb = true; lab = true; others++; seg++; }
    if (l.punct) { bnd = true; seg++; if (l.s === ",") commas++; else others++; if (!clause && i > 0 && ((l.s === ":" && LABEL.has(lexemes[i - 1].lc)) || (/^[:—–-]$/.test(l.s) && i > 1 && /\d/.test(lexemes[i - 1].lc) && LABEL_CODE.has(lexemes[i - 2].lc)))) { sb = true; lab = true; } continue; }
    if (w === "and" || w === "or" || w === "but" || w === "plus" || w === "then") { bnd = true; coord = true; others++; if (w === "or") or = true; continue; }
    if (clause && referents && DETERMINER.has(w) && next && referents.has(next.lc)) {
      // "the press", "on the machine": the machine itself, not a part of it
      let j = i + 1;
      while (lexemes[j + 1] && referents.has(lexemes[j + 1].lc)) j++;
      const last = out[out.length - 1];
      if (last && !gap && !bnd && last.k === "w" && REF_PREP.has(last.t)) out.pop();
      gap = true; push("REF", "p"); gap = true;
      i = j; continue;
    }
    if (RANGE_RE.test(w)) { const r = RANGE_RE.exec(w)!; i = numeric(`${num(r[1])}-${num(r[2])}`, i); continue; }
    if (NUM_RE.test(w)) { i = numeric(num(w), i); continue; }
    if (/^\d+\/\d+$/.test(w)) { i = numeric(w, i); continue; }
    const dashed = /^(\d+)-(\p{L}+)$/u.exec(l.s);
    if (dashed && !tableUnit(dashed[2])) { push(num(dashed[1]), "n"); push(stem(dashed[2].toLowerCase()), "w"); continue; }
    const tight = /^(\d+(?:[.,]\d+)?(?:[-–]\d+(?:[.,]\d+)?)?)([\p{L}%°][\p{L}·%°-]*)$/u.exec(l.s);
    if (tight) {
      const unit = tableUnit(tight[2]) ?? UNIT_ALIAS.get(tight[2].toLowerCase()) ?? null;
      const value = RANGE_RE.test(tight[1]) ? tight[1].replace(RANGE_RE, (_m, a, b) => `${num(a)}-${num(b)}`) : num(tight[1]);
      if (unit) { push(`${value}|${unit}`, "v"); continue; }
      if (tight[2].toLowerCase() === "x") { push(`x${value}`, "v"); continue; }
      push(w.replace(/-/g, ""), "g");
      continue;
    }
    if (/\d/.test(w)) { push(w.replace(/-/g, ""), "g"); continue; }
    if (w === "%") { continue; }
    const nw = NUMBER_WORD.get(w);
    if (nw !== undefined) { i = numeric(nw, i); continue; }
    if (w === "twice") { push("x2", "v"); continue; }
    if (w === "thrice") { push("x3", "v"); continue; }
    // restriction markers
    if (w === "not" && next?.lc === "until") { push("ONLYAFTER", "m"); i++; continue; }
    if (NEG_AUX.has(w) && next?.lc === "not") { push("NOT", "m"); i++; continue; }
    if (NEG_ONE.has(w)) { push("NOT", "m"); continue; }
    if (w === "only") {
      if (next && /^(?:if|when|where)$/.test(next.lc)) { push("ONLYIF", "m"); i++; continue; }
      if (next && /^(?:after|once)$/.test(next.lc)) { push("ONLYAFTER", "m"); i++; continue; }
      if (next?.lc === "then") { continue; }
      push("ONLY", "m"); continue;
    }
    if (w === "if" || w === "when" || w === "whenever") { push("IF", "m"); continue; }
    if (w === "in" && next?.lc === "case") { push("IF", "m"); i++; continue; }
    // conditions that do not use "if": "so long as", "as long as", "provided (that)", "providing (that)"
    if ((w === "so" || w === "as") && next?.lc === "long" && lexemes[i + 2]?.lc === "as") { push("ONLYIF", "m"); i += 2; continue; }
    if ((w === "provided" || w === "providing") && next && (next.lc === "that" || DETERMINER.has(next.lc) || PRONOUN.has(next.lc))) { push("ONLYIF", "m"); if (next.lc === "that") i++; continue; }
    if (w === "unless") { push("UNLESS", "m"); continue; }
    if (w === "until" || w === "till") { push("UNTIL", "m"); continue; }
    if (w === "before") { push("BEFORE", "m"); continue; }
    if (w === "prior" && next?.lc === "to") { push("BEFORE", "m"); i++; continue; }
    if (w === "after" || w === "once") { push("AFTER", "m"); continue; }
    if (w === "following") { if (lexemes[i - 1]?.lc === "the") { gap = true; continue; } push("AFTER", "m"); continue; }
    if (w === "while" || w === "whilst" || w === "during") { push("WHILE", "m"); continue; }
    if (w === "maximum" || w === "max") { push("LIM:max", "m"); continue; }
    if (w === "minimum" || w === "min") { push("LIM:min", "m"); continue; }
    if (/^exceed(?:s|ed|ing)?$/.test(w)) { push("LIM:exceed", "m"); continue; }
    if (w === "below") { push("LIM:below", "m"); continue; }
    if (w === "above") { push("LIM:above", "m"); continue; }
    if (w === "within") { push("LIM:within", "m"); continue; }
    if (w === "at" && next?.lc === "least") { push("LIM:atleast", "m"); i++; continue; }
    if (w === "at" && next?.lc === "most") { push("LIM:atmost", "m"); i++; continue; }
    if (w === "up" && next?.lc === "to") { push("LIM:atmost", "m"); i++; continue; }
    if ((w === "less" || w === "fewer") && next?.lc === "than") { push("LIM:less", "m"); i++; continue; }
    if ((w === "more" || w === "greater") && next?.lc === "than") { push("LIM:more", "m"); i++; continue; }
    if (w === "every" || w === "each") {
      if (next && (NUM_RE.test(next.lc) || NUMBER_WORD.has(next.lc) || TIME_WORD.has(next.lc))) { push("FREQ", "w"); continue; }
      gap = true; continue;
    }
    const freq = FREQ_ADV.get(w);
    if (freq) { push("FREQ", "w"); push(stem(freq), "w"); continue; }
    if (w === "make" && next?.lc === "sure") { push("observe", "w"); i++; continue; }
    if (clause && PRONOUN.has(w)) { push("PRON", "p"); continue; }
    if (FUNCTION.has(w)) { gap = true; if (!fw) fw = w; continue; }
    if (OBSERVE.has(w)) { push("observe", "w"); continue; }
    if (TORQUE.has(w)) { push("torqu", "w"); continue; }
    if (/^[A-Z]{2,5}$/.test(l.s) && next && /^\d+$/.test(next.lc) && !unitOf(lexemes[i + 2]) && lexemes[i + 2]?.lc !== "times") {
      push(w + next.lc, "g"); i++; continue;
    }
    if (w.length > 4 && w.endsWith("ly") && !NOT_ADVERB.has(w)) { push(w, "adv"); continue; }
    push(stem(w), "w");
    if (w.length > 5 && w.endsWith("ing")) out[out.length - 1].ing = true;
  }
  // "do not X unless C" is "X only if C"; "do not X until C" is "X only after C"
  for (let i = 0; i < out.length; i++) {
    if (out[i].t !== "NOT") continue;
    for (let j = i + 1; j < out.length; j++) {
      if (out[j].t === "NOT") break;
      if (out[j].t === "UNLESS" || out[j].t === "UNTIL") {
        out[j].t = out[j].t === "UNLESS" ? "ONLYIF" : "ONLYAFTER";
        const removed = out.splice(i, 1)[0];
        if (out[i]) { out[i].gap ||= removed.gap; out[i].bnd ||= removed.bnd; out[i].coord ||= removed.coord; }
        i--;
        break;
      }
    }
  }
  let run = -1;
  for (let i = 0; i < out.length; i++) {
    const t = out[i], p = out[i - 1];
    const solo = (x: Tok) => x.k === "v" || x.k === "m" || x.k === "adv" || x.k === "p";
    if (!p || t.gap || solo(t) || solo(p)) run++;
    t.run = run;
  }
  return out;
}

// ───────────────────────── page statements ─────────────────────────
type Marker = { at: number; cls: string; gov: Set<number>; span: number[] };
type Stmt = { toks: Tok[]; pos: Map<string, number[]>; markers: Marker[]; runEnd: number[]; runStart: number[]; num?: number };
const CONDITION = set("ONLYIF ONLYAFTER ONLY IF UNLESS UNTIL BEFORE AFTER WHILE");

function buildStmt(text: string): Stmt | null {
  const toks = tokens(lex(text), false, null);
  if (!toks.length) return null;
  const pos = new Map<string, number[]>();
  toks.forEach((t, i) => { const a = pos.get(t.t); if (a) a.push(i); else pos.set(t.t, [i]); });
  const runEnd: number[] = [], runStart: number[] = [];
  toks.forEach((t, i) => { runEnd[t.run] = i; if (runStart[t.run] === undefined) runStart[t.run] = i; });
  const markers: Marker[] = [];
  toks.forEach((t, i) => {
    if (t.k !== "m") return;
    const gov = new Set<number>();
    const span: number[] = [];
    if (t.t === "NOT") { toks.forEach((x, j) => { if (j !== i && x.seg >= t.seg) gov.add(j); }); }
    else if (t.t.startsWith("LIM:")) { toks.forEach((x, j) => { if (j !== i && x.seg === t.seg) gov.add(j); }); }
    else if (CONDITION.has(t.t)) {
      for (let j = i + 1; j < toks.length && toks[j].seg === t.seg && !CONDITION.has(toks[j].t); j++) span.push(j);
      let before = false;
      for (let j = i - 1; j >= 0 && toks[j].seg === t.seg; j--) if (toks[j].k !== "m") before = true;
      const spanEnd = span.length ? span[span.length - 1] : i;
      const hasLater = toks.some((x, j) => j > spanEnd && x.seg > t.seg);
      if (before) { for (let j = i - 1; j >= 0 && toks[j].seg === t.seg; j--) gov.add(j); }
      else if (i === 0 || toks.slice(0, i).every((x) => x.k === "m")) { toks.forEach((_x, j) => { if (j > spanEnd) gov.add(j); }); }
      else if (t.coord && hasLater) { toks.forEach((x, j) => { if (j > spanEnd && x.seg > t.seg) gov.add(j); }); }
      else { for (let j = 0; j < i; j++) gov.add(j); }
    } else return;
    markers.push({ at: i, cls: t.t, gov, span });
  });
  return { toks, pos, markers, runEnd, runStart };
}

function statementsOf(content: string): Stmt[] {
  // an excerpt is read at the length the model was shown: pagesByCitation's texts are already bounded,
  // so cutting them again would drop the end of an excerpt the scrubber lengthened (#6213 R3 F6)
  let text = content.replace(/\r/g, "");
  // where the excerpt was cut (modelVisibleEvidence's mark), the word the cut touches on its line may go
  // on past it ("24 m" of "24 mm", "24 V" of "24 V DC"), so this reader drops it; a word that ends a
  // sentence before a space, or a line the cut follows, stays whole (#6213 R5)
  text = text.replace(/(\S*)([^\S\n]*)\uE000$/u, (_m, w: string, gap: string) => (gap && /[.!?;:]$/.test(w) ? w : ""));
  // the printed list number is not a value, but it is kept beside the statement: a numeric step reference of the redraft is checked against it
  text = text.replace(/(^|\n)[ \t]*(?:(\d{1,2})[.)]|[-*•])[ \t]+/g, (_m, a: string, n?: string) => `${a}\u0002${n ? `\u0003${n}\u0003` : ""} `);
  text = text.replace(/([.:;!?])[ \t]+(\d{1,2})[.)][ \t]+(?=\p{L})/gu, "$1 \u0002\u0003$2\u0003 ");
  text = text.replace(/\n[ \t]*\n/g, " \u0002 ").replace(/\n/g, " ");
  const out: Stmt[] = [];
  for (const block0 of text.split("\u0002")) {
    const nm = /^\u0003(\d+)\u0003/.exec(block0);
    const block = nm ? block0.slice(nm[0].length) : block0;
    let first = true;
    for (const s of block.split(/(?<=[.!?])\s+|;/)) {
      const st = buildStmt(s);
      if (!st) continue;
      if (first && nm) st.num = Number(nm[1]);
      first = false;
      out.push(st);
    }
  }
  return out;
}

// ───────────────────────── binding one group of clause tokens to one statement ─────────────────────────
type Cand = { cid: string; si: number; st: Stmt; P: number[] };
type Name = { key: string; seq: string[] };
/** `loose` is set only while a failed clause is being diagnosed: the name, clause-start and gap rules are then left out, to tell which kind of word did not bind. */
type Ctx = { work: number; loose: boolean; ref: Set<string>; qi: Set<string>; scope: Scope };

function legal(st: Stmt, T: Tok[], P: number[], ctx: Ctx): boolean {
  const inP = new Set(P);
  const { toks, runEnd } = st;
  // a statement that opens with an -ing form names an activity (a heading, or the subject of a warning); it does not support the bare instruction
  if (P[0] === 0 && toks[0].ing && !T[0].ing) return false;
  if (!ctx.loose) {
    // a name is taken whole: every word of a touched run is used (a leading count such as "four" may be left out)
    let last = -1;
    for (const p of P) {
      const r = toks[p].run;
      if (r === last) continue;
      last = r;
      let j = st.runStart[r];
      while (j < runEnd[r] && toks[j].k === "n" && toks[j].t !== "0" && !inP.has(j)) j++;
      const from = j;
      let whole = true;
      for (; j <= runEnd[r]; j++) if (!inP.has(j)) { whole = false; break; }
      if (whole) continue;
      // A shortened name. The word left out is a part tag or a plain word (never a number, a zero, a value) that the
      // question or the machine identity names, so the reader already holds it; the first word of a run that opens a statement or a part is
      // kept (it may be the action) and is not counted as a word of the name; the last word of the name is kept (the drive gearbox is not the
      // drive gearbox oil level); and no OTHER name on the excerpts in scope holds all the kept words.
      const own = nameKey(toks, st.runStart[r], runEnd[r]);
      for (let x = from; x <= runEnd[r]; x++) {
        const t = toks[x];
        if (inP.has(x)) continue;
        const kindOk = t.k === "g" || t.k === "w";
        if (!kindOk) return false;
        if (!ctx.qi.has(t.t)) return false;
        const opens = st.runStart[r] === 0 || toks[st.runStart[r]].bnd;
        if (x === from && opens) return false;
        // the name the left-out word belongs to: its stretch of the run, which ends at a preposition or a quantifier ("... oil level | through ...",
        // "... filter element | every 4000 hours"; the lexer reads a frequency word as the token FREQ), and which does not take in the opening word of the statement or part
        const floor = opens ? Math.min(from + 1, x) : from;
        let lo = x, hi = x;
        if (NAME_CUT.has(t.t)) return false;
        while (lo > floor && !NAME_CUT.has(toks[lo - 1].t)) lo--;
        while (hi < runEnd[r] && !NAME_CUT.has(toks[hi + 1].t)) hi++;
        if (!inP.has(hi)) return false;
        const kept: string[] = [], tags: string[] = [];
        for (let y = lo; y <= hi; y++) { if (inP.has(y)) kept.push(toks[y].t); if (toks[y].k === "g") tags.push(toks[y].t); }
        if (!kept.length) return false;
        for (const pg of ctx.scope) for (const nm of pg.names) {
          ctx.work++;
          if (nm.key === own) continue;
          // a part tag belongs to one part: a name that carries the tag of this name is the same part named again (a heading), not a rival
          if (tags.some((g) => nm.seq.includes(g))) continue;
          // a rival: another name that holds every kept word
          if (kept.every((k) => nm.seq.includes(k))) return false;
        }
      }
    }
  }
  if (!ctx.loose) {
    // a clause starts where the statement starts, after a heading, label, colon or dash inside it, or where a condition starts;
    // never at a comma or "and" (the second half of a page sentence does not stand without the first), unless the first part is a fronted condition
    let a = P[0];
    while (a > st.runStart[toks[a].run] && toks[a - 1].k === "n" && toks[a - 1].t !== "0") a--; // a left-out leading count
    const fronted = toks[a].bnd && toks[0].k === "m" && CONDITION.has(toks[0].t);
    if (!(a === 0 || toks[a].sb || fronted || toks[a].k === "m" || toks[a - 1].k === "m" || toks.slice(0, a).every((t) => t.k === "adv" || t.k === "m"))) return false;
  }
  // The left-out end of a statement is a purpose tail ("to clear the fault"), a further part after "and", "or" or
  // "then", a labelled part ("Cause: ..."), or a condition (which the restriction check then decides). It is never a predicate ("... is
  // hazardous", "... may release hot oil") and never what follows a bare comma, a dash, a colon or a bracket ("... - risk of hot oil release").
  {
    let e = P[P.length - 1] + 1;
    while (e < toks.length && toks[e].k === "adv") e++;
    if (e < toks.length && !((toks[e].bnd && (toks[e].coord || toks[e].lab)) || toks[e].k === "m" || (!toks[e].bnd && TAIL_START.has(toks[e].fw)))) return false;
  }
  if (ctx.loose) return true;
  let ti = 0; // index into T of the token matched at P[i]
  const real: number[] = [];
  T.forEach((t, i) => { if (t.k !== "p") real.push(i); });
  {
    // "Loosen and remove the packing" is not "Loosen the gland nut and remove the packing"
    let partStart = 0;
    for (let i = 0; i + 1 < P.length; i++) {
      if (!T[real[i + 1]].bnd) continue;
      let oneRun = true;
      for (let x = partStart; x <= i; x++) if (toks[P[x]].run !== toks[P[partStart]].run) oneRun = false;
      if (oneRun) for (let j = P[i] + 1; j < P[i + 1]; j++) if (toks[j].k !== "adv") return false;
      partStart = i + 1;
    }
  }
  for (let i = 0; i + 1 < P.length; i++) {
    ti = real[i];
    const a = P[i], b = P[i + 1];
    if (b === a + 1) continue;
    let pronoun = false, referent = false; // a pronoun, or a name for the machine, stands between the two clause tokens
    for (let x = ti + 1; x < real[i + 1]; x++) { if (T[x].t === "PRON") pronoun = true; else referent = true; }
    // skipped tokens, minus dropped modifiers of b's run, minus adverbs
    const R: number[] = [];
    for (let j = a + 1; j < b; j++) { if (toks[j].run === toks[b].run) continue; if (toks[j].k === "adv") continue; R.push(j); }
    if (!R.length) continue;
    const afterR = R[R.length - 1] + 1;
    const oneRun = toks[R[0]].run === toks[R[R.length - 1]].run && toks[R[0]].k !== "m";
    if (pronoun && oneRun) continue;
    if (referent && oneRun && R.every((j) => ctx.ref.has(toks[j].t))) continue;
    // what is left out between two kept words ends at a comma, semicolon or "and", and is either whole parts of the statement or
    // everything after the opening word of its part ("Inspect [the hose for wear] and the connector for looseness").
    // Leaving out only the END of a part would let what follows read onto the part before it ("Torque the cover bolts and the manifold bolts to 38 Nm").
    if (!toks[afterR].bnd) return false;
    if (toks[R[0]].bnd) continue;
    let ps = a;
    while (ps > 0 && !toks[ps].bnd) ps--;
    const head = P.filter((q) => q >= ps && q <= a && toks[q].k !== "m" && toks[q].k !== "adv");
    if (head.length && head.every((q) => toks[q].run === toks[head[0]].run)) continue;
    return false;
  }
  return true;
}

/** The key of a name: its words, without a count in front. */
function nameKey(toks: Tok[], start: number, end: number): string {
  let j = start;
  while (j < end && toks[j].k === "n" && toks[j].t !== "0") j++;
  let key = "";
  for (; j <= end; j++) key += `${toks[j].t} `;
  return key;
}
function namesOf(stmts: Stmt[]): Name[] {
  const seen = new Map<string, Name>();
  for (const st of stmts)
    for (let r = 0; r < st.runEnd.length; r++) {
      if (st.runStart[r] === undefined) continue;
      const key = nameKey(st.toks, st.runStart[r], st.runEnd[r]);
      if (!seen.has(key)) seen.set(key, { key, seq: key.trim().split(" ") });
    }
  return [...seen.values()];
}
/** Prepositions that are counting words in this rule (they are not in the function-word list): a name ends in front of one. */
const NAME_CUT = set("from through into onto over under behind between against around across along near inside outside off within beneath beside toward towards past on upon about above among FREQ");

function embed(st: Stmt, T: Tok[], ctx: Ctx): number[] | null {
  const need = T.filter((t) => t.k !== "p");
  if (!need.length) return null;
  const first = st.pos.get(need[0].t);
  if (!first) return null;
  for (const t of need) if (!st.pos.has(t.t)) return null;
  const tryFrom = (start: number): number[] | null => {
    const P = [start];
    for (let k = 1; k < need.length; k++) {
      const list = st.pos.get(need[k].t)!;
      let found = -1;
      for (const q of list) { ctx.work++; if (q > P[k - 1]) { found = q; break; } }
      if (found < 0) return null;
      P.push(found);
    }
    return P;
  };
  for (const start of first) {
    if (ctx.work > WORK_BUDGET) throw new Budget();
    const P = tryFrom(start);
    if (!P) break;
    if (legal(st, T, P, ctx)) return P;
  }
  // right-anchored attempt: latest positions
  const P: number[] = new Array(need.length);
  let limit = st.toks.length;
  for (let k = need.length - 1; k >= 0; k--) {
    const list = st.pos.get(need[k].t)!;
    let found = -1;
    for (let x = list.length - 1; x >= 0; x--) { ctx.work++; if (list[x] < limit) { found = list[x]; break; } }
    if (found < 0) return null;
    P[k] = found; limit = found;
  }
  return legal(st, T, P, ctx) ? P : null;
}

type Scope = { cid: string; stmts: Stmt[]; index: Map<string, number[]>; names: Name[] }[];

/** True when the nearest statement at or above `si` that carries a tag of the same family (the letters in front of the number) as one of `tags` carries none of `tags`: the step stands under another fault, alarm or part of that family. */
function underOtherTag(page: Scope[number], si: number, tags: string[], ctx: Ctx): boolean {
  const family = (g: string) => g.replace(/[-\d].*$/, "");
  for (const f of new Set(tags.map(family))) {
    for (let i = si; i >= 0; i--) {
      ctx.work++;
      const same = page.stmts[i].toks.filter((t) => t.k === "g" && family(t.t) === f);
      if (!same.length) continue;
      if (!same.some((t) => tags.includes(t.t))) return true;
      break;
    }
  }
  return false;
}

function bind(T: Tok[], scope: Scope, ctx: Ctx, max = 6): Cand[] {
  // every token is bound, values, counts and a zero included (#6049)
  const need = T.filter((t) => t.k !== "p");
  const out: Cand[] = [];
  if (!need.length) return out;
  ctx.scope = scope;
  for (const page of scope) {
    let rare: number[] | null = null;
    for (const t of need) {
      const list = page.index.get(t.t);
      if (!list) { rare = null; break; }
      if (!rare || list.length < rare.length) rare = list;
    }
    if (!rare) continue;
    for (const si of rare) {
      if (ctx.work > WORK_BUDGET) throw new Budget();
      ctx.work += 4;
      const P = embed(page.stmts[si], T, ctx);
      if (P) { out.push({ cid: page.cid, si, st: page.stmts[si], P }); if (out.length >= max) return out; }
    }
  }
  return out;
}

/** Clause 7: a condition, limit or prohibition on the bound statement is kept. */
function restrictionKept(c: Cand, neighbours: { P: number[]; then: boolean; before: boolean }[], selfThen: boolean, ref: Set<string>): boolean {
  const mine = new Set(c.P);
  const union = new Set(c.P);
  for (const n of neighbours) for (const p of n.P) union.add(p);
  const touches = (s: Set<number>, idx: Iterable<number>) => { for (const i of idx) if (s.has(i)) return true; return false; };
  for (const m of c.st.markers) {
    // a restriction applies to a clause only when the clause kept the restriction word, something it governs, or part of its condition
    if (!(mine.has(m.at) || touches(mine, m.gov) || touches(mine, m.span))) continue;
    if (m.cls === "NOT" || m.cls.startsWith("LIM:")) { if (!mine.has(m.at)) return false; continue; }
    const spanOk = (s: Set<number>) => {
      const need = m.span.filter((i) => c.st.toks[i].k !== "adv" && !ref.has(c.st.toks[i].t));
      if (!need.length) return true;
      // every counting word of the condition is kept; where the page gives alternatives with "or", each is kept whole or left out whole, and one is kept
      const groups: number[][] = [];
      for (const i of need) { if (!groups.length || c.st.toks[i].or) groups.push([]); groups[groups.length - 1].push(i); }
      let whole = 0;
      for (const g of groups) { const hit = g.filter((i) => s.has(i)).length; if (hit === g.length) whole++; else if (hit > 0) return false; }
      return whole > 0;
    };
    if (union.has(m.at) && spanOk(union) && (m.gov.size === 0 || touches(union, m.gov))) continue;
    // "A, then B" keeps "A before B"; "B, then A" keeps "A after B"
    const spanSet = new Set(m.span);
    const onlySpan = (P: number[]) => P.every((p) => spanSet.has(p));
    let ok = false;
    for (const n of neighbours) {
      const nSet = new Set(n.P);
      if (m.cls === "BEFORE") {
        if (!n.before && n.then && onlySpan(n.P) && spanOk(nSet) && touches(mine, m.gov) && !touches(mine, m.span)) ok = true; // I am A, next is "then B"
        if (n.before && selfThen && onlySpan(c.P) && spanOk(mine) && touches(nSet, m.gov) && !touches(nSet, m.span)) ok = true; // I am "then B", previous is A
      }
      if (m.cls === "AFTER" || m.cls === "ONLYAFTER") {
        if (n.before && selfThen && onlySpan(n.P) && spanOk(nSet) && touches(mine, m.gov) && !touches(mine, m.span)) ok = true; // previous is B, I am "then A"
        if (!n.before && n.then && onlySpan(c.P) && spanOk(mine) && touches(nSet, m.gov) && !touches(nSet, m.span)) ok = true; // I am B, next is "then A"
      }
    }
    if (!ok) return false;
  }
  return true;
}

// ───────────────────────── closed safety phrases (derived from the fixed redraft instruction) ─────────────────────────
type AtomType = "iso" | "zero" | "restart" | "note" | "before";
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// every repeat inside a pattern is bounded ({0,4}): an unbounded prefix such as (and )* costs the square of a flood of that word
function atomPatterns(referentWords: string[]): { type: AtomType; re: RegExp; slot?: boolean }[] {
  const alt = [...new Set([...GENERIC_MACHINE, ...referentWords])].map(esc).join("|");
  const M = `(?:it|(?:the|this|your|that)(?: (?:${alt}))+)`;
  const SITE = `(?:the|your|its) site(?:'s)? (?:own )?(?:lockout|lockout[/ -]tagout|loto)(?: \\(loto\\))? procedure`;
  const SITESFX = `(?: under ${SITE})?`;
  const PFX = `(?:(?:and|then|so|but) )?(?:(?:with|once|after|when|while|only after|only once|only when) )?`;
  const P_ADJ = `(?:(?:stored|residual|hydraulic|system|trapped) ){0,4}`;
  const STATEV = `(?:stopped|isolated|locked out|locked and tagged out|de-?energi[sz]ed|shut down|tagged out)`;
  const ZERO = `(?:zero|0(?:\\.0+)?(?: ?(?:psig|psi|bar|kpa|mpa|volts|vac|vdc|v))?)`;
  const ZSUBJ = `(?:it|(?:the )?${P_ADJ}pressure|(?:the )?voltage|the (?:(\\w+) )?gauge)`;
  const ZREAD = `(?:reads?|is at|is verified at|is verified to be|is|shows?|has dropped to|drops to|has fallen to|falls to)`;
  const HANDS = `(?:fitting|bolt|component)s?`;
  const HVERB = `(?:loosen(?:ed|ing)?|adjust(?:ed|ing)?|remov(?:ed|e|ing))`;
  const src: [AtomType, string, boolean?][] = [
    ["note", `the (?:excerpts?|manual|source|page) (?:gives?|provides?|has|have|states?|describes?) no (?:isolation|restart|lockout)(?: or (?:isolation|restart))? (?:procedure|steps?)`],
    ["note", `the (?:excerpts?|manual|source|page) (?:does|do) not (?:give|describe|state|say|provide) (?:an? )?(?:isolation|restart|lockout)(?: or (?:isolation|restart))? procedure`],
    ["note", `the (?:excerpts?|manual|source|page) (?:does|do) not (?:describe|say|state) how to (?:relieve(?: the)? pressure|isolate ${M}|restart ${M})`],
    ["iso", `(?:so )?(?:isolate|restart|follow|use|work)(?: ${M})? (?:under )?${SITE}`],
    ["iso", `${PFX}${M} (?:(?:is|are|has been|still|now|safely|fully) ){0,4}${STATEV}(?:(?:,| and) ${STATEV}){0,4}${SITESFX}`],
    ["iso", `${PFX}(?:the |all )?${P_ADJ}pressure (?:(?:is|has been|still|now|safely|fully) ){0,4}(?:relieved|released|bled off|bled down)(?: and verified (?:at|to be) zero)?${SITESFX}`],
    ["zero", `(?:(?:first,?|then|to|and|you should(?: first)?|should|please) ){0,4}(?:reliev(?:e|ing)|releas(?:e|ing)|bleed(?:ing)?(?: off| down)?)(?: all)?(?: the)? ${P_ADJ}pressure(?:,? (?:until|and wait until|then verify|and verify|and confirm|and check|and make sure|and then verify)(?: that)? ${ZSUBJ} ${ZREAD} ${ZERO})`, true],
    ["iso", `(?:(?:first,?|then|to|and|you should(?: first)?|should|please) ){0,4}(?:reliev(?:e|ing)|releas(?:e|ing)|bleed(?:ing)?(?: off| down)?)(?: all)?(?: the)? ${P_ADJ}pressure`],
    ["iso", `(?:(?:first,?|then|to|you should(?: first)?|should|please) ){0,4}(?:stop(?:ping)?|isolat(?:e|ing)|lock(?:ing)? out|tag(?:ging)? out|lock(?:ing)? and tag(?:ging)? out|de-?energi[sz](?:e|ing)|shut(?:ting)? down)(?:(?:,| and|, and) (?:lock out|tag out|isolate|stop)){0,4} ${M}(?:(?:,| and) lock it out)?${SITESFX}`],
    ["zero", `(?:(?:and|then|to) )?(?:verify|confirm|check|make sure|ensure|wait until|verifying|confirming)(?: that)? ${ZSUBJ} ${ZREAD} ${ZERO}`, true],
    ["zero", `(?:(?:and|then|to) )?(?:verify|confirm|verifying)(?: a)? zero (?:stored |residual )?(?:pressure|energy state)(?: at the gauge)?`],
    ["iso", `before (?:any |a |the )?${HANDS}(?:(?:,| or|, or) (?:any |a )?${HANDS}){0,4} (?:is|are) ${HVERB}(?: or ${HVERB})?`],
    ["iso", `before (?:you )?${HVERB}(?: or ${HVERB})? (?:anything|(?:any|a|the) ${HANDS}(?: or ${HANDS})?)`],
    ["iso", `before reaching into ${M}`],
    ["before", `before (?:you )?(?:touch(?:ing)?|loosen(?:ing)?|adjust(?:ing)?|remov(?:e|ing)|open(?:ing)?|(?:any |doing any |starting )?work(?:ing)? on|servic(?:e|ing)) ([^,;:\u0001]+)`, true],
    ["iso", `before touching (?:any )?(?:conductors?|terminals?)(?: or (?:conductors?|terminals?))?`],
    ["iso", `before (?:you )?(?:start(?:ing)?|begin(?:ning)?)(?: the work| work)?`],
    ["iso", `(?:lock out and )?(?:verify|verifying|measure for|test for|check for|confirm)(?: the)? absence of voltage(?: with a meter proven on a known(?: live)? source)?`],
    ["restart", `(?:(?:and|then) )?(?:to )?leave re-?energi[sz]ing to a qualified person(?: afterwards?)?`],
    ["restart", `(?:to )?(?:refit|reinstall|re-install|replace|put back)(?: all)?(?: the)? guards`],
    ["restart", `clear the area`],
    ["restart", `(?:(?:and|then) )?remove the lockout`],
    ["restart", `(?:and )?the lockout (?:is |has been )?removed`],
    ["restart", `only a qualified person (?:should|may|can|is to) re-?energi[sz]e ${M}`],
    ["iso", `(?:so )?restart(?: ${M})? under (?:the|your|its) site(?:'s)? (?:own )?(?:restart |lockout )?procedure`],
    ["restart", `(?:and |with )?(?:the area|everyone)(?: is)? clear`],
    ["restart", `(?:only )?(?:once|when|after) the work is (?:complete|completed|finished|done)`],
    ["restart", `(?:to )?bring(?: the)?(?: hydraulic)? pressure back(?: up)?`],
    ["restart", `restore(?: the)?(?: hydraulic)? pressure`],
    ["restart", `before (?:${M}) is (?:reset|restarted)(?: or (?:reset|restarted))?`],
    ["restart", `before restarting(?: ${M})?`],
    ["note", `this(?: step)? needs (?:power|pressure)(?: or (?:power|pressure))?`],
    ["note", `the safeguard stays in service`],
    ["note", `do not (?:defeat|bypass|jumper|mute)(?:(?:,| or|, or) (?:defeat|bypass|jumper|mute)){0,4} (?:the|a|any) (?:guard|interlock|trip|safety device)s?`],
  ];
  // A fixed phrase is taken at its longest form. "Stop and isolate <the machine> under <the site procedure>" (entry 8) is tried before
  // "isolate <the machine> under <the site procedure>" (entry 3), which would otherwise take the end of it and leave "stop and" unaccounted.
  const order = src.map((_, i) => i);
  order.splice(order.indexOf(8), 1); order.splice(order.indexOf(3), 0, 8);
  return order.map((i) => { const [type, s, slot] = src[i]; return { type, slot, re: new RegExp(`(?<![\\p{L}\\p{N}-])${s}(?![\\p{L}\\p{N}-])`, "giu") }; });
}

// ───────────────────────── lead-in frames ─────────────────────────
const LEAD_FIXED = new Set([
  "follow these steps", "do the following in order", "here are the steps", "source", "reference", "see the manual", "these steps come from the manual",
  "the steps below are taken from the manual", "all steps are from the retrieved excerpt", "based on the manual", "based on the manual excerpt",
  "as the manual explains", "step", "action",
]);
const LEAD_VERB = "resolve|correct|clear|fix|address|check|troubleshoot|diagnose";

type Know = { qi: Set<string>; licensed: Set<string>; seqs: string[][] };

/** The open place of a frame holds only words of the question or of the machine identity, and no restriction word. */
function slotOk(text: string, k: Know): boolean {
  const toks = tokens(lex(text), false, null);
  if (!toks.length) return false;
  return toks.every((t) => t.k !== "m" && k.qi.has(t.t));
}

/** The closed link words that fuse a lead-in frame to page step text (clause 9a). */
const FUSED_LINKS = ["is to", "are to", "requires"];
/** Returns "lead" when the fragment is a closed lead-in frame; a remainder when a frame prefix is followed by step text. */
function leadIn(text: string, k: Know): "lead" | { rest: string; inst?: boolean; slot?: string } | null {
  const w = text.trim().replace(/\s+/g, " ");
  if (!w) return "lead";
  if (LEAD_FIXED.has(w.toLowerCase())) return "lead";
  let m: RegExpExecArray | null;
  if ((m = /^(?:the )?(.+?) (?:is|are)(?: as follows| the following| below| as below)?$/i.exec(w)) && slotOk(m[1], k)) return "lead";
  if ((m = new RegExp(`^(?:here is |here's )?(?:how )?to (?:${LEAD_VERB}) (.+?)(?: safely)?$`, "i").exec(w)) && slotOk(m[1], k)) return "lead";
  if ((m = /^(?:according to|per|based on|as stated in|from) the (.+?) (?:manual|documentation|service manual)$/i.exec(w)) && slotOk(m[1], k)) return "lead";
  if ((m = /^the manual (?:provides|gives|lists|states|describes|shows) the following (.+)$/i.exec(w)) && slotOk(m[1], k)) return "lead";
  // bare heading: a contiguous stretch of the question or of the machine identity, starting where the question starts a noun phrase
  const toks = tokens(lex(w), false, null);
  const within = (seq: string[]) => { for (let i = 0; i + toks.length <= seq.length; i++) if (toks.every((t, j) => seq[i + j] === t.t)) return true; return false; };
  if (toks.length && toks.every((t) => t.k !== "m" && k.qi.has(t.t)) && (toks[0].k === "g" || k.licensed.has(toks[0].t)) && k.seqs.some(within)) return "lead";
  // a frame followed by text that must itself be page text
  if ((m = /^(.+?) (?:is|are|can be) (?:corrected|cleared|resolved|fixed|addressed) by (.+)$/i.exec(w)) && slotOk(m[1], k)) return { rest: m[2], inst: true, slot: m[1] };
  // a frame filled from the question or the machine identity, a closed link word, then page step text (clause 9a)
  if ((m = new RegExp(`^(?:the )?(.+?) (?:${FUSED_LINKS.join("|")}) (.+)$`, "i").exec(w)) && slotOk(m[1], k)) return { rest: m[2], inst: true, slot: m[1] };
  if ((m = /^(?:see|per|from|according to|as per) (.+?) (?:of|in) the (.+?) (?:manual|documentation|service manual)$/i.exec(w)) && slotOk(m[2], k)) return { rest: m[1] };
  if ((m = /^(?:see|per|as per) (.+)$/i.exec(w))) return { rest: m[1] };
  return null;
}

// ───────────────────────── pointer clauses (clause 11) ─────────────────────────
// A pointer gives no instruction of its own. It points at steps this redraft has ALREADY accounted for as page step text, by number
// ("steps 1-2", "the first two steps"), generically ("those steps", "it", "this work") or by the words of ONE such step's opening part
// (its action word and the name it acts on: "the transducer", "the bolt torque steps", "the recalibration"). It never restates a step as
// an instruction: the action word may only stand last, as a noun. Every other word comes from closed lists: the entries read one by one in
// pointerOf (do, perform, because, since, involves, includes, step, steps, work, order, first; "before" as the opening word beside an
// isolation phrase; "only" and "after" as the closing link in front of a safety phrase; the noun form of an action word in -ion or -ation)
// and the function words below.
const PTR_FUNC = set("the this that those in on any are");
const PTR_DEMO = set("this that those");

/** The opening part of an accounted clause: its action word and the name it acts on (up to the first value, condition, boundary or function word that is not an article). */
function headPart(T: Tok[]): { action: string | null; objects: string[] } {
  if (!T.length || T[0].k !== "w") return { action: null, objects: [] };
  const objects: string[] = [];
  for (let i = 1; i < T.length; i++) {
    const t = T[i];
    if (t.bnd || (t.k !== "w" && t.k !== "g" && t.k !== "n")) break;
    if (t.gap && !DETERMINER.has(t.fw)) break;
    if (t.k === "w" || t.k === "g") objects.push(t.t);
  }
  return { action: T[0].t, objects };
}

type Ptr = { refs: number[]; needIso: boolean; needAtom: boolean; inOrder: boolean };
function pointerOf(lexemes: Lex[], groups: Group[], from: number, cont = false): Ptr | null {
  let ls = lexemes;
  let needIso = false, needAtom = false;
  if (ls[0]?.lc === "before") { needIso = true; ls = ls.slice(1); }
  while (ls.length && /^(?:only|after)$/.test(ls[ls.length - 1].lc)) { needAtom = true; ls = ls.slice(0, -1); }
  if (!ls.length || !groups.length) return null;
  const ws = ls.map((l) => l.lc);
  const count = (x: string): number | null => { const n = NUMBER_WORD.get(x) ?? (/^\d{1,2}$/.test(x) ? x : null); return n === null ? null : Number(n); };
  const content: Lex[] = [];
  const nums: number[] = [];
  let body = false, demo = false, inOrder = false, framed = false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (w === "do" || w === "perform") continue;
    if (w === "because" || w === "since") { if (body) return null; continue; }
    if (w === "involves" || w === "includes") { if (body) return null; framed = true; continue; }
    if (w === "step" || w === "steps") {
      body = true;
      const nx = ws[i + 1] ?? "";
      const r = /^(\d{1,2})-(\d{1,2})$/.exec(nx);
      if (r) { const a = Number(r[1]), b = Number(r[2]); if (!(a < b)) return null; for (let n = a; n <= b; n++) nums.push(n); i++; }
      else if (count(nx) !== null) { nums.push(count(nx)!); i++; }
      continue;
    }
    if (w === "work") { body = true; continue; }
    if (w === "order") {
      // "in order", "in that order", "in this order": the order the redraft gave, which must then be the page's
      const p1 = ws[i - 1], p2 = ws[i - 2];
      if (!(p1 === "in" || ((p1 === "that" || p1 === "this") && p2 === "in"))) return null;
      inOrder = true; continue;
    }
    if (w === "first") {
      // an ordinal step reference only ("the first step", "the first two steps"); any other "first" states an order and falls to the function-word check below
      const nx = ws[i + 1] ?? "", n = count(nx);
      if (nx === "step") { nums.push(1); body = true; i++; continue; }
      if (n !== null && n >= 2 && ws[i + 2] === "steps") { for (let x = 1; x <= n; x++) nums.push(x); body = true; i += 2; continue; }
    }
    if (PTR_FUNC.has(w)) { if (PTR_DEMO.has(w)) demo = true; continue; }
    // every other function word is outside the closed list: "first", "next", "finally", "now" state an order, "not" is handled below
    if (FUNCTION.has(w)) return null;
    content.push(ls[i]);
  }
  // the words that are left must be the words of ONE accounted step's opening part
  const C: { t: string; alts: string[] }[] = [];
  for (const l of content) {
    const tk = tokens([l], false, null);
    if (tk.some((t) => t.k === "m")) return null; // no negation and no condition word
    if (tk.some((t) => t.k === "v" || t.k === "n" || t.k === "adv")) return null; // no number, value, count or manner word
    if (tk.length !== 1) return null;
    const alts: string[] = [];
    // the action word may be written in its noun form ("the recalibration" for "Recalibrate ...")
    for (const suffix of ["ation", "ion"]) {
      if (!(l.lc.endsWith(suffix) && l.lc.length > suffix.length + 3)) continue;
      const base = l.lc.slice(0, -suffix.length);
      const bt = tokens([{ s: base, lc: base, punct: false }], false, null);
      if (bt.length === 1 && bt[0].k === "w") alts.push(bt[0].t);
    }
    C.push({ t: tk[0].t, alts });
  }
  if (C.length && nums.length) return null;
  if (!C.length && !nums.length) return body || demo ? { refs: [], needIso, needAtom, inOrder } : null;
  if (nums.length) {
    // a step number is the place of a step in THIS redraft; it is accepted only where that is also its place on the page
    const max = Math.max(...nums);
    if (max > groups.length) return null;
    // where the page prints step numbers, the redraft's first, second, third step must be the page's 1, 2, 3; where it prints none, the count is the redraft's own
    const upto = groups.slice(0, Math.min(max, groups.length));
    const printed = upto.some((g) => g.cands[0].st.num !== undefined);
    for (let k = 0; k < upto.length; k++) {
      const g = upto[k];
      if (new Set(g.cands.map((c) => `${c.cid}/${c.si}`)).size !== 1) return null;
      if (printed && g.cands[0].st.num !== k + 1) return null;
    }
    return { refs: nums.map((n) => n - 1).filter((gi) => gi < groups.length), needIso, needAtom, inOrder };
  }
  const fits = (g: Group): boolean => {
    const h = headPart(g.T);
    if (!h.action) return false;
    let oi = -1, acted = false;
    for (let j = 0; j < C.length; j++) {
      const c = C[j];
      const pos = h.objects.indexOf(c.t, oi + 1);
      if (pos >= 0) { oi = pos; continue; }
      if (c.t === h.action || c.alts.includes(h.action)) { if (j !== C.length - 1) return false; acted = true; continue; }
      return false;
    }
    // a pointer names its step by the step's action word, or is marked by "work", "step", "involves" or "includes": the bare name of a part after a joiner
    // ("..., then the transfer plate") reads as a new step with its action left out, and is not a pointer
    // (a name joined by "and" or a comma to the pointer before it carries that pointer on: "work on the pump case and the filter element")
    return acted || body || framed || cont;
  };
  const hits: number[] = [];
  groups.forEach((g, gi) => { if (fits(g)) hits.push(gi); });
  if (!hits.length) return null;
  return { refs: [hits.find((gi) => gi >= from) ?? hits[0]], needIso, needAtom, inOrder };
}
/** The place of an accounted clause on its excerpt. Clauses of different excerpts have no page order between them. */
function pageOrderOk(a: Group, b: Group): boolean {
  const x = a.cands[0], y = b.cands[0];
  if (x.cid !== y.cid) return true;
  return x.si < y.si || (x.si === y.si && x.P[0] <= y.P[0]);
}

type Item =
  | { kind: "atom"; type: AtomType }
  | { kind: "frag"; lexemes: Lex[]; text: string; joiner: "start" | "punct" | "coord" | "then" | "atom" };
type Group = { T: Tok[]; cands: Cand[]; then: boolean; cid: string | null; segment: number; afterPtr?: boolean; ptrAnchor?: Group | null };

/**
 * Where a redraft is not accounted for by the pages it cites. An empty list means every clause was accounted for.
 * `question` is the technician's message and `identity` the machine's own name: their words may fill a lead-in frame
 * and may be left out of a name. `counted` receives the clause counts. Never throws: an error inside the check, the
 * work budget and an answer over the length cap are each a gap with their own reason code.
 */
export function stepSupportGaps(
  answer: string,
  chunks: PageChunks,
  question: string,
  identity = "",
  counted: StepSupportCounts = emptyStepSupportCounts(),
): StepSupportGap[] {
  try {
    if (answer.length > MAX_ANSWER_CHARS) throw new Budget();
    return run(answer, chunks, question, identity, counted);
  } catch (e) {
    if (e instanceof Budget) { counted.clauses_unaccounted++; return [{ citationId: null, reason: "budget" }]; }
    // any other error inside the check is a stop too, recorded as its own reason code (the caller's try/catch stays as a second net)
    counted.clauses_unaccounted++;
    return [{ citationId: null, reason: "error" }];
  }
}

function run(answer: string, chunks: PageChunks, question: string, identity: string, counted: StepSupportCounts): StepSupportGap[] {
  const ctx: Ctx = { work: 0, loose: false, ref: new Set(), qi: new Set(), scope: [] };
  const gaps: StepSupportGap[] = [];
  const pages = pagesByCitation(chunks);
  const ids = [...answer.matchAll(/\[(\d{1,4})\]/g)].map((m) => m[1]);
  if (!ids.length) return [{ citationId: null, reason: "no_page" }];
  const cited: string[] = [];
  for (const id of new Set(ids)) {
    const n = Number(id);
    if (!(n >= 1 && n <= pages.length) || String(n) !== id) gaps.push({ citationId: id, reason: "no_page" });
    else cited.push(id);
  }
  if (gaps.length) return gaps;

  const scopeOf = new Map<string, Scope[number]>();
  for (const id of cited) {
    const stmts = pages[Number(id) - 1].flatMap((content) => statementsOf(content));
    const index = new Map<string, number[]>();
    stmts.forEach((st, si) => { for (const t of st.pos.keys()) { const a = index.get(t); if (a) a.push(si); else index.set(t, [si]); } });
    scopeOf.set(id, { cid: id, stmts, index, names: namesOf(stmts) });
  }
  const allScope = cited.map((id) => scopeOf.get(id)!);

  // what the question and the machine identity say
  const qiLex = lex(`${question} . ${identity}`);
  const qi = new Set(tokens(qiLex, false, null).filter((t) => t.k !== "m").map((t) => t.t));
  const licensed = new Set<string>();
  const LICENSE = set("the a an this that my our your for on of in with about at from");
  const qLex = lex(question);
  qLex.forEach((l, i) => { if (i > 0 && LICENSE.has(qLex[i - 1].lc) && !l.punct) for (const t of tokens([l], false, null)) licensed.add(t.t); });
  for (const t of tokens(lex(identity), false, null)) licensed.add(t.t);
  ctx.qi = qi;
  const know: Know = { qi, licensed, seqs: [tokens(lex(question), false, null).map((t) => t.t), tokens(lex(identity), false, null).map((t) => t.t)] };
  const nameWords = (ls: Lex[]) => ls.filter((l) => !l.punct && !FUNCTION.has(l.lc) && /^[\p{L}\p{N}-]+$/u.test(l.lc) && l.lc.length > 1 && !/^(?:stopped|isolated|locked|out|is|still)$/.test(l.lc)).map((l) => l.lc);
  const referents = new Set([...GENERIC_MACHINE, ...nameWords(lex(identity))]);
  for (const w of referents) for (const t of tokens(lex(w), false, null)) ctx.ref.add(t.t);
  const atoms = atomPatterns(nameWords(qiLex));
  // every run of every cited excerpt, and the question: what a closed safety phrase may name
  const named = ` ${[...allScope.flatMap((pg) => pg.stmts.flatMap((st) => st.runEnd.map((end, r) => st.toks.filter((t) => t.run === r).map((t) => t.t).join(" ")))),
    tokens(lex(question), false, null).map((t) => t.t).join(" ")].join(" | ")} `.replace(/ \| /g, "  |  ");

  // hard segments: a line, or a sentence end followed by whitespace in ANY case
  const cleaned = answer
    .replace(/\r/g, "")
    // Runs of space, tab, form feed, vertical tab and U+00A0 become one space. That does NOT make every later
    // pattern linear: other whitespace (U+2003, U+3000, U+2028 ...) is left as it is, and the strip on the line
    // after this one can re-form a run of spaces. On such a run the `\s*\[\d+\]` strip further down costs the
    // square of the run's length. A caller that must bound the time bounds the size of the redraft.
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\n)[ \t]*(?:#{1,6}|>)[ \t]*/g, "$1")
    .replace(/(^|\n)[ \t]*(?:[-*•][ \t]+|\d{1,2}[.)][ \t]+|step[ \t]+\d{1,2}[ \t]*[.:)-]?[ \t]*)/gi, "$1")
    .replace(/([.:;!?])[ \t]+\d{1,2}[.)][ \t]+(?=\p{L})/gu, "$1 ")
    .replace(/\b(?:pages?|pp?\.)\s*\d+(?:\s*[-–]\s*\d+)?/gi, " ")
    // "After that," is the joiner "then": it says that what follows comes next in the redraft's own sequence
    .replace(/\bafter that,/gi, "then");
  // a sentence ends at . ! ? followed by blank space, or at . ! ? and its markers; both are found scanning forward only (a look-behind over a run of markers costs the square of the run)
  const segments = cleaned
    .replace(/([.!?])((?:[ \t]*\[\d+\])+)[ \t]*(?=[^\s[])/g, "$1$2\n")
    .replace(/([.!?])(?![ \t]*\[\d+\])[ \t]+/g, "$1\n")
    .split(/\n+/).map((s) => s.trim()).filter(Boolean);

  const groups: Group[] = [];
  let lastGroupOfSegment: Group | null = null;
  let lastPage: Group | null = null; // the page clause that ends the text so far, across sentence breaks
  const joined = (T: Tok[]): Tok[] => T.map((t, i) => (i === 0 ? { ...t, bnd: true } : t)); // the first token of a fragment joined to the one before it
  // a page clause that stands alone covers two or more runs (names, values, markers) of its statement
  const solid = (cands: Cand[]) => cands.filter((c) => {
    return new Set(c.P.map((q) => c.st.toks[q].run)).size >= 2;
  });
  let ptrLast = -1;   // the accounted clause the last pointer named, across the whole redraft
  // the default: a clause that is not accounted for is a gap, whether or not anything looks wrong with it
  const fail = (cid: string | null, T: Tok[], scope: Scope) => {
    counted.clauses_unaccounted++;
    gaps.push({ citationId: cid, reason: diagnose(T, scope, ctx) });
  };

  segments.forEach((segment, sIndex) => {
    const segIds = [...new Set([...segment.matchAll(/\[(\d+)\]/g)].map((m) => m[1]))];
    // a sentence that carries markers is read against those excerpts only; a sentence with none, against every excerpt the redraft cites
    const scope = segIds.length ? segIds.map((id) => scopeOf.get(id)!) : allScope;
    const cid = segIds[0] ?? null;
    let text = segment.replace(/\s*\[\d+\]/g, "").replace(/[‘’]/g, "'").replace(/\s+/g, " ");
    // pass 0: the whole sentence is one page statement, restrictions included
    {
      const T0 = tokens(lex(text), true, referents);
      if (T0.some((t) => t.k !== "p")) {
        const c0 = solid(bind(T0, scope, ctx)).filter((c) => restrictionKept(c, [], false, ctx.ref));
        if (c0.length) {
          const g: Group = { T: T0, cands: c0, then: false, cid, segment: sIndex };
          groups.push(g); lastPage = g; counted.clauses_page++;
          return;
        }
      }
    }
    // pass 1: closed safety phrases
    const found: AtomType[] = [];
    for (const a of atoms) {
      text = text.replace(a.re, (...args) => {
        const whole = args[0] as string;
        if (a.slot) {
          // the words in an open place of a pattern must be a name on a cited excerpt or in the question
          const captures = args.slice(1, -2).filter((x) => typeof x === "string") as string[];
          for (const c of captures)
            for (const part of c.split(/,| or | and /)) {
              const key = tokens(lex(part), false, null).map((t) => t.t).join(" ");
              if (key && !named.includes(` ${key} `)) return whole;
            }
        }
        found.push(a.type);
        return ` \u0001${found.length - 1}\u0001 `;
      });
    }
    // pass 2: fragments of the residue
    const items: Item[] = [];
    const RANK = { start: 0, none: 1, punct: 2, coord: 3, then: 4, atom: 5 } as const;
    let pending: keyof typeof RANK = "start";
    const sep = (j: keyof typeof RANK) => { if (RANK[j] > RANK[pending]) pending = j; };
    for (const piece of text.split(/(\u0001\d+\u0001)/)) {
      const am = /^\u0001(\d+)\u0001$/.exec(piece);
      if (am) { items.push({ kind: "atom", type: found[Number(am[1])] }); pending = "atom"; continue; }
      let cur: Lex[] = [];
      const flush = () => {
        if (cur.length) { items.push({ kind: "frag", lexemes: cur, text: cur.map((l) => l.s).join(" "), joiner: pending === "none" ? "punct" : pending }); pending = "none"; }
        cur = [];
      };
      const ls = lex(piece);
      for (let i = 0; i < ls.length; i++) {
        const l = ls[i];
        if (l.punct) { flush(); sep("punct"); continue; }
        if (l.lc === "then" || (l.lc === "only" && ls[i + 1]?.lc === "then")) { flush(); sep("then"); if (l.lc === "only") i++; continue; }
        if (l.lc === "and" || l.lc === "or" || l.lc === "but" || l.lc === "plus") { flush(); sep("coord"); continue; }
        cur.push(l);
      }
      flush();
    }

    lastGroupOfSegment = null;
    let segPos: { g: Group; ptr: boolean } | null = null; // the accounted clause this sentence last gave or pointed at: what follows in the sentence may not lie before it on the page
    let prevItemKind: "atom" | "page" | "lead" | "pointer" | "none" = "none";
    let prevAtom: AtomType | null = null;
    let thin: { T: Tok[] } | null = null; // a bound fragment too slight to stand alone: it must join the next one
    const dropThin = () => { if (thin) { fail(cid, thin.T, scope); thin = null; } };
    let firstFrag = true;
    items.forEach((item, ii) => {
      if (item.kind === "atom") {
        dropThin();
        counted.clauses_safety++;
        // a zero reading placed straight after a page setting step in the same sentence (clause 5a)
        if (item.type === "zero" && prevItemKind === "page") {
          counted.clauses_unaccounted++;
          gaps.push({ citationId: cid, reason: "value" });
        }
        if (item.type === "before") {
          const beside = [items[ii - 1], items[ii + 1]].some((x) => x?.kind === "atom" && (x.type === "iso" || x.type === "zero"));
          if (!beside) { counted.clauses_unaccounted++; gaps.push({ citationId: cid, reason: "terms" }); }
        }
        prevItemKind = "atom"; prevAtom = item.type; lastPage = null;
        return;
      }
      const opensSegment = firstFrag && prevItemKind === "none";
      firstFrag = false;
      const T = tokens(item.lexemes, true, referents);
      const content = T.filter((t) => t.k !== "p");
      const nextItem = items[ii + 1];
      if (!content.length) return; // only function words and machine referents: names no part and no action
      if (content.every((t) => t.k === "m")) {
        // a bare linking word beside a safety phrase ("only after <lockout removed>"); never "before", "until", "unless" or a negation
        const linkOk = content.every((t) => t.t === "AFTER" || t.t === "ONLYAFTER" || t.t === "IF" || t.t === "WHILE" || t.t === "ONLY");
        if (linkOk && nextItem?.kind === "atom") return;
        dropThin();
        fail(cid, T, scope); prevItemKind = "none"; lastPage = null;
        return;
      }
      const then = item.joiner === "then";
      const pageGroup = (T2: Tok[], cands: Cand[], lead = false) => {
        const g: Group = { T: T2, cands, then, cid, segment: sIndex };
        // a page clause given straight after a pointer in the same sentence may not lie before the pointed step on the page
        if (segPos && segPos.ptr && !pageOrderOk(segPos.g, g)) { fail(cid, T2, scope); prevItemKind = "none"; lastPage = null; return; }
        // a page clause that follows a pointer is read with the step the pointer named, never with whatever clause happens to stand before it in the redraft
        if (prevItemKind === "pointer") { g.afterPtr = true; g.ptrAnchor = segPos?.ptr ? segPos.g : null; }
        groups.push(g); lastGroupOfSegment = g; lastPage = g; counted.clauses_page++; if (lead) counted.clauses_lead_in++; prevItemKind = "page";
        segPos = { g, ptr: false };
      };
      const tryPointer = (): boolean => {
        const p = pointerOf(item.lexemes, groups, ptrLast, prevItemKind === "pointer" && (item.joiner === "coord" || item.joiner === "punct"));
        if (!p) return false;
        // "before" in front of a pointer stands beside a fixed isolation or zero-reading phrase; "only" or "only after" behind it, straight in front of a fixed safety phrase
        {
          if (p.needIso && ![items[ii - 1], items[ii + 1]].some((x) => x?.kind === "atom" && (x.type === "iso" || x.type === "zero"))) return false;
          if (p.needAtom && nextItem?.kind !== "atom") return false;
        }
        // "before <the named steps>" beside an isolation phrase says only that isolation comes first: it gives no order among the steps
        if (p.needIso) { counted.clauses_pointer++; prevItemKind = "pointer"; lastPage = null; return true; }
        // pointers that follow one another go forward only, in the order of the redraft and of the page
        {
          let last = ptrLast;
          for (const gi of p.refs) {
            if (last >= 0 && (gi < last || !pageOrderOk(groups[last], groups[gi]))) return false;
            if (segPos && !pageOrderOk(segPos.g, groups[gi])) return false;
            last = gi;
          }
          if (p.inOrder) for (let x = 1; x < groups.length; x++) if (!pageOrderOk(groups[x - 1], groups[x])) return false;
        }
        if (p.refs.length) { ptrLast = p.refs[p.refs.length - 1]; segPos = { g: groups[ptrLast], ptr: true }; }
        counted.clauses_pointer++; prevItemKind = "pointer"; lastPage = null;
        return true;
      };
      if (thin) {
        // the slight fragment before this one and this one, together, are one page clause, or the slight one is unaccounted
        const merged = [...thin.T, ...joined(T)];
        const cands = solid(bind(merged, scope, ctx));
        if (cands.length) { thin = null; return pageGroup(merged, cands); }
        dropThin();
      }
      if (content.length === 1 && content[0].t === "observe" && T.length > 1) { counted.clauses_lead_in++; prevItemKind = "lead"; lastPage = null; return; } // "check the press"
      const prevGroup: Group | null = prevItemKind === "page" ? lastGroupOfSegment : opensSegment ? lastPage : null;

      // (a') a continuation of the page clause before it, bound WITH it to the same statement
      if (prevGroup && (!cid || prevGroup.cid === cid || !prevGroup.cid)) {
        const merged = [...prevGroup.T, ...joined(T)];
        const cands = bind(merged, scope, ctx);
        if (cands.length) {
          prevGroup.T = merged; prevGroup.cands = cands; lastGroupOfSegment = prevGroup; lastPage = prevGroup; prevItemKind = "page";
          return;
        }
      }
      // (b) lead-in
      const lead = leadIn(item.text, know);
      if (lead === "lead") { counted.clauses_lead_in++; prevItemKind = "lead"; lastPage = null; return; }
      // a lead-in frame followed by text that must itself be page text ("Fault X is corrected by <step>", "see <section>")
      if (lead && typeof lead === "object") {
        const T2 = tokens(lex(lead.rest), true, referents);
        // what follows a link word is an instruction: a page statement that opens with an -ing form (a heading, the subject of a warning) does not support it
        if (lead.inst && T2[0]) T2[0].ing = false;
        let c2 = bind(T2, scope, ctx);
        // a frame that names a part tag ("fault F-27 requires ...") is not joined to a step that stands under ANOTHER tag of the same family (clause 9b)
        if (lead.inst && lead.slot && c2.length) {
          const slotTags = tokens(lex(lead.slot), false, null).filter((t) => t.k === "g").map((t) => t.t);
          if (slotTags.length) c2 = c2.filter((c) => !underOtherTag(scope.find((p) => p.cid === c.cid)!, c.si, slotTags, ctx));
        }
        if (c2.length) return pageGroup(T2, c2, true);
      }
      // (a) page step text
      let cands = bind(T, scope, ctx);
      if (cands.length) {
        const ok = solid(cands);
        if (ok.length) return pageGroup(T, ok);
        if (tryPointer()) return;
        if (nextItem?.kind === "frag") { thin = { T }; return; }
      }
      // "before <page action>" beside an isolation phrase: the instruction asks for exactly this link
      if (T[0]?.t === "BEFORE" && ((prevItemKind === "atom" && prevAtom !== "restart") || (nextItem?.kind === "atom" && nextItem.type !== "restart"))) {
        const T3 = T.slice(1);
        cands = solid(bind(T3, scope, ctx));
        if (cands.length) return pageGroup(T3, cands);
      }
      // (c) a pointer at steps already accounted for
      if (tryPointer()) return;
      fail(cid, T, scope);
      prevItemKind = "none"; lastPage = null;
    });
    dropThin();
  });

  // conditions, limits and prohibitions of the bound statement are kept (with the neighbouring page clause)
  groups.forEach((g, gi) => {
    let prev: Group | null | undefined = groups[gi - 1], next: Group | undefined = groups[gi + 1];
    // a page clause that follows a pointer is read with the step the pointer named (clause 11h)
    {
      if (g.afterPtr) prev = g.ptrAnchor;
      if (next?.afterPtr) next = undefined;
    }
    // a condition that stands by itself in front of another clause of its sentence is read with THAT clause, not with the one before it (clause 7a)
    if (g.T[0]?.k === "m" && CONDITION.has(g.T[0].t) && next && next.segment === g.segment) prev = undefined;
    const ok = g.cands.some((c) => {
      const neighbours: { P: number[]; then: boolean; before: boolean }[] = [];
      for (const [n, before] of [[prev, true], [next, false]] as const) {
        const same = n?.cands.find((x) => x.cid === c.cid && x.si === c.si);
        if (n && same) neighbours.push({ P: same.P, then: n.then, before });
      }
      return restrictionKept(c, neighbours, g.then, ctx.ref);
    });
    if (!ok) { counted.clauses_page--; counted.clauses_unaccounted++; gaps.push({ citationId: g.cid, reason: "restriction" }); }
  });
  // a redraft in which nothing at all was accounted for (a bare marker, punctuation only) proves nothing: it stops
  if (!gaps.length && counted.clauses_page + counted.clauses_lead_in + counted.clauses_safety + counted.clauses_pointer === 0) gaps.push({ citationId: null, reason: "no_page" });
  return gaps;
}

/** Why a clause could not be accounted for. Diagnostic only: the outcome is a stop either way. */
function diagnose(T: Tok[], scope: Scope, ctx: Ctx): StepSupportReason {
  const has = (t: string) => scope.some((p) => p.index.has(t));
  const need = T.filter((t) => t.k !== "p");
  const missing = need.filter((t) => !has(t.t));
  if (missing.some((t) => t.k === "v" || t.k === "n")) {
    const rest = need.filter((t) => t.k !== "v" && t.k !== "n");
    if (rest.every((t) => has(t.t))) return "value";
  }
  if (missing.some((t) => t.k === "g") && missing.every((t) => t.k === "g")) return "identifier";
  if (missing.some((t) => t.k === "m") && missing.every((t) => t.k === "m")) return "restriction";
  if (missing.length) return missing.every((t) => t.k === "v" || t.k === "n") ? "value" : "terms";
  const loose: Ctx = { work: ctx.work, loose: true, ref: ctx.ref, qi: ctx.qi, scope: ctx.scope };
  const noValues = need.filter((t) => t.k !== "v" && t.k !== "n");
  if (noValues.length < need.length && noValues.length && bind(noValues, scope, loose, 1).length && !bind(need, scope, loose, 1).length) return "value";
  const noMarkers = need.filter((t) => t.k !== "m");
  if (noMarkers.length < need.length && noMarkers.length && bind(noMarkers, scope, loose, 1).length && !bind(need, scope, loose, 1).length) return "restriction";
  return "unbound";
}
