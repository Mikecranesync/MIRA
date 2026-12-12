/**
 * #6532 / #6368: a power-draw answer that quotes one row of a spec table gets
 * the same table's other power and current rows, verbatim, cited to the same
 * excerpt. Fixture: the staging acceptance pages (tools/qa/dogfood_regression_acceptance.py,
 * run_siemens_spec_table) through the real chunker.
 */
import { describe, expect, it } from "vitest";
import { chunkText } from "@/lib/node-knowledge-ingest";
import { citedExcerpts, completeSpecRows } from "../spec-row-completion";

const P2 = [
  "A.10.2 SM 1232 analog output module specifications",
  "Table A-149 General specifications",
  "Technical data SM 1232 AQ 2 x 14 bit SM 1232 AQ 4 x 14 bit",
  "Article number 6ES7232-4HB32-0XB0 6ES7232-4HD32-0XB0",
  "Dimensions W x H x D (mm) 45 x 100 x 75",
  "Weight 180 grams",
  "Power dissipation 1.8 W 2.0 W",
  "Current consumption (SM Bus) 80 mA",
  "Current consumption (24 V DC) 45 mA (no load)",
  "Table A-150 Analog outputs",
  "Technical data SM 1232 AQ 2 x 14 bit SM 1232 AQ 4 x 14 bit",
  "Number of outputs 2 4",
  "Range +/-10 V, 0 to 20 mA, or 4 mA to 20 mA",
  "Maximum output short circuit current Voltage mode: <= 24 mA",
  "Isolation (field side to logic) none",
].join("\n");
const P4 = [
  "Technical data CM 1241 RS422/485",
  "Flow control XON/XOFF supported for the RS422 mode",
  "Table A-259 Power supply",
  "Technical data CM 1241 RS422/485",
  "Power loss (dissipation) 1.1 W",
  "From +5 V DC 220 mA",
].join("\n");
const ASK = "For the job sheet: list the power draw of the CM 1241 and of the SM 1232 AQ 2x14, and say whether either is isolated.";
// The failing staging draft: 1.8 W kept, both current rows dropped.
const DRAFT = "CM 1241: 1.1 W, 220 mA from +5 V DC [2]; isolated, 707 V DC [3]. SM 1232 AQ 2x14: 1.8 W [1]; no isolation [1].";
const excerpts = () => [{ n: 1, content: chunkText(P2)[0]! }, { n: 2, content: chunkText(P4)[0]! }];

describe("#6532 dense spec-table rows are completed from the cited table", () => {
  it("adds the SM bus 80 mA and 24 V DC 45 mA rows, verbatim, cited [1]", () => {
    const out = completeSpecRows(ASK, DRAFT, excerpts());
    expect(out).not.toBeNull();
    expect(out).toContain("Current consumption (SM Bus) 80 mA [1]");
    expect(out).toContain("Current consumption (24 V DC) 45 mA (no load) [1]");
    expect(out!.startsWith(DRAFT)).toBe(true);
  });

  it("never adds a row from another table or module, nor one already present", () => {
    const out = completeSpecRows(ASK, DRAFT, excerpts())!;
    expect(out).not.toMatch(/(?<![\d.])(24|20) mA/); // Table A-150 rows are not power rows of A-149
    expect(out.match(/1\.1 W/g)).toHaveLength(1);
    expect(out.match(/220 mA/g)).toHaveLength(1);
  });

  it("never adds a power row of the next table in the same excerpt (another module)", () => {
    const next = `${P2}\nTable A-151 General specifications SM 1231 AI 4 x 13 bit\nPower dissipation 1.5 W\nCurrent consumption (SM Bus) 60 mA`;
    const out = completeSpecRows(ASK, DRAFT, [{ n: 1, content: next }])!;
    expect(out).toContain("80 mA [1]");
    expect(out).not.toMatch(/60 mA|1\.5 W/);
  });

  it("#6543 R1 F1: a shared power value never pulls another module's rows, on the same page or a page cited for something else", () => {
    const other = "Table A-200 General specifications\nTechnical data SM 1231 AI 8 x 13 bit\nPower dissipation 1.8 W\nCurrent consumption (SM Bus) 240 mA";
    const out = completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1].", [{ n: 1, content: `${P2}\n${other}` }])!;
    expect(out).toContain("Current consumption (SM Bus) 80 mA [1]");
    expect(out).not.toContain("240 mA");
    const cm = "Table A-259 Power supply\nTechnical data CM 1241 RS422/485\nPower loss (dissipation) 1.8 W\nFrom +5 V DC 220 mA";
    const iso = completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1]. The CM 1241 is isolated [2].", [{ n: 1, content: P2 }, { n: 2, content: cm }])!;
    expect(iso).not.toContain("220 mA");
  });

  it("#6543 R1 F1: when two tables of the same module both match the quoted value, nothing is added", () => {
    const twin = "Table A-151 General specifications\nTechnical data SM 1232 AQ 4 x 14 bit\nPower dissipation 1.8 W\nCurrent consumption (SM Bus) 91 mA";
    expect(completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1].", [{ n: 1, content: `${P2}\n${twin}` }])).toBeNull();
  });

  it("#6543 R1 F3: two rows with the same value are told apart by their supply", () => {
    const table = "Table A-149 General specifications\nTechnical data SM 1232 AQ 2 x 14 bit\nPower dissipation 1.8 W\nCurrent consumption (backplane) 45 mA\nCurrent consumption (24 V DC) 45 mA";
    const out = completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W, 45 mA from the backplane [1].", [{ n: 1, content: table }])!;
    expect(out).toContain("Current consumption (24 V DC) 45 mA [1]");
    expect(out).not.toContain("(backplane) 45 mA [1]");
  });

  it("#6543 R1 F4 / R2 F4: sibling passages are read in physical order, whatever the retrieval order", () => {
    const page = { docId: "d", sourceUrl: "upload://d", sourcePage: 2 };
    const sm = { ...page, pageChunkOrder: 0, content: "Table A-149 General specifications\nTechnical data SM 1232 AQ 2 x 14 bit\nPower dissipation 1.8 W" };
    const cur = { ...page, pageChunkOrder: 1, content: "Current consumption (SM Bus) 80 mA" };
    const other = { ...page, pageChunkOrder: 2, content: "Table A-200 General specifications\nTechnical data SM 1231 AI 8 x 13 bit\nPower dissipation 1.5 W\nCurrent consumption (SM Bus) 240 mA" };
    const outs = [[sm, cur, other], [other, cur, sm], [cur, other, sm], [cur, sm, other]].map((order) => completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1].", citedExcerpts(order, 1200)));
    for (const out of outs) {
      expect(out).toContain("Current consumption (SM Bus) 80 mA [1]");
      expect(out).not.toContain("240 mA");
    }
    // Without a physical order the passages are not joined, and nothing is added.
    const unordered = [sm, cur].map(({ pageChunkOrder: _o, ...c }) => c);
    expect(completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1].", citedExcerpts(unordered, 1200))).toBeNull();
  });

  it("#6543 R2 F1: a module cited for isolation in another clause of the same sentence gets no power rows", () => {
    const cm = "Table A-259 Power supply\nTechnical data CM 1241 RS422/485\nPower loss (dissipation) 1.8 W\nFrom +5 V DC 220 mA";
    const out = completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1]; the CM 1241 is isolated [2].", [{ n: 1, content: P2 }, { n: 2, content: cm }])!;
    expect(out).toContain("80 mA [1]");
    expect(out).not.toContain("220 mA");
    expect(completeSpecRows(ASK, "SM 1232 and CM 1241 draw 1.8 W [1].", [{ n: 1, content: P2 }])).toBeNull();
  });

  it("#6543 R2 F6: a row with one value per model column is never appended", () => {
    const two = "Table A-149 General specifications\nTechnical data SM 1232 AQ 2 x 14 bit SM 1232 AQ 4 x 14 bit\nPower dissipation 1.8 W 2.0 W\nCurrent consumption (SM Bus) 80 mA 160 mA\nCurrent consumption (24 V DC) 45 mA (no load)";
    const out = completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W [1].", [{ n: 1, content: two }])!;
    expect(out).not.toContain("160 mA");
    expect(out).toContain("Current consumption (24 V DC) 45 mA (no load) [1]");
  });

  it("#6543 R2 F7: a module heading followed by a cited power bullet is completed", () => {
    const out = completeSpecRows(ASK, "**SM 1232 AQ 2x14**\n- Power dissipation: 1.8 W [1]", [{ n: 1, content: P2 }])!;
    expect(out).toContain("80 mA [1]");
  });

  it("#6543 R1 F2: only what the prompt showed: a cut passage loses its partial last row", () => {
    const content = "Table A-149 General specifications\nTechnical data SM 1232\nPower dissipation 1.8 W\nCurrent consumption (SM Bus) 80 mA";
    const ex = citedExcerpts([{ docId: "d", sourceUrl: "upload://d", sourcePage: 2, content }], content.length - 3);
    expect(ex[0]!.content).not.toContain("80");
    expect(completeSpecRows(ASK, "SM 1232: 1.8 W [1].", ex)).toBeNull();
  });

  it("control: an answer that already lists every row is unchanged (null)", () => {
    const full = `${DRAFT} Current consumption 80 mA (SM bus) and 45 mA (24 V DC) [1].`;
    expect(completeSpecRows(ASK, full, excerpts())).toBeNull();
  });

  it("control: a question that does not ask for power or current is unchanged", () => {
    expect(completeSpecRows("Is the SM 1232 isolated?", DRAFT, excerpts())).toBeNull();
  });

  it("control: a table the answer does not quote from is not touched", () => {
    expect(completeSpecRows(ASK, "The CM 1241 is an RS422/485 module [2].", excerpts())).toBeNull();
    // Quoting one row of Table A-259 does complete it with the other.
    expect(completeSpecRows(ASK, "CM 1241: 1.1 W [2].", excerpts())).toContain("From +5 V DC 220 mA [2]");
  });

  it("control: rows from an excerpt the answer does not cite are never added", () => {
    expect(completeSpecRows(ASK, "SM 1232 AQ 2x14: 1.8 W.", excerpts())).toBeNull();
  });
});
