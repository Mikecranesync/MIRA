/**
 * When "correction:" in an answer is content and not drafting residue (#6194, rebuilt in #6223).
 * Tests the PRODUCTION checker (capabilities/answer-hygiene.ts). These cases moved here from the
 * guarded route test garbled-output.test.ts; release through the notebook POST is covered by
 * output-hygiene-release.route.test.ts.
 *
 * Two labels can be content:
 *  - a manual's own "Correction:" label (native reviews 3 and 4, F15), cited by a marker that
 *    resolves on this turn;
 *  - "<term> correction:" closing a technical term (#6194). This applies only when a marker on
 *    the corrective statement itself resolves to a page whose model-visible text uses that exact
 *    term, and nothing in the statement is a self-edit. Without the per-citation pages the
 *    exception does not apply at all.
 *
 * Run: npx vitest run src/capabilities/__tests__/answer-hygiene-correction-label.test.ts
 */
import { describe, expect, it } from "vitest";
import { checkAnswerHygiene } from "@/capabilities/answer-hygiene";

type Ctx = Parameters<typeof checkAnswerHygiene>[1];
const Q = { question: "How do I correct the hose fault?" };
const released = (t: string, ctx: Ctx) => expect(checkAnswerHygiene(t, ctx)).toEqual({ ok: true });
const withheld = (t: string, ctx: Ctx) => expect(checkAnswerHygiene(t, ctx)).toMatchObject({ ok: false, code: "draft_marker" });

const TERM_PAGE =
  "Power factor correction: set P0-40 to the recommended value. Fault correction: inspect the cable. Error correction: P0-12.";
/** One retrieved page, citation [1], whose text uses all three terms. */
const TERM: Ctx = { ...Q, citedPages: [[TERM_PAGE]] };
const PAGE1: Ctx = { ...Q, citedPages: [["Inspect the cable for wear."]] };

describe("the cited technical-term exception", () => {
  it.each([
    "Power factor correction: use the recommended setting [1].",
    "**Fault correction:** Inspect the cable [1].",
    "Set P0-12 for error correction: enabled [1].",
    "### Power factor correction:\nUse the recommended setting [1].",
    "### Power factor correction:\r\nUse the recommended setting [1].", // R1 F3: CRLF from the provider
    "### Power factor correction:\r\n\r\nUse the recommended setting [1].",
    // R2 F2 keeps a citation placed just after the statement's closing punctuation.
    "Fault correction: inspect the cable. [1]",
    // R2 F3 controls: the same Markdown structures around a clean cited instruction.
    "### Fault correction:\n> Inspect the cable [1].",
    "### Fault correction:\n1. Inspect the cable [1].",
  ])("releases %j", (t) => released(t, TERM));

  it.each([
    "Wait, correction: use 10 A [1].",
    "(Correction: use 10 A) [1].",
    "Power factor correction: use the recommended setting.", // uncited
    "Minor correction: use 10 A [1].",
    "Quick correction: use 10 A [1].",
    "Actually correction: use 10 A [1].",
    "Fault correction: I was wrong above, use 10 A [1].",
    "Power factor correction: use 10 A [1]. Wait, correction: use 12 A [1].",
    // R1 F1: a term the page never uses is not a label, and a wrapped self-edit is still a self-edit.
    "Use setting A [1]. Factual correction: use setting B [1].",
    "**Fault correction:** (I was wrong above.) Inspect the cable [1].",
    "Fault correction: \"Sorry, earlier I meant\" inspect the cable [1].",
    // R1 F2: a marker that resolves to no page of this turn does not vouch.
    "Power factor correction: check the equipment manual [99].",
    "### Power factor correction:\nUse the recommended setting [99].",
    // R2 F3: a blockquote or a numbered item does not hide the self-edit below a heading.
    "### Fault correction:\n> I was wrong above. Inspect the cable [1].",
    "### Fault correction:\n1. I was wrong above. Inspect the cable [1].",
    "### Fault correction:\n> 1. **I was wrong above.** Inspect the cable [1].",
    // A self-edit anywhere in the corrective statement, not only as its first word.
    "Fault correction: the value I gave above was wrong, use 10 A [1].",
    "Fault correction: use 10 A instead of what I said earlier [1].",
    // R2 F2: the qualifying marker must sit on the corrective statement itself.
    "Fault correction: inspect the cable [99]. The manual also lists connector wear [1].",
    "Fault correction: inspect the cable. The manual also lists connector wear [1].",
  ])("withholds %j", (t) => withheld(t, TERM));
});

describe("R2 F1: only the page the correction itself cites can vouch for the term", () => {
  const TWO: Ctx = { ...Q, citedPages: [["Inspect the connector before the cable."], ["Factual correction: inspect the cable first."]] };
  it("withholds a correction citing [1] when only page [2] uses the term", () =>
    withheld("Inspect the connector first [1]. Factual correction: inspect the cable first [1].", TWO));
  it("control: the same correction citing [2], the page that uses the term, is released", () =>
    released("Inspect the connector first [1]. Factual correction: inspect the cable first [2].", TWO));
  it("the term is read inside one passage: two passages of one page do not combine into it", () =>
    withheld("Fault correction: inspect the cable [1].", { ...Q, citedPages: [["Check the drive for a fault", "correction of the wiring is required."]] }));
  it("the term is word-bounded: a page saying 'Default correction' does not vouch for 'Fault correction'", () =>
    withheld("Fault correction: inspect the cable [1].", { ...Q, citedPages: [["Default correction: none."]] }));
  it("a word that announces an edit is never a term, even when the cited page happens to use it", () =>
    withheld("Minor correction: use 10 A [1].", { ...Q, citedPages: [["Minor correction: use 10 A."]] }));
  it("a file name or title in the flat sources is not page text", () =>
    withheld("Fault correction: inspect the cable [1].", { ...Q, sources: ["Inspect the cable.", "Fault correction guide", "fault-correction.pdf"], citedPages: [["Inspect the cable."]] }));
});

describe("fail closed: no per-citation pages, no term exception", () => {
  it("a caller passing only the flat sources never exempts a term label, even when they use the term", () =>
    withheld("Power factor correction: use the recommended setting [1].", { ...Q, sources: [TERM_PAGE] }));
  it("a general turn with no retrieved pages never exempts it", () =>
    withheld("Power factor correction: check the equipment manual [99].", { ...Q, sources: [], citedPages: [] }));
});

describe("the manual's own Correction: label", () => {
  it("needs a marker that resolves on this turn when the turn's pages are known", () => {
    released("**Correction:** Inspect the cable [1].", PAGE1);
    withheld("**Correction:** Inspect the cable [99].", PAGE1);
    withheld("**Correction:** Inspect the cable [1].", { ...Q, citedPages: [] });
  });
  it("a blockquote or numbered item below the heading does not hide a self-edit", () => {
    withheld("### Correction:\n> I was wrong above. Inspect the cable [1].", PAGE1);
    withheld("### Correction:\n1. I was wrong above. Inspect the cable [1].", PAGE1);
    released("### Correction:\n> Inspect the cable [1].", PAGE1);
    released("### Correction:\n1. Inspect the cable [1].", PAGE1);
  });
  it("a caller that passes no pages keeps main's rule: any cited marker", () => {
    released("**Correction:** Inspect the cable [2].", Q);
    withheld("**Correction:** Inspect the cable.", Q);
  });
  it("a bare CR or a Unicode line separator starts a new line, as main's ^ treats it", () => {
    released("Check the drive [1].\rCorrection: inspect the cable [1].", Q);
    released("Check the drive [1].\u2028Correction: inspect the cable [1].", PAGE1);
    withheld("Check the drive [1].\rCorrection: I was wrong above [1].", Q);
  });
});

// #6223 round 3 (https://github.com/Mikecranesync/MIRA/pull/6223#issuecomment-7266178897).
describe("#6223 R3: citation ids, indentation, closing quotes and hyphenated terms", () => {
  const LABEL_PAGE: Ctx = { ...Q, citedPages: [["Fault correction: inspect the cable. Connector wear is the other listed cause."]] };
  it("F4: a padded marker is not a citation id the route emits, so it vouches for nothing", () => {
    withheld("Fault correction: inspect the cable [01].", LABEL_PAGE);
    withheld("**Correction:** Inspect the cable [01].", PAGE1);
    withheld("**Correction:** Inspect the cable [0].", PAGE1);
    released("Fault correction: inspect the cable [1].", LABEL_PAGE);
    released("**Correction:** Inspect the cable [1].", PAGE1);
  });
  it("F4 control: a caller that passes no pages keeps main's any-marker rule for the Correction: label", () => {
    released("**Correction:** Inspect the cable [01].", Q);
  });
  it("F5: an indented label under a numbered step is read as main reads it", () => {
    released("1. Check the drive [1].\n\n   **Correction:** Inspect the cable [1].", PAGE1);
    released("1. Check the drive [1].\n\n\tCorrection: Inspect the cable [1].", PAGE1);
    withheld("1. Check the drive [1].\n\n   **Correction:** I was wrong above [1].", PAGE1);
    withheld("1. Check the drive [1].\n\n   **Correction:** Inspect the cable [99].", PAGE1);
  });
  it("F2: a closing quote or bracket after the full stop still ends the corrective statement", () => {
    withheld("Fault correction: “Inspect the cable [99].” Connector wear is the other listed cause [1].", LABEL_PAGE);
    withheld("Fault correction: (inspect the cable [99].) Connector wear is the other listed cause [1].", LABEL_PAGE);
    released("Fault correction: “Inspect the cable [1].” Connector wear is the other listed cause [1].", LABEL_PAGE);
    released("Fault correction: “Inspect the cable.” [1]", LABEL_PAGE);
  });
  it("F6: the page's term must match the answer's term in full, hyphenated compounds included", () => {
    const EARTH: Ctx = { ...Q, citedPages: [["Earth-fault correction: inspect the cable."]] };
    withheld("Fault correction: inspect the cable [1].", EARTH);
    released("Earth-fault correction: inspect the cable [1].", EARTH);
  });
});
