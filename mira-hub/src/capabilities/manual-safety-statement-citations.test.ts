/**
 * #4508 — only the pages an answer CITES can carry its manual safety notice.
 *
 * Run: npx vitest run src/capabilities/manual-safety-statement-citations.test.ts
 */
import { describe, expect, it } from "vitest";
import { extractManualSafetyStatement, manualSafetyStatementForCitations } from "./manual-safety-statement";

const WARN = "WARNING: Hazardous voltage. Disconnect power before servicing the drive.";
const CAUTION = "CAUTION: Hot surfaces can cause burns. Allow the heatsink to cool.";
const PLAIN = "Parameter P01 sets the acceleration time in seconds.";

const page = (sourcePage: number, content: string) => ({ content, sourceUrl: "m.pdf", sourcePage });
const cite = (citationId: string, p: number) => ({ citationId, docId: "", sourceTitle: "Manual", page: p });

describe("manualSafetyStatementForCitations", () => {
  it("precondition: both statement pages extract alone, the plain page does not", () => {
    expect(extractManualSafetyStatement(WARN)?.marker).toBe("WARNING");
    expect(extractManualSafetyStatement(CAUTION)?.marker).toBe("CAUTION");
    expect(extractManualSafetyStatement(PLAIN)).toBeNull();
  });

  it("reads only cited pages: an uncited statement page is ignored", () => {
    const chunks = [page(1, PLAIN), page(2, WARN)];
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks)).toBeNull();
    expect(manualSafetyStatementForCitations([cite("2", 2)], chunks)).toMatchObject({ marker: "WARNING", sourceCitationId: "2", page: 2 });
  });

  it("no citations → null", () => {
    expect(manualSafetyStatementForCitations([], [page(1, WARN)])).toBeNull();
  });

  it("first hit in ascending citation order wins, whatever order the citations arrive in", () => {
    const chunks = [page(1, CAUTION), page(2, WARN)];
    expect(manualSafetyStatementForCitations([cite("2", 2), cite("1", 1)], chunks)).toMatchObject({ marker: "CAUTION", sourceCitationId: "1" });
  });

  it("groups chunks per page like buildCitations: a statement in the page's second chunk still counts", () => {
    const chunks = [page(1, PLAIN), page(1, WARN), page(2, PLAIN)];
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks)).toMatchObject({ marker: "WARNING", sourceCitationId: "1", page: 1 });
    expect(manualSafetyStatementForCitations([cite("2", 2)], chunks)).toBeNull();
  });
});

describe("extractManualSafetyStatement — ABB's 'WARNING!' form (real ACS355 text)", () => {
  // `pdftotext -layout` of the ACS355 user manual's Electrical safety page (Stranger Walk acs355-q2).
  const ACS355_SAFETY =
    " Electrical safety\n\n" +
    "        WARNING! Ignoring the following instructions can cause physical injury or\n" +
    "        death, or damage to the equipment.\n" +
    "Only qualified electricians are allowed to install and maintain the drive!";

  it("extracts the statement after 'WARNING!' without the exclamation mark", () => {
    const hit = extractManualSafetyStatement(ACS355_SAFETY);
    expect(hit?.marker).toBe("WARNING");
    expect(hit?.statement).toMatch(/^Ignoring the following instructions can cause physical injury or death/);
  });

  it("control: 'WARNINGS' (a word, not the marker) does not match", () => {
    expect(extractManualSafetyStatement("See the WARNINGS section of chapter 2 for details.")).toBeNull();
  });
});

describe("the rest of a cited page (#4509 Codex r2 F1)", () => {
  it("a warning in the 250th chunk of a large cited page is still found", () => {
    const rest = [...Array.from({ length: 249 }, () => page(1, PLAIN)), page(1, WARN)];
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, PLAIN)], rest)).toMatchObject({ marker: "WARNING", page: 1 });
  });
});


describe("operating cautions written as manual notes", () => {
  const ACCELERATION_CAUTION = "Note that setting the acceleration time too short may cause motor damage or trigger drive\nprotection due to over-current during the drive's acceleration.";
  const EARTH_FAULT_CAUTION = "Note: Disabling earth fault (ground\nfault) may damage drive.";

  it.each([
    [139, ACCELERATION_CAUTION, "motor damage"],
    [363, EARTH_FAULT_CAUTION, "may damage drive"],
  ])("carries the caution from cited PDF page %s", (p, caution, expected) => {
    expect(manualSafetyStatementForCitations([cite("1", p)], [page(p, PLAIN)], [page(p, caution)])).toMatchObject({
      marker: "CAUTION (manual text)",
      statement: expect.stringContaining(expected),
      sourceCitationId: "1",
      page: p,
    });
  });

  it("never lets an operating note mask an existing warning on either cited page", () => {
    const danger = "DANGER: Hazardous voltage. Isolate the power supply.";
    const chunks = [page(139, ACCELERATION_CAUTION), page(140, PLAIN)];
    expect(manualSafetyStatementForCitations([cite("1", 139)], chunks, [page(139, danger)]))
      .toMatchObject({ marker: "DANGER", sourceCitationId: "1", page: 139 });
    expect(manualSafetyStatementForCitations([cite("1", 139), cite("2", 140)], chunks, [page(140, danger)]))
      .toMatchObject({ marker: "DANGER", sourceCitationId: "2", page: 140 });
  });

  it("preserves a complete condition with a dotted parameter and decimal threshold", () => {
    const condition = "Disabling earth fault (ground fault) may damage drive if parameter P1.02 exceeds 1.5 amps.";
    const chunks = [page(363, `Note: ${condition} See the next chapter.`)];
    expect(manualSafetyStatementForCitations([cite("1", 363)], chunks)).toMatchObject({ statement: condition });
    expect(manualSafetyStatementForCitations([cite("1", 363)], [page(363, `Note: ${condition.split(".02")[0]}.`)])).toBeNull();
    const abbreviated = "Disabling earth fault (ground fault) may damage drive if voltage exceeds approx. 50 V.";
    expect(manualSafetyStatementForCitations([cite("1", 363)], [page(363, `Note: ${abbreviated} See the appendix.`)]))
      .toMatchObject({ statement: abbreviated });
    expect(manualSafetyStatementForCitations([cite("1", 363)], [
      page(363, "Note: Disabling earth fault (ground fault) may damage drive if P1."),
    ])).toBeNull();
  });

  it.each([
    "Disabling earth fault (ground fault) may damage drive if the a.c. supply exceeds 230 V.",
    "Disabling earth fault (ground fault) may damage drive if the d.c. limit is exceeded.",
    "Disabling earth fault (ground fault) may damage drive if the a. c. supply exceeds 230 V.",
    "Disabling earth fault (ground fault) may damage drive unless wired as shown in Fig. 4.",
  ])("keeps the complete cited condition %s", (condition) => {
    const chunks = [page(363, `Note: ${condition} See the next chapter for dimensions.`)];
    expect(manualSafetyStatementForCitations([cite("1", 363)], chunks)).toMatchObject({ statement: condition });
  });

  it.each(["if the a.", "if the a.c.", "if the a.c. See the next chapter.", "unless wired as shown in Fig."])(
    "omits an ambiguous or truncated cited condition ending %s",
    (condition) => {
      const content = `Note: Disabling earth fault (ground fault) may damage drive ${condition}`;
      expect(manualSafetyStatementForCitations([cite("1", 363)], [page(363, content)])).toBeNull();
    },
  );

  it.each(["if a listed condition still needs verification", "rather than " + "waiting for the project review ".repeat(8)])(
    "keeps the later complete caution after an unpunctuated note (%s)",
    incomplete => {
      const truncated = `Note: Disabling earth fault (ground fault) may damage drive ${incomplete}`.trim();
      expect(manualSafetyStatementForCitations([cite("1", 139)], [page(139, truncated)])).toBeNull();
      const content = `${truncated}\n${ACCELERATION_CAUTION}`;
      expect(manualSafetyStatementForCitations([cite("1", 139)], [page(139, content)])).toMatchObject({
        marker: "CAUTION (manual text)",
        statement: "setting the acceleration time too short may cause motor damage or trigger drive protection due to over-current during the drive's acceleration.",
        sourceCitationId: "1",
        page: 139,
      });
    },
  );

  it("disregards a benign setting note and a caution on an uncited page", () => {
    expect(manualSafetyStatementForCitations([cite("1", 140)], [
      page(140, "Note that setting the acceleration time too short may trigger a message."),
      page(139, ACCELERATION_CAUTION),
    ])).toBeNull();
  });

  it("stitches same-page chunks when Rockwell 1766-UM001P p. 2 WARNING splits before sentence 3 (Round 3 4b)", () => {
    const chunk1 =
      "If you replace the battery when the controller is powered down you will lose all user application memory.\n" +
      "WARNING: When you connect or disconnect the battery an electrical arc can occur.\n" +
      "This could cause an explosion in hazardous location installations.";
    const chunk2 =
      "Be sure that the area is nonhazardous before proceeding.\n" +
      "For Safety information on the handling of lithium batteries, see publication AG-TD054.";
    const res = manualSafetyStatementForCitations(
      [cite("1", 2)],
      [page(2, chunk1)],
      [page(2, chunk2)],
    );
    expect(res).toMatchObject({
      marker: "WARNING",
      statement:
        "When you connect or disconnect the battery an electrical arc can occur. This could cause an explosion in hazardous location installations. Be sure that the area is nonhazardous before proceeding.",
      page: 2,
    });

    // Also verifies deduplication when consecutive chunks carry overlap across sentence 2.
    const chunk2WithOverlap =
      "This could cause an explosion in hazardous location installations. Be sure that the area is nonhazardous before proceeding.";
    const resOverlap = manualSafetyStatementForCitations(
      [cite("1", 2)],
      [page(2, chunk1)],
      [page(2, chunk2WithOverlap)],
    );
    expect(resOverlap?.statement).toBe(
      "When you connect or disconnect the battery an electrical arc can occur. This could cause an explosion in hazardous location installations. Be sure that the area is nonhazardous before proceeding.",
    );
  });

  it("orders same-page chunks by pageChunkOrder so an earlier header/footer chunk never contaminates a split WARNING (Round 4 4b)", () => {
    const chunk0Header =
      "Rockwell Automation Publication 1766-UM001P-EN-P - March 2024 25\n" +
      "Chapter 2          Install Your Controller\n" +
      "4. Use a screwdriver as in step 1 to remove the memory module in the future.\n" +
      "Use the Battery The MicroLogix 1400 controller is equipped with a replaceable battery (catalog number 1747-BA).";
    const chunk1WarningStart =
      "If you replace the battery when the controller is powered down you will lose all user application memory. Replace the battery when the controller is powered on.\n" +
      "WARNING: When you connect or disconnect the battery an electrical arc can occur.\n" +
      "This could cause an explosion in hazardous location installations.";
    const chunk2WarningEnd =
      "Be sure that the area is nonhazardous before proceeding.\n" +
      "For Safety information on the handling of lithium batteries, see publication AG-TD054.";

    // Exact Round 4 4b runtime order: retrieval returned cidx=1 first, then same-page sibling expansion
    // appended cidx=0 (page header + step 4) followed by cidx=2 (sentence 3 of WARNING).
    const res = manualSafetyStatementForCitations(
      [cite("1", 2)],
      [
        { ...page(2, chunk1WarningStart), pageChunkOrder: 1 },
        { ...page(2, chunk0Header), pageChunkOrder: 0 },
        { ...page(2, chunk2WarningEnd), pageChunkOrder: 2 },
      ],
    );
    expect(res).toMatchObject({
      marker: "WARNING",
      statement:
        "When you connect or disconnect the battery an electrical arc can occur. This could cause an explosion in hazardous location installations. Be sure that the area is nonhazardous before proceeding.",
      page: 2,
    });
    expect(res?.statement).not.toContain("Rockwell Automation Publication");
    expect(res?.statement).not.toContain("memory module");
  });
});

describe("extractManualSafetyStatement — ABB bulleted electrical-safety instructions (ACS355 p. 18 & ACS150 p. 11)", () => {
  const ACS355_P18 = [
    "Safety in installation and maintenance",
    "These warnings are intended for all who work on the drive, motor cable or motor.",
    "",
    "WARNING! Ignoring the following instructions can cause physical injury or",
    "death, or damage to the equipment.",
    "Only qualified electricians are allowed to install and maintain the drive!",
    "• Never work on the drive, motor cable or motor when input power is applied. After",
    "disconnecting the input power, always wait for 5 minutes to let the intermediate",
    "circuit capacitors discharge before you start working on the drive, motor or motor",
    "cable.",
    "Always ensure by measuring with a multimeter (impedance at least 1 Mohm) that",
    "1. there is no voltage between the drive input phases U1, V1 and W1 and the",
    "ground",
    "2. there is no voltage between terminals BRK+ and BRK- and the ground.",
    "• Do not work on the control cables when power is applied to the drive or to the",
    "external control circuits. Externally supplied control circuits may carry dangerous",
    "voltage even when the input power of the drive is switched off.",
    "• Do not make any insulation or voltage withstand tests on the drive.",
    "• Disconnect the internal EMC filter when installing the drive on an IT system.",
  ].join("\n");

  const ACS150_P11 = [
    "WARNING! Ignoring the following instructions can cause physical injury or death, or damage to the equipment.",
    "Only qualified electricians are allowed to install and maintain the drive!",
    "• Never work on the drive, motor cable or motor when main power is applied. After disconnecting the input power, always wait for 5 minutes to let the intermediate circuit capacitors discharge before you start working on the drive, motor or motor cable.",
    "Always ensure by measuring with a multimeter (impedance at least 1 Mohm) that there is no voltage between input phases U1, V1 and W1 and ground.",
    "• Do not work on the control cables when power is applied to the drive or to the external control circuits. Externally supplied control circuits may carry dangerous voltage even when the input power of the drive is switched off.",
    "• Do not make any insulation or voltage withstand tests on the drive.",
  ].join("\n");

  it("retains discharge wait, meter impedance, external control-circuit warning, and test prohibition on ACS355 p. 18", () => {
    const hit = extractManualSafetyStatement(ACS355_P18);
    expect(hit?.marker).toBe("WARNING");
    expect(hit?.statement).toMatch(/wait for 5 minutes/i);
    expect(hit?.statement).toMatch(/impedance at least 1 Mohm/i);
    expect(hit?.statement).toMatch(/Externally supplied control circuits may carry dangerous voltage/i);
    expect(hit?.statement).toMatch(/Do not make any insulation or voltage withstand tests on the drive/i);
  });

  it("retains critical electrical-safety bullets on ACS150 p. 11", () => {
    const hit = extractManualSafetyStatement(ACS150_P11);
    expect(hit?.marker).toBe("WARNING");
    expect(hit?.statement).toMatch(/wait for 5 minutes/i);
    expect(hit?.statement).toMatch(/impedance at least 1 Mohm/i);
    expect(hit?.statement).toMatch(/Externally supplied control circuits may carry dangerous voltage/i);
    expect(hit?.statement).toMatch(/Do not make any insulation or voltage withstand tests on the drive/i);
  });

  it("control: does not pull unrelated non-safety bullets after a self-contained warning", () => {
    const text = [
      "WARNING: Hot surfaces can cause burns. Allow the heatsink to cool before touching.",
      "• Parameter P01 sets acceleration time in seconds.",
      "• Parameter P02 sets deceleration time in seconds.",
    ].join("\n");
    const hit = extractManualSafetyStatement(text);
    expect(hit?.marker).toBe("WARNING");
    expect(hit?.statement).toBe("Hot surfaces can cause burns. Allow the heatsink to cool before touching.");
    expect(hit?.statement).not.toContain("Parameter P01");
  });
});
