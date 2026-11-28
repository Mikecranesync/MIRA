/**
 * #6047: the record-only ("shadow") adapter for the round-3 step-support rule.
 *
 * `shadowRedraftStepSupport` is off unless NOTEBOOK_REDRAFT_STEP_SUPPORT is exactly "shadow". On, it runs the
 * rule once on a redraft and returns the rule's verdict as codes and counts: a packet record and two span
 * attributes. It never returns text, never throws, and nothing in the product reads what it returns.
 *
 * The rule module is mocked call-through: the real rule answers unless a test installs a stand-in (a throw,
 * a fixed gap list). Fixture rows are the real staging redrafts ("SIX-…") with the verdict the reviewed
 * prototype gave them (`golden`).
 *
 * The adapter is loaded inside each test, so a missing module fails each test rather than the whole file.
 * Run: npx vitest run src/capabilities/__tests__/redraft-step-support-shadow.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Gap = { citationId: string | null; reason: string };
type Counts = { clauses_page: number; clauses_lead_in: number; clauses_safety: number; clauses_pointer: number; clauses_unaccounted: number };
type RuleArgs = [answer: string, chunks: unknown, question: string, identity: string | undefined, counted: Counts | undefined];

const ruleTap = vi.hoisted(() => ({
  /** A stand-in for the rule; null = the real rule. */
  impl: null as null | ((...a: unknown[]) => unknown),
  calls: [] as unknown[][],
}));
vi.mock("../redraft-step-support", async (importOriginal) => {
  const o = await importOriginal<{ stepSupportGaps: (...a: unknown[]) => unknown }>();
  return {
    ...o,
    stepSupportGaps: (...a: unknown[]) => {
      ruleTap.calls.push(a);
      return ruleTap.impl ? ruleTap.impl(...a) : o.stepSupportGaps(...a);
    },
  };
});

type Chunk = { content: string; sourceUrl: string; sourcePage: number | null };
type Input = { answer: string; chunks: Chunk[]; question: string; identity: string };
type ShadowRecord = { rule: string; verdict: string; reasons: string[] } & Counts;
type ShadowResult = { attrs: Record<string, string | number>; record: ShadowRecord } | null;
type Adapter = {
  redraftStepSupportMode: () => "shadow" | "off";
  shadowRedraftStepSupport: (input: Input) => ShadowResult;
};
/** Loaded per test (see the header). */
const adapter = async (): Promise<Adapter> => (await import("../redraft-step-support-shadow")) as unknown as Adapter;

const FLAG = "NOTEBOOK_REDRAFT_STEP_SUPPORT";
const VERDICTS = ["would_serve", "would_stop", "error"];
const REASONS = ["no_page", "terms", "value", "identifier", "restriction", "unbound", "budget", "error"];
const COUNT_KEYS = ["clauses_page", "clauses_lead_in", "clauses_safety", "clauses_pointer", "clauses_unaccounted"] as const;
const RECORD_KEYS = ["rule", "verdict", "reasons", ...COUNT_KEYS].sort();
const ATTR_KEYS = ["mira.redraft_step_support_shadow.rule", "mira.redraft_step_support_shadow.verdict"];
const ZERO: Counts = { clauses_page: 0, clauses_lead_in: 0, clauses_safety: 0, clauses_pointer: 0, clauses_unaccounted: 0 };

type Row = {
  id: string;
  page: number[];
  question: string;
  identity: string;
  answer: string;
  golden: { verdict: "serve" | "stop"; reasons: string[]; counts: Counts };
};
const FIXTURE = JSON.parse(readFileSync(join(__dirname, "fixtures/redraft-step-support-corpus.json"), "utf8")) as { pages: string[]; rows: Row[] };
function fixtureRow(id: string): Row {
  const row = FIXTURE.rows.find((r) => r.id === id);
  if (!row) throw new Error(`fixture row ${id} is missing`);
  return row;
}
/** golden: serve, no reasons. */
const SERVE = fixtureRow("SIX-1128-7-wrapped-Zephyr ZX-9000");
/** golden: stop, ["1:terms"]. */
const STOP_ONE = fixtureRow("SIX-1128-10-wrapped-Zephyr ZX-9000");
/** golden: stop, ["1:restriction", "1:unbound"]. */
const STOP_TWO = fixtureRow("SIX-1128-2-wrapped-Zephyr ZX-9000");

const inputOf = (row: Row): Input => ({
  answer: row.answer,
  chunks: row.page.map((i, n) => ({ content: FIXTURE.pages[i], sourceUrl: "doc", sourcePage: n + 1 })),
  question: row.question,
  identity: row.identity,
});
/** A golden reason is "<citationId or ->:<reason>"; the record keeps the reason code alone. */
const codesOf = (row: Row) => [...new Set(row.golden.reasons.map((r) => r.slice(r.indexOf(":") + 1)))].sort();

/** The record's shape, whatever its verdict: the documented keys, closed codes, whole non-negative counts. */
function expectClosedRecord(r: ShadowResult) {
  expect(r).not.toBeNull();
  const result = r as NonNullable<ShadowResult>;
  expect(Object.keys(result).sort()).toEqual(["attrs", "record"]);
  expect(Object.keys(result.record).sort()).toEqual(RECORD_KEYS);
  expect(result.record.rule).toBe("r3");
  expect(VERDICTS).toContain(result.record.verdict);
  expect(Array.isArray(result.record.reasons)).toBe(true);
  for (const reason of result.record.reasons) expect(REASONS).toContain(reason);
  expect(result.record.reasons).toEqual([...new Set(result.record.reasons)].sort());
  for (const k of COUNT_KEYS) {
    expect(Number.isInteger(result.record[k])).toBe(true);
    expect(result.record[k]).toBeGreaterThanOrEqual(0);
  }
  expect(Object.keys(result.attrs).sort()).toEqual(ATTR_KEYS);
  expect(result.attrs).toEqual({
    "mira.redraft_step_support_shadow.verdict": result.record.verdict,
    "mira.redraft_step_support_shadow.rule": "r3",
  });
  return result;
}

let hadFlag = false;
let savedFlag: string | undefined;
beforeEach(() => {
  // Never inherited: every test sets the flag it needs.
  hadFlag = Object.prototype.hasOwnProperty.call(process.env, FLAG);
  savedFlag = process.env[FLAG];
  delete process.env[FLAG];
  ruleTap.impl = null;
  ruleTap.calls.length = 0;
});
afterEach(() => {
  if (hadFlag) process.env[FLAG] = savedFlag;
  else delete process.env[FLAG];
  ruleTap.impl = null;
  ruleTap.calls.length = 0;
});

describe("preconditions: the fixture rows", () => {
  // MUTATION (red): change a fixture row's reviewed verdict (e.g. the served row's `golden.verdict` to "stop"):
  // the tests below would then compare the adapter against the wrong expectation.
  it("one row the prototype serves, one it stops for one reason, one it stops for two; distinctive words in each input", () => {
    expect(SERVE.golden).toMatchObject({ verdict: "serve", reasons: [] });
    expect(STOP_ONE.golden).toMatchObject({ verdict: "stop", reasons: ["1:terms"] });
    expect(STOP_TWO.golden).toMatchObject({ verdict: "stop", reasons: ["1:restriction", "1:unbound"] });
    // The counts differ between the rows, so a record built from the wrong row (or from zeros) is seen.
    expect(SERVE.golden.counts).not.toEqual(ZERO);
    expect(STOP_ONE.golden.counts).not.toEqual(SERVE.golden.counts);
    expect(STOP_TWO.golden.counts).not.toEqual(STOP_ONE.golden.counts);
  });
});

describe("the flag: only the exact value `shadow` is on", () => {
  // MUTATION (red): read the flag as truthy, lower-cased or trimmed (`!!env`, `.toLowerCase() === "shadow"`, `.trim()`).
  it.each([undefined, "", "off", "0", "1", "true", "on", "SHADOW", "Shadow", " shadow", "shadow ", "shadow,off"])(
    "flag %j: mode is off, the adapter returns null and the rule is not run",
    async (value) => {
      if (value === undefined) delete process.env[FLAG];
      else process.env[FLAG] = value;
      const { redraftStepSupportMode, shadowRedraftStepSupport } = await adapter();
      expect(redraftStepSupportMode()).toBe("off");
      expect(shadowRedraftStepSupport(inputOf(STOP_ONE))).toBeNull();
      expect(ruleTap.calls).toHaveLength(0);
    },
  );

  // MUTATION (red): make the adapter return null always (or compare against another spelling).
  it("control: flag `shadow`: mode is shadow, the adapter returns a record and ran the rule once", async () => {
    process.env[FLAG] = "shadow";
    const { redraftStepSupportMode, shadowRedraftStepSupport } = await adapter();
    expect(redraftStepSupportMode()).toBe("shadow");
    expectClosedRecord(shadowRedraftStepSupport(inputOf(STOP_ONE)));
    expect(ruleTap.calls).toHaveLength(1);
  });

  // MUTATION (red): read the flag once at module load (`const MODE = process.env… === "shadow"`).
  it("the flag is read on each call, not once at load", async () => {
    const { shadowRedraftStepSupport } = await adapter();
    expect(shadowRedraftStepSupport(inputOf(SERVE))).toBeNull();
    process.env[FLAG] = "shadow";
    expect(shadowRedraftStepSupport(inputOf(SERVE))).not.toBeNull();
    delete process.env[FLAG];
    expect(shadowRedraftStepSupport(inputOf(SERVE))).toBeNull();
  });
});

describe("the verdict is the rule's own (real rule, fixture rows)", () => {
  // MUTATION (red): map "no gaps" to would_stop; or return zero counts instead of the counts the rule filled in.
  it("a redraft the rule serves: would_serve, no reasons, the rule's counts, rule r3", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const r = expectClosedRecord(shadowRedraftStepSupport(inputOf(SERVE)));
    expect(r.record).toEqual({ rule: "r3", verdict: "would_serve", reasons: [], ...SERVE.golden.counts });
    expect(r.attrs["mira.redraft_step_support_shadow.verdict"]).toBe("would_serve");
  });

  // MUTATION (red): keep the citation id in a reason ("1:terms"); or map any gap to would_serve; or drop the counts.
  it.each([
    ["one reason", STOP_ONE, ["terms"]],
    ["two reasons", STOP_TWO, ["restriction", "unbound"]],
  ] as const)("a redraft the rule stops (%s): would_stop, the reason codes alone, the rule's counts, rule r3", async (_n, row, reasons) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    expect(codesOf(row)).toEqual(reasons);
    const r = expectClosedRecord(shadowRedraftStepSupport(inputOf(row)));
    expect(r.record).toEqual({ rule: "r3", verdict: "would_stop", reasons: [...reasons], ...row.golden.counts });
    expect(r.attrs["mira.redraft_step_support_shadow.verdict"]).toBe("would_stop");
  });

  // MUTATION (red): pass the adapter's inputs to the rule in another order, or drop the identity or the question.
  it("the rule is handed the redraft, the chunks, the question and the identity, once", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const input = inputOf(STOP_TWO);
    shadowRedraftStepSupport(input);
    expect(ruleTap.calls).toHaveLength(1);
    const [answer, chunks, question, identity] = ruleTap.calls[0] as RuleArgs;
    expect(answer).toBe(input.answer);
    expect(chunks).toEqual(input.chunks);
    expect(question).toBe(input.question);
    expect(identity).toBe(input.identity);
  });
});

describe("reasons are unique and sorted, counts are the rule's (stand-in rule)", () => {
  // MUTATION (red): drop the de-duplication or the sort of `reasons`; or build the counts before the rule ran.
  it("gaps out of order, the same reason under two citation ids: each code once, sorted; the counts the rule wrote are copied", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const written: Counts = { clauses_page: 7, clauses_lead_in: 1, clauses_safety: 2, clauses_pointer: 3, clauses_unaccounted: 5 };
    let handed: unknown = "not called";
    ruleTap.impl = (...a: unknown[]) => {
      handed = a[4] === undefined ? undefined : { ...(a[4] as Counts) };
      Object.assign(a[4] as Counts, written);
      return [
        { citationId: "2", reason: "value" },
        { citationId: "1", reason: "terms" },
        { citationId: "1", reason: "value" },
        { citationId: null, reason: "no_page" },
        { citationId: "3", reason: "terms" },
        { citationId: "2", reason: "identifier" },
      ] satisfies Gap[];
    };
    const r = expectClosedRecord(shadowRedraftStepSupport(inputOf(SERVE)));
    // The adapter hands the rule a fresh, zeroed counts object and reads the same object back.
    expect(handed).toEqual(ZERO);
    expect(r.record).toEqual({ rule: "r3", verdict: "would_stop", reasons: ["identifier", "no_page", "terms", "value"], ...written });
  });

  // MUTATION (red): swap would_serve and would_stop; or hand the rule no counts object (control of the test above).
  it("control: the same stand-in with no gaps is would_serve with the counts it wrote", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    ruleTap.impl = (...a: unknown[]) => {
      (a[4] as Counts).clauses_page = 4;
      return [];
    };
    const r = expectClosedRecord(shadowRedraftStepSupport(inputOf(STOP_ONE)));
    expect(r.record).toEqual({ rule: "r3", verdict: "would_serve", reasons: [], ...ZERO, clauses_page: 4 });
  });
});

describe("never throws; an inconclusive run is `error`, not a verdict", () => {
  // MUTATION (red): remove the adapter's try/catch; or copy the thrown message into the record or the attributes;
  // or keep the counts the rule had written before it threw.
  it.each([
    ["an Error", () => new Error("boom QZX4471 transducer")],
    ["a string", () => "boom QZX4471 transducer"],
    ["undefined", () => undefined],
  ])("the rule throws %s: no throw, verdict error, reasons ['error'], zero counts, nothing of the thrown value", async (_n, thrown) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    ruleTap.impl = (...a: unknown[]) => {
      (a[4] as Counts).clauses_page = 3;
      throw thrown();
    };
    let out: ShadowResult = null;
    expect(() => {
      out = shadowRedraftStepSupport(inputOf(SERVE));
    }).not.toThrow();
    expect(ruleTap.calls).toHaveLength(1);
    const r = expectClosedRecord(out);
    expect(r.record).toEqual({ rule: "r3", verdict: "error", reasons: ["error"], ...ZERO });
    expect(r.attrs).toEqual({ "mira.redraft_step_support_shadow.verdict": "error", "mira.redraft_step_support_shadow.rule": "r3" });
    expect(JSON.stringify(r)).not.toMatch(/boom|QZX4471|transducer/i);
  });

  // MUTATION (red): treat a `budget` or `error` gap like any other gap (would_stop).
  it.each([
    ["budget alone", [{ citationId: null, reason: "budget" }], ["budget"]],
    ["error alone", [{ citationId: null, reason: "error" }], ["error"]],
    ["budget beside a real gap", [{ citationId: "1", reason: "terms" }, { citationId: null, reason: "budget" }], ["budget", "terms"]],
    ["error beside a real gap", [{ citationId: "2", reason: "value" }, { citationId: null, reason: "error" }], ["error", "value"]],
  ] as [string, Gap[], string[]][])("the rule returns %s: verdict error (inconclusive), the reasons kept", async (_n, gaps, reasons) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    ruleTap.impl = () => gaps;
    const r = expectClosedRecord(shadowRedraftStepSupport(inputOf(SERVE)));
    expect(r.record.verdict).toBe("error");
    expect(r.record.reasons).toEqual(reasons);
    expect(r.attrs["mira.redraft_step_support_shadow.verdict"]).toBe("error");
  });

  // MUTATION (red): as above (a `budget` gap read as would_stop). No stand-in here: without the adapter's own
  // size limits this is the real rule's length cap; with them the adapter answers before the rule is asked
  // (the tests under "size limits" below pin which). Either way the record is error / budget.
  it("a redraft over 100,000 characters (no stand-in rule): verdict error, reasons ['budget']", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const long = `${"Torque the four manifold bolts to 38 Nm. ".repeat(2600)}[1]`;
    expect(long.length).toBeGreaterThan(100_000);
    const r = expectClosedRecord(shadowRedraftStepSupport({ ...inputOf(SERVE), answer: long }));
    expect(r.record.verdict).toBe("error");
    expect(r.record.reasons).toEqual(["budget"]);
  });

  // MUTATION (red): read the input outside the adapter's try/catch (e.g. `input.chunks[0].content` before it).
  it("odd inputs do not throw (real rule): empty redraft, no chunks, a chunk with no page number", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const base = inputOf(SERVE);
    for (const input of [
      { ...base, answer: "" },
      { ...base, chunks: [] },
      { ...base, chunks: [{ ...base.chunks[0], sourcePage: null }] },
      { ...base, question: "", identity: "" },
    ]) {
      let out: ShadowResult = null;
      expect(() => {
        out = shadowRedraftStepSupport(input);
      }).not.toThrow();
      expectClosedRecord(out);
    }
  });
});

describe("codes and counts only: no text of the redraft, the question, the identity or the page", () => {
  // Words that appear in exactly the input named, and in no key or code of the record.
  const ANSWER_WORDS = ["transducer", "manifold", "PT-7", "E-stop", "4.2 mA", "38 Nm", "210 bar", "cross pattern"];
  const QUESTION_WORDS = ["corrective", "ZX-451"];
  const IDENTITY_WORDS = ["Zephyr", "ZX-9000"];
  const PAGE_WORDS = ["MIRACUSTOMERTEST-7731", "encoder", "LE-3", "Overtravel", "Troubleshooting"];

  // MUTATION (red): add any text field to the record or the attributes (the redraft, a gap's citation id with
  // its clause, the question, the identity, a page excerpt), or any key beyond the documented ones.
  it.each([
    ["served by the rule", SERVE],
    ["stopped by the rule (one reason)", STOP_ONE],
    ["stopped by the rule (two reasons)", STOP_TWO],
  ] as const)("a redraft %s: exactly the documented keys, and none of the inputs' words", async (_n, row) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const input = inputOf(row);
    // Preconditions: each word really is in its input.
    for (const w of ANSWER_WORDS) expect(input.answer).toContain(w);
    for (const w of QUESTION_WORDS) expect(input.question).toContain(w);
    for (const w of IDENTITY_WORDS) expect(input.identity).toContain(w);
    for (const w of PAGE_WORDS) expect(input.chunks[0].content).toContain(w);

    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    const json = JSON.stringify(r).toLowerCase();
    for (const w of [...ANSWER_WORDS, ...QUESTION_WORDS, ...IDENTITY_WORDS, ...PAGE_WORDS]) expect(json).not.toContain(w.toLowerCase());
    // No string in the result is anything but a closed code, a documented key or the rule version.
    const strings = [...Object.keys(r.record), ...Object.keys(r.attrs), ...Object.values(r.attrs).map(String), r.record.rule, r.record.verdict, ...r.record.reasons];
    const closed = new Set([...RECORD_KEYS, ...ATTR_KEYS, ...VERDICTS, ...REASONS, "r3"]);
    for (const s of strings) expect(closed.has(s)).toBe(true);
    // Every other value is a number.
    for (const k of COUNT_KEYS) expect(typeof r.record[k]).toBe("number");
  });

  // MUTATION (red): write to one of the input's own fields (e.g. lower-case `input.identity` in place).
  // This row has ONE chunk, so a reorder or a trim of `input.chunks` is NOT seen here: the two
  // three-chunk tests below see it.
  it("the input is not changed by the adapter", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const input = inputOf(STOP_TWO);
    const before = JSON.stringify(input);
    shadowRedraftStepSupport(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  // The route hands the adapter its live chunk list and reads that list again afterwards (the evidence
  // judge, the claim verifier, the evidence-frame label), so the adapter must leave it exactly as it was.
  /** STOP_TWO's page as chunk [1], then two other fixture pages, with page numbers that are NOT in sorted order. */
  const threeChunks = (): Input => {
    const base = inputOf(STOP_TWO);
    return {
      ...base,
      chunks: [
        { content: base.chunks[0].content, sourceUrl: "doc", sourcePage: 7 },
        { content: FIXTURE.pages[1], sourceUrl: "doc", sourcePage: 2 },
        { content: FIXTURE.pages[2], sourceUrl: "doc-b", sourcePage: 5 },
      ],
    };
  };
  const deepFreeze = (input: Input): Input => {
    for (const c of input.chunks) Object.freeze(c);
    Object.freeze(input.chunks);
    return Object.freeze(input);
  };
  function expectThreeChunksUntouched(input: Input, refs: Chunk[], before: string) {
    expect(input.chunks).toHaveLength(3);
    expect(input.chunks.map((c) => c.sourcePage)).toEqual([7, 2, 5]);
    // The same three objects, in the same order, with the same content.
    input.chunks.forEach((c, i) => expect(c).toBe(refs[i]));
    expect(JSON.stringify(input)).toBe(before);
  }

  // MUTATION (red): reorder or trim the chunk list in place, behind a cast (the parameter is read-only):
  //   (input.chunks as unknown as unknown[]).reverse();     (input.chunks as unknown as unknown[]).splice(1);
  // On a frozen list either one throws inside the adapter, which then records `error`.
  it("three chunks in non-sorted page order, deep-frozen: order, length and content unchanged, and the verdict is not `error`", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const input = deepFreeze(threeChunks());
    // Preconditions: three different pages, not in page order, and really frozen all the way down.
    expect(new Set(input.chunks.map((c) => c.content)).size).toBe(3);
    expect(input.chunks.map((c) => c.sourcePage)).not.toEqual([...input.chunks.map((c) => c.sourcePage)].sort());
    expect(Object.isFrozen(input) && Object.isFrozen(input.chunks) && input.chunks.every((c) => Object.isFrozen(c))).toBe(true);
    const refs = [...input.chunks];
    const before = JSON.stringify(input);

    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    expect(ruleTap.calls).toHaveLength(1);
    // A conclusive verdict: nothing in the adapter or the rule tried to write to the frozen input.
    expect(["would_serve", "would_stop"]).toContain(r.record.verdict);
    expect(r.record.reasons).not.toContain("error");
    expect(r.record.reasons).not.toContain("budget");
    expectThreeChunksUntouched(input, refs, before);
    // Control: freezing is not what gives the verdict. The same input, not frozen, gives the same record.
    expect(shadowRedraftStepSupport(threeChunks())).toEqual(r);
  });

  // MUTATION (red): as above. This is the list as the route hands it over (NOT frozen), so a reorder or a
  // trim that a frozen list would have refused (or one wrapped in its own try/catch) is seen here.
  it("three chunks in non-sorted page order, not frozen: order, length and content unchanged", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    const input = threeChunks();
    expect(Object.isFrozen(input.chunks)).toBe(false);
    const refs = [...input.chunks];
    const before = JSON.stringify(input);
    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    expect(["would_serve", "would_stop"]).toContain(r.record.verdict);
    expectThreeChunksUntouched(input, refs, before);
  });
});

describe("size limits: an input over a limit is never handed to the rule (#6047 A1)", () => {
  // The limits are written out here, not read from the adapter: a changed constant must not move these tests with it.
  const LIMIT = { answer: 3000, identity: 600, question: 4000 } as const;
  type Field = keyof typeof LIMIT;
  const FIELDS = ["answer", "identity", "question"] as const;
  /** A string of exactly `n` characters (`.length`, the unit the limits are in). */
  const SEED = "Torque the four manifold bolts to 38 Nm [1]. ";
  const sized = (n: number) => SEED.repeat(Math.ceil(n / SEED.length)).slice(0, n);
  /** The served row with ONE field resized; the other two stay the fixture's own (far under their limits). */
  const resized = (field: Field, n: number): Input => ({ ...inputOf(SERVE), [field]: sized(n) });
  /** A stand-in rule that serves and writes counts: if the rule IS asked, the record says so. */
  const servingRule = () => {
    ruleTap.impl = (...a: unknown[]) => {
      (a[4] as Counts).clauses_page = 2;
      return [];
    };
  };
  const BUDGET_RECORD = { rule: "r3", verdict: "error", reasons: ["budget"], ...ZERO };
  const RULE_ASKED_RECORD = { rule: "r3", verdict: "would_serve", reasons: [], ...ZERO, clauses_page: 2 };

  it("precondition: `sized` gives exact lengths, and the fixture row is far under all three limits", () => {
    for (const n of [600, 601, 4000, 4001, 3000, 3001]) expect(sized(n)).toHaveLength(n);
    const base = inputOf(SERVE);
    for (const f of FIELDS) expect(base[f].length).toBeLessThan(LIMIT[f] / 2);
  });

  // MUTATION (red): change a limit's value, or stop exporting it by this name.
  it("the three limits are exported by name: 3,000 (redraft), 600 (identity), 4,000 (question)", async () => {
    const m = (await adapter()) as unknown as Record<string, unknown>;
    expect(m.SHADOW_MAX_ANSWER_CHARS).toBe(3000);
    expect(m.SHADOW_MAX_IDENTITY_CHARS).toBe(600);
    expect(m.SHADOW_MAX_QUESTION_CHARS).toBe(4000);
  });

  // MUTATION (red): remove this field's check (each of the three removals fails its own row, and only that row).
  it.each(FIELDS)("the %s one character over its limit: the rule is NOT called; the record is error / ['budget'] / zero counts", async (field) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    servingRule();
    const input = resized(field, LIMIT[field] + 1);
    // Preconditions: this field is over by exactly one, and it is the only field over its limit.
    expect(input[field]).toHaveLength(LIMIT[field] + 1);
    for (const f of FIELDS) if (f !== field) expect(input[f].length).toBeLessThanOrEqual(LIMIT[f]);

    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    expect(ruleTap.calls).toHaveLength(0);
    expect(r.record).toEqual(BUDGET_RECORD);
    expect(r.attrs).toEqual({ "mira.redraft_step_support_shadow.verdict": "error", "mira.redraft_step_support_shadow.rule": "r3" });
  });

  // Controls (the other direction). MUTATION (red): compare with `>=` instead of `>` (each fails its own row),
  // or refuse every input.
  it.each(FIELDS)("control: the %s exactly AT its limit: the rule IS called, once, and its verdict is recorded", async (field) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    servingRule();
    const input = resized(field, LIMIT[field]);
    expect(input[field]).toHaveLength(LIMIT[field]);

    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    expect(ruleTap.calls).toHaveLength(1);
    // The rule was handed the full-length input, not a cut one.
    const [answer, , question, identity] = ruleTap.calls[0] as RuleArgs;
    expect({ answer, question, identity }).toEqual({ answer: input.answer, question: input.question, identity: input.identity });
    expect(r.record).toEqual(RULE_ASKED_RECORD);
  });

  it("control: all three exactly at their limits at once: the rule is called once", async () => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    servingRule();
    const input: Input = { ...inputOf(SERVE), answer: sized(LIMIT.answer), identity: sized(LIMIT.identity), question: sized(LIMIT.question) };
    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    expect(ruleTap.calls).toHaveLength(1);
    expect(r.record).toEqual(RULE_ASKED_RECORD);
  });

  // MUTATION (red): check the sizes before the flag (an oversized input then gets a record with the flag off).
  it.each(FIELDS)("the flag unset, the %s over its limit: still null, and the rule is not called", async (field) => {
    const { shadowRedraftStepSupport } = await adapter();
    servingRule();
    expect(shadowRedraftStepSupport(resized(field, LIMIT[field] + 1))).toBeNull();
    expect(ruleTap.calls).toHaveLength(0);
  });
});

describe("the adapter writes nothing to the console (#6047 C5)", () => {
  const METHODS = ["log", "warn", "error", "info", "debug", "trace"] as const;
  const spies: { name: string; spy: { mock: { calls: unknown[][] }; mockRestore: () => void } }[] = [];
  beforeEach(() => {
    for (const name of METHODS) spies.push({ name, spy: vi.spyOn(console, name).mockImplementation(() => {}) });
  });
  afterEach(() => {
    for (const { spy } of spies.splice(0)) spy.mockRestore();
  });
  const consoleCalls = () => spies.flatMap(({ name, spy }) => spy.mock.calls.map((c) => [name, ...c]));

  // MUTATION (red): log on the normal path (`console.log(input.answer, input.question)`), or in the catch
  // (`console.error("[step-support shadow] failed", err, input.answer)`); the second fails only the "throws" row.
  it.each([
    ["a redraft the rule serves (real rule)", () => inputOf(SERVE), null, "would_serve"],
    ["a redraft the rule stops (real rule)", () => inputOf(STOP_TWO), null, "would_stop"],
    [
      "the rule throws an Error that carries the redraft",
      () => inputOf(STOP_ONE),
      (...a: unknown[]) => {
        throw new Error(`boom ${String(a[0])}`);
      },
      "error",
    ],
    ["the rule reports its budget", () => inputOf(SERVE), () => [{ citationId: null, reason: "budget" }], "error"],
    // No verdict named: the adapter's size limit answers this one once it exists, the real rule before that.
    ["a redraft of 6,001 characters (over the adapter's size limit)", () => ({ ...inputOf(SERVE), answer: "Torque the manifold bolts. ".repeat(223).slice(0, 6001) }), null, null],
  ] as [string, () => Input, null | ((...a: unknown[]) => unknown), string | null][])("%s: no console call of any kind", async (_n, make, impl, verdict) => {
    process.env[FLAG] = "shadow";
    const { shadowRedraftStepSupport } = await adapter();
    ruleTap.impl = impl;
    const input = make();
    if (verdict === null) expect(input.answer).toHaveLength(6001);
    const r = expectClosedRecord(shadowRedraftStepSupport(input));
    // Precondition: the path named was the one taken.
    if (verdict !== null) expect(r.record.verdict).toBe(verdict);
    expect(spies).toHaveLength(METHODS.length);
    expect(consoleCalls()).toEqual([]);
  });

  it("control: the spies do see a console call", () => {
    console.warn("seen");
    expect(consoleCalls()).toEqual([["warn", "seen"]]);
  });
});
