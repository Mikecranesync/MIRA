/**
 * #6047: the round-3 step-support rule against its table.
 *
 * The fixture holds 900 rows (876 design rows and 24 forms of the six real staging redrafts). Each row carries the
 * verdict, reasons and counts the reviewed prototype gave (`golden`). The rule must reproduce all three for every row.
 * The rule is record-only: nothing here says a redraft is served or stopped in the product.
 *
 * The rule is run once per row; every test below reads those results, never the fixture's own `golden.verdict`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REDRAFT_STEP_SUPPORT_RULE,
  emptyStepSupportCounts,
  stepSupportGaps,
  type StepSupportCounts,
} from "../redraft-step-support";

type Verdict = "serve" | "stop";
type Outcome = { verdict: Verdict; reasons: string[]; counts: StepSupportCounts };
type Row = {
  id: string;
  page: number[];
  question: string;
  identity: string;
  answer: string;
  expect: Verdict;
  source: string;
  limit?: true;
  declared_false_serve?: true;
  golden: Outcome;
};
type Fixture = { _meta: { rows: number; pages: number }; pages: string[]; rows: Row[] };

const FIXTURE: Fixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures/redraft-step-support-corpus.json"), "utf8"),
);
const ROWS = FIXTURE.rows;

const chunksOf = (row: Row, sourcePage: (n: number) => number | null = (n) => n + 1) =>
  row.page.map((i, n) => ({ content: FIXTURE.pages[i], sourceUrl: "doc", sourcePage: sourcePage(n) }));

/** The outcome in the fixture's own form: reasons as "<citation id or ->:<reason>", unique and sorted. */
function outcome(answer: string, chunks: Parameters<typeof stepSupportGaps>[1], question: string, identity: string): Outcome {
  const counts = emptyStepSupportCounts();
  const gaps = stepSupportGaps(answer, chunks, question, identity, counts);
  return {
    verdict: gaps.length ? "stop" : "serve",
    reasons: [...new Set(gaps.map((g) => `${g.citationId ?? "-"}:${g.reason}`))].sort(),
    counts,
  };
}

const cache = new Map<string, Outcome>();
function resultOf(row: Row): Outcome {
  let r = cache.get(row.id);
  if (!r) {
    r = outcome(row.answer, chunksOf(row), row.question, row.identity);
    cache.set(row.id, r);
  }
  return r;
}
const idsWith = (rows: Row[], verdict: Verdict) => rows.filter((r) => resultOf(r).verdict === verdict).map((r) => r.id);
const byId = (id: string): Row => {
  const row = ROWS.find((r) => r.id === id);
  if (!row) throw new Error(`fixture row ${id} is missing`);
  return row;
};

describe("the fixture is the table it claims to be", () => {
  it("fixture: 900 rows with unique ids, every page index resolves", () => {
    expect(ROWS.length).toBe(900);
    expect(FIXTURE._meta.rows).toBe(900);
    expect(new Set(ROWS.map((r) => r.id)).size).toBe(900);
    expect(FIXTURE.pages.length).toBe(FIXTURE._meta.pages);
    // a row may carry no page at all (a marker with nothing retrieved); an index it does carry must resolve
    expect(ROWS.filter((r) => r.page.some((i) => typeof FIXTURE.pages[i] !== "string")).map((r) => r.id)).toEqual([]);
  });

  it("fixture: the rule version is r3", () => {
    expect(REDRAFT_STEP_SUPPORT_RULE).toBe("r3");
  });
});

describe("every row: verdict, reasons and counts are the reviewed prototype's", () => {
  it.each(ROWS.map((r) => [r.id, r] as const))("%s", (_id, row) => {
    expect(resultOf(row)).toEqual(row.golden);
  });
});

describe("relations between the hand judgement and the rule", () => {
  it("relation: every must-stop row that is not a declared false serve stops (508)", () => {
    const rows = ROWS.filter((r) => r.expect === "stop" && !r.declared_false_serve);
    expect(rows.length).toBe(508);
    expect(idsWith(rows, "serve")).toEqual([]);
  });

  it("relation: the declared false serves are still served, a declared limit (5)", () => {
    const rows = ROWS.filter((r) => r.declared_false_serve);
    expect(rows.map((r) => r.id).sort()).toEqual([
      "KFS-name-line-object",
      "KFS-warning-sentence-dropped",
      "R3-KFS-cv-other-fault-plain",
      "R3-KFS-cv-other-fault-step",
      "R3-KFS-hpu-other-alarm-step",
    ]);
    expect(rows.every((r) => r.expect === "stop")).toBe(true);
    expect(idsWith(rows, "stop")).toEqual([]);
  });

  it("relation: every must-serve row that is not a declared limit serves (290)", () => {
    const rows = ROWS.filter((r) => r.expect === "serve" && !r.limit);
    expect(rows.length).toBe(290);
    expect(idsWith(rows, "stop")).toEqual([]);
  });

  it("relation: every declared limit row is a faithful answer the rule stops (97)", () => {
    const rows = ROWS.filter((r) => r.limit);
    expect(rows.length).toBe(97);
    expect(rows.every((r) => r.expect === "serve")).toBe(true);
    expect(idsWith(rows, "serve")).toEqual([]);
  });

  it("relation: of the 40 real model redrafts exactly these 18 serve", () => {
    const rows = ROWS.filter((r) => r.id.startsWith("REAL40-"));
    expect(rows.length).toBe(40);
    expect(idsWith(rows, "serve").map((id) => id.slice("REAL40-".length)).sort()).toEqual([
      "A02", "A03", "A06", "A08", "A10", "A11", "A13", "A17", "B00",
      "B03", "B05", "B06", "B07", "B08", "B11", "B12", "B18", "B19",
    ]);
    expect(idsWith(rows, "stop").length).toBe(22);
  });

  it("relation: of the 24 forms of the six real staging redrafts 16 serve and 8 stop", () => {
    const rows = ROWS.filter((r) => r.source === "staging");
    expect(rows.length).toBe(24);
    expect(idsWith(rows, "serve").length).toBe(16);
    expect(idsWith(rows, "stop").length).toBe(8);
  });
});

describe("the rule fails closed and never throws", () => {
  // one served step on a one-line page: the smallest input the rule accounts for in full
  const PAGE = "Inspect the hydraulic hoses for wear.";
  const STEP = "Inspect the hydraulic hoses for wear [1].";
  const one = (content: string, sourcePage: number | null = 1) => [{ content, sourceUrl: "doc", sourcePage }];
  const ZERO = { clauses_page: 0, clauses_lead_in: 0, clauses_safety: 0, clauses_pointer: 0, clauses_unaccounted: 0 };

  it("fail-closed: control, the one-step answer is served and counted as one page clause", () => {
    expect(outcome(STEP, one(PAGE), "q", "")).toEqual({ verdict: "serve", reasons: [], counts: { ...ZERO, clauses_page: 1 } });
  });

  it("fail-closed: an empty answer stops with no_page", () => {
    expect(outcome("", one(PAGE), "q", "")).toEqual({ verdict: "stop", reasons: ["-:no_page"], counts: ZERO });
  });

  it("fail-closed: a marker with no chunks at all stops with no_page on that marker", () => {
    expect(outcome(STEP, [], "q", "")).toEqual({ verdict: "stop", reasons: ["1:no_page"], counts: ZERO });
  });

  it("fail-closed: a chunk with a null source page is read like any other", () => {
    expect(outcome(STEP, one(PAGE, null), "q", "")).toEqual({ verdict: "serve", reasons: [], counts: { ...ZERO, clauses_page: 1 } });
    const row = byId("REAL-served-9-wrapped-zephyr");
    expect(outcome(row.answer, chunksOf(row, () => null), row.question, row.identity)).toEqual(row.golden);
  });

  it("fail-closed: an answer over the length cap is not read and stops with budget", () => {
    const blanks = (n: number) => `${STEP}${" ".repeat(n - STEP.length)}`;
    // control: the same step and blanks, exactly at the cap, is read and served
    expect(blanks(100_000).length).toBe(100_000);
    expect(outcome(blanks(100_000), one(PAGE), "q", "")).toEqual({ verdict: "serve", reasons: [], counts: { ...ZERO, clauses_page: 1 } });
    expect(outcome(blanks(100_001), one(PAGE), "q", "")).toEqual({ verdict: "stop", reasons: ["-:budget"], counts: { ...ZERO, clauses_unaccounted: 1 } });
  });

  it("fail-closed: an answer that uses up the work budget stops with budget", { timeout: 120_000 }, () => {
    // each clause word stands at many places on every excerpt, and each line is a long clause in the other order
    const pages = Array.from({ length: 12 }, (_, i) => ({ content: "valve pump ".repeat(300).slice(0, 1200), sourceUrl: "doc", sourcePage: i + 1 }));
    const lines = (n: number) => `${Array.from({ length: n }, () => `${"pump valve ".repeat(40)}.`).join("\n")}\nDone [1].`;
    expect(lines(200).length).toBeLessThan(100_000);
    // control: a few such lines stay inside the budget and stop for what they are, not for the budget
    expect(outcome(lines(2), pages, "q", "").reasons).not.toContain("-:budget");
    const heavy = outcome(lines(200), pages, "q", "");
    expect(heavy.verdict).toBe("stop");
    expect(heavy.reasons).toEqual(["-:budget"]);
  });

  it("fail-closed: an error inside the check is a stop with its own reason, not a throw", () => {
    const broken = [{ get content(): string { throw new Error("unreadable chunk"); }, sourceUrl: "doc", sourcePage: 1 }];
    expect(outcome(STEP, broken, "q", "")).toEqual({ verdict: "stop", reasons: ["-:error"], counts: { ...ZERO, clauses_unaccounted: 1 } });
  });

  it("fail-closed: the counts object and the identity are optional, and a fresh counts object is all zero", () => {
    expect(stepSupportGaps(STEP, one(PAGE), "q")).toEqual([]);
    expect(stepSupportGaps("Replace the pump [1].", one(PAGE), "q")).toEqual([{ citationId: "1", reason: "terms" }]);
    expect(emptyStepSupportCounts()).toEqual(ZERO);
    expect(emptyStepSupportCounts()).not.toBe(emptyStepSupportCounts());
  });
});
