// The citation quote must show the claim the question names (2026-10-07 Pixel acceptance).
//
// On staging (turn caf50e49) the technician asked "What does fault F004 mean on this drive".
// The cited chunk is the PowerFlex 525 fault table from 520-PC001 p.2. The F007 row matched
// "does" and "drive" and outscored the F004 row, so the persisted quote never showed F004 and
// the technician who opened the proof saw text that does not support the answer.
import { citationSupportGaps, diagnosticEvidence, diagnosticRowSupportGaps, withDiagnosticWarnings } from "./supporting-quote";
import { lampStateQuestion } from "./table-rows";
import { describe, it, expect } from "vitest";
import { claimIdentifiers, relevantQuoteWindow } from "../lib/quote-window";

// The persisted chunk text, verbatim from the staging turn's evidence.
const PF525_FAULT_TABLE =
  "ional fault.\nF003 Power Loss Monitor the incoming AC line for low voltage or line power interruption. Check\n" +
  "input fuses. Reduce load.\nF004(1) UnderVoltage Monitor the incoming AC line for low voltage or line power interruption.\n" +
  "F005(1) OverVoltage Monitor the AC line for high line voltage or transient conditions. Motor\n" +
  "regeneration can also cause bus overvoltage. Extend the decel time or install\ndynamic brake resistor.\n" +
  "F006(1) Motor Stalled Increase P041, A442, A444, or A446 [Accel Time x] or reduce load so drive output\n" +
  "current does not exceed the current set by parameter A484 or A485 [Current\nLimit x]. Check for overhauling load.\n" +
  "F007(1) Motor Overload An excessive motor load exists. Reduce load so drive output current does not\n" +
  "exceed the current set by parameter P033 [Motor OL Current]. Verify A530 [Boost\nSelect] setting.\n" +
  "F008(1) Heatsink OvrTmp Check for blocked or dirty heatsink fins. Verify that ambient temperature has not\n" +
  "exceeded the rated ambient temperature.\n";

const SCY_LED_TABLE = [
  "TSX SCY 21601 — Meaning of LEDs",
  "RUN | ERR | CH0 | Comments",
  "On | On | (1) | Serious fault on built-in channel.",
  "On | Flashing | Off | Configuration fault. No device OK on channel.",
  "On | Off | Flashing | Line activity.",
].join("\n");

describe("G01 diagnostic row boundaries", () => {
  const f004Question = "PowerFlex 525 F004, what should I check?";
  const scyQuestion = "SCY ERR blinking — what does it mean?";
  const cite = (content: string) => [{ content, sourcePage: 2, sourceUrl: "manual.pdf" }];

  it("keeps the F004 definition and its own action out of both adjacent rows", () => {
    const quote = relevantQuoteWindow(PF525_FAULT_TABLE, f004Question);
    expect(quote).toContain("F004(1) UnderVoltage");
    expect(quote).toContain("Monitor the incoming AC line");
    expect(quote).not.toMatch(/F003|input\s+fuses|F005/i);
  });

  it("rejects F003's action even alongside wording supported for F004", () => {
    const chunks = cite(PF525_FAULT_TABLE);
    expect(citationSupportGaps("F004 is undervoltage. Monitor incoming AC line voltage [1].", chunks, f004Question)).toEqual([]);
    expect(citationSupportGaps("F004 is undervoltage: monitor incoming AC line voltage and check input fuses [1].", chunks, f004Question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
  });

  it("accepts a diagnostic step affirmed by the separately cited fault passage", () => {
    const table = cite(PF525_FAULT_TABLE)[0];
    const procedure = { ...table, sourcePage: 3, content: "F004 troubleshooting\nCheck the input fuses. Inspect the supply." };
    const chunks = [table, procedure];
    expect(citationSupportGaps("Check the input fuses [2].", chunks, f004Question)).toEqual([]);
    expect(citationSupportGaps("Check the input fuses [1].", chunks, f004Question)).toContainEqual({
      citationId: "1", reason: "row",
    });
    expect(citationSupportGaps("Replace the input fuses [2].", chunks, f004Question)).toContainEqual({
      citationId: "2", reason: "row",
    });
    for (const content of [
      "F004 troubleshooting\nDo not check the input fuses.",
      "This section does not apply to F004.\nCheck the input fuses.",
      "F004 troubleshooting\nThe following section is not for F004.\nCheck the input fuses.",
      "F004 troubleshooting\nDo not check the input fuses.\nCheck the input fuses.",
      "F003 troubleshooting\nCheck the input fuses.",
      "F004 troubleshooting\nF003: Check the input fuses.",
    ]) {
      expect(citationSupportGaps("Check the input fuses [2].", [table, { ...procedure, content }], f004Question)).toContainEqual({
        citationId: "2", reason: "row",
      });
    }
  });

  it("accepts a faithful shortening of the separate F004 step and rejects a changed action (R2 F8)", () => {
    const table = cite(PF525_FAULT_TABLE)[0];
    const chunks = [table, { ...table, sourcePage: 3, content: "F004 troubleshooting\nInspect the input fuses." }];
    expect(citationSupportGaps("Inspect the fuses [2].", chunks, f004Question)).toEqual([]);
    for (const answer of ["Replace the fuses [2].", "Inspect the fuses and bus capacitors [2].", "Do not inspect the fuses [2]."]) {
      expect(citationSupportGaps(answer, chunks, f004Question)).toContainEqual({ citationId: "2", reason: "row" });
    }
  });

  it("keeps a warning that shares the fault table's chunk, never an adjacent row's text (R2 F7)", () => {
    const warning = "Wait for the stored charge to dissipate before servicing.";
    const content = [
      "F003 Power Loss Check input fuses. WARNING: Remove the fuse cover before testing.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
      "",
      "WARNING: " + warning,
    ].join("\n");
    const chunks = cite(content);
    const scoped = diagnosticEvidence(chunks, f004Question);
    expect(scoped.map((c) => c.content)).toEqual(["F004 UnderVoltage Monitor incoming AC line voltage."]);
    const generation = withDiagnosticWarnings(scoped, chunks, f004Question).map((c) => c.content).join("\n");
    expect(generation).toContain("Monitor incoming AC line voltage");
    expect(generation).toContain(warning);
    expect(generation).not.toMatch(/fuse cover|input fuses|deceleration/);
    // Control: with no warning paragraph, nothing is added.
    const plain = cite(content.split("\n").slice(0, 3).join("\n"));
    const plainScoped = diagnosticEvidence(plain, f004Question);
    expect(withDiagnosticWarnings(plainScoped, plain, f004Question)).toEqual(plainScoped);
  });

  it.each([
    ["piped", [
      "| RUN | ERR | CH0 | Comments |",
      "| On | Flashing | Off | Configuration fault. |",
      "| | | | Do not restart the channel while this persists. |",
      "| On | On | (1) | Serious fault on built-in channel. |",
      "| | | | Replace the module before restarting. |",
    ]],
  ])("keeps a wrapped LED description with its own row only (%s, R2 F9)", (_form, lines) => {
    const question = "SCY RUN on and ERR blinking: what does it mean?";
    const [scoped] = diagnosticEvidence(cite(lines.join("\n")), question);
    expect(scoped.content).toContain("Configuration fault.");
    expect(scoped.content).toContain("Do not restart the channel while this persists.");
    expect(scoped.content).not.toMatch(/Serious fault|Replace the module/);
    expect(relevantQuoteWindow(scoped.content, question)).toContain("Do not restart the channel");
  });

  it("keeps a warning printed directly under the last fault row, with no blank line (R3 F7)", () => {
    const warning = "Wait for the stored charge to dissipate before servicing.";
    for (const marker of ["WARNING: ", "DANGER "]) {
      const chunks = cite([
        "F003 Power Loss Check input fuses.",
        "F004 UnderVoltage Monitor incoming AC line voltage.",
        "F005 OverVoltage Extend deceleration time.",
        marker + warning,
      ].join("\n"));
      const scoped = diagnosticEvidence(chunks, f004Question);
      expect(scoped.map((c) => c.content)).toEqual(["F004 UnderVoltage Monitor incoming AC line voltage."]);
      const generation = withDiagnosticWarnings(scoped, chunks, f004Question).map((c) => c.content).join("\n");
      expect(generation).toContain(warning);
      expect(generation).not.toMatch(/input fuses|deceleration/);
    }
    // Control: a warning inside an adjacent row's own cell stays that row's text.
    const embedded = cite([
      "| F003 | Power Loss | Check input fuses. |",
      "| F004 | UnderVoltage | Monitor incoming AC line voltage. |",
      "| F005 | OverVoltage | WARNING: Remove the fuse cover before testing. |",
    ].join("\n"));
    const embeddedScoped = diagnosticEvidence(embedded, f004Question);
    expect(withDiagnosticWarnings(embeddedScoped, embedded, f004Question).map((c) => c.content).join("\n"))
      .not.toMatch(/fuse cover/);
  });

  it("never attaches a following unpiped section to the last LED row (R3 F9)", () => {
    const lines = [
      "| RUN | ERR | CH0 | Comments |",
      "| On | On | (1) | Serious fault on built-in channel. |",
      "| On | Flashing | Off | Configuration fault. |",
      "Module replacement",
      "Replace the module.",
    ];
    const [scoped] = diagnosticEvidence(cite(lines.join("\n")), "SCY RUN on and ERR blinking: what does it mean?");
    expect(scoped.content).toContain("Configuration fault.");
    expect(scoped.content).not.toMatch(/Module replacement|Replace the module/);
  });

  it("requires a shortened procedure step to keep its conditions (R3 F8)", () => {
    const table = cite(PF525_FAULT_TABLE)[0];
    const conditional = [table, { ...table, sourcePage: 3, content: "F004 troubleshooting\nInspect the input fuses only after isolating power." }];
    expect(citationSupportGaps("Inspect the fuses [2].", conditional, f004Question)).toContainEqual({ citationId: "2", reason: "row" });
    expect(citationSupportGaps("Inspect the fuses only after isolating power [2].", conditional, f004Question)).toEqual([]);
  });

  it("keeps a distinct same-page F004 procedure next to the selected row (R4 F11)", () => {
    const table = cite(PF525_FAULT_TABLE)[0];
    const procedure = { ...table, content: "F004 troubleshooting\nMeasure the DC bus voltage at the terminals." };
    const scoped = diagnosticEvidence([table, procedure], f004Question);
    const text = scoped.map((c) => c.content).join("\n");
    expect(text).toContain("Monitor the incoming AC line");
    expect(text).toContain("Measure the DC bus voltage");
    expect(text).not.toMatch(/F003|input\s+fuses|F005/i);
    expect(new Set(scoped.map((c) => `${c.sourceUrl}#${c.sourcePage}`))).toEqual(new Set(["manual.pdf#2"]));
    expect(citationSupportGaps("Measure the DC bus voltage at the terminals [1].", scoped, f004Question)).toEqual([]);
    // Controls: a same-page passage for another fault, or for several, stays out.
    for (const content of [
      "F003 troubleshooting\nMeasure the DC bus voltage at the terminals.",
      "F004 and F005 troubleshooting\nMeasure the DC bus voltage at the terminals.",
      "Measure the DC bus voltage at the terminals.",
    ]) {
      expect(diagnosticEvidence([table, { ...procedure, content }], f004Question).map((c) => c.content).join("\n"))
        .not.toContain("Measure the DC bus voltage");
    }
  });

  it("treats a neighboring row from another code family as an adjacent row (R5 F12)", () => {
    const chunks = cite([
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "0x14A0 Network Fault Check fieldbus wiring.",
    ].join("\n"));
    expect(diagnosticEvidence(chunks, f004Question).map((c) => c.content)).toEqual(["F004 UnderVoltage Monitor incoming AC line voltage."]);
    expect(citationSupportGaps("F004 means undervoltage and you should check fieldbus wiring [1].", chunks, f004Question))
      .toContainEqual({ citationId: "1", reason: "row" });
    expect(citationSupportGaps("F004 is undervoltage. Monitor incoming AC line voltage [1].", chunks, f004Question)).toEqual([]);
  });

  it("treats every row of a run of other-family codes in the same table as adjacent (R6 F12)", () => {
    const rows = [
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "0x14A0 Network Timeout Reset the network adapter.",
      "0x14B0 Wiring Fault Check fieldbus wiring.",
      "0x14C0 Encoder Loss Inspect the encoder cable.",
    ];
    // Runs of one, two and three foreign-family rows after F004, and a run before the table's own rows.
    for (const content of [rows.slice(0, 4), rows, [rows[2], rows[3], rows[0], rows[1]]].map((r) => r.join("\n"))) {
      const chunks = cite(content);
      expect(diagnosticEvidence(chunks, f004Question).map((c) => c.content)).toEqual(["F004 UnderVoltage Monitor incoming AC line voltage."]);
      for (const borrowed of ["check fieldbus wiring", "reset the network adapter"]) {
        expect(citationSupportGaps(`F004 means undervoltage and you should ${borrowed} [1].`, chunks, f004Question))
          .toContainEqual({ citationId: "1", reason: "row" });
      }
      // Control: the supported F004 answer still passes.
      expect(citationSupportGaps("F004 is undervoltage. Monitor incoming AC line voltage [1].", chunks, f004Question)).toEqual([]);
    }
    const three = cite(rows.join("\n"));
    expect(citationSupportGaps("F004 means undervoltage; inspect the encoder cable [1].", three, f004Question))
      .toContainEqual({ citationId: "1", reason: "row" });
  });

  it("keeps fast and slow flashing as different lamp states (R6 F15)", () => {
    const chunks = cite([
      "RUN | ERR | Comments",
      "On | Fast flashing | Communication lost. Check the network cable.",
      "On | Slow flashing | Firmware update in progress. Wait for it to finish.",
      "On | Off | Normal operation.",
    ].join("\n"));
    for (const slow of ["SCY ERR is flashing slowly, what does that mean?", "SCY ERR slow flashing, what does that mean?"]) {
      const text = diagnosticEvidence(chunks, slow).map((c) => c.content).join("\n");
      expect(text).toContain("Firmware update in progress");
      expect(text).not.toMatch(/Communication lost|network cable/);
      expect(citationSupportGaps("A slow ERR flash means a firmware update is in progress [1].", chunks, slow)).toEqual([]);
      expect(citationSupportGaps("It means communication was lost; check the network cable [1].", chunks, slow))
        .toContainEqual({ citationId: "1", reason: "row" });
    }
    const fast = "SCY ERR flashing fast, what does that mean?";
    expect(diagnosticEvidence(chunks, fast).map((c) => c.content).join("\n")).not.toContain("Firmware update");
    // An unspecified rate keeps both alternatives rather than resolving to one meaning.
    const either = diagnosticEvidence(chunks, "SCY ERR flashing, what does that mean?").map((c) => c.content).join("\n");
    expect(either).toContain("Communication lost");
    expect(either).toContain("Firmware update in progress");
    expect(either).not.toContain("Normal operation");
    // Comparing the two rates keeps both rows, as it did before rates were kept.
    for (const both of ["SCY ERR flashing fast or slow, what does each mean?", "SCY ERR flashing slowly/fast, which is which?"]) {
      const text = diagnosticEvidence(chunks, both).map((c) => c.content).join("\n");
      expect(text).toContain("Communication lost");
      expect(text).toContain("Firmware update in progress");
    }
  });

  it("keeps the printed flash rate in every LED row layout (#6430 F2)", () => {
    const slowMeaning = "Firmware update in progress. Wait for it to finish.";
    const fastMeaning = "Communication lost. Check the network cable.";
    const layouts: Record<string, string[]> = {
      "labeled, rate after": [`ERR flashing slowly: ${slowMeaning}`, `ERR flashing quickly: ${fastMeaning}`, "ERR off: Normal operation."],
      "labeled, rate before": [`ERR slow flashing - ${slowMeaning}`, `ERR fast flashing - ${fastMeaning}`, "ERR off - Normal operation."],
      "labeled, color and rate": [`ERR LED red blinking slowly: ${slowMeaning}`, `ERR LED red blinking rapidly: ${fastMeaning}`, "ERR LED off: Normal operation."],
      "piped, rate after": ["RUN | ERR | Comments", `On | Flashing slowly | ${slowMeaning}`, `On | Flashing quickly | ${fastMeaning}`, "On | Off | Normal operation."],
      "piped, quick before": ["RUN | ERR | Comments", `On | Slow flashing | ${slowMeaning}`, `On | Quick flashing | ${fastMeaning}`, "On | Off | Normal operation."],
      "flat, rate after": ["RUN ERR COMMENTS", `On Flashing slowly ${slowMeaning}`, `On Flashing quickly ${fastMeaning}`, "On Off Normal operation."],
    };
    for (const [layout, lines] of Object.entries(layouts)) {
      const chunks = cite(lines.join("\n"));
      const read = (question: string) => diagnosticEvidence(chunks, question).map((c) => c.content).join("\n");
      for (const slow of ["SCY ERR is flashing slowly, what does that mean?", "SCY ERR slow flashing, what does that mean?"]) {
        expect(read(slow), `${layout}: ${slow}`).toContain("Firmware update in progress");
        expect(read(slow), `${layout}: ${slow}`).not.toContain("Communication lost");
        expect(citationSupportGaps("A slow ERR flash means a firmware update is in progress [1].", chunks, slow), layout).toEqual([]);
        expect(citationSupportGaps("It means communication was lost; check the network cable [1].", chunks, slow), layout)
          .toContainEqual({ citationId: "1", reason: "row" });
      }
      expect(read("SCY ERR flashing fast, what does that mean?"), layout).not.toContain("Firmware update");
      // Control: an unspecified rate keeps both alternatives and drops the off row.
      const either = read("SCY ERR flashing, what does that mean?");
      expect(either, layout).toContain("Communication lost");
      expect(either, layout).toContain("Firmware update in progress");
      expect(either, layout).not.toContain("Normal operation");
    }
    // A rate the question names needs a row that prints it, when the table prints rates at all.
    const mixed = cite([`ERR flashing slowly: ${slowMeaning}`, `ERR flashing: ${fastMeaning}`, "ERR off: Normal operation."].join("\n"));
    const slowText = diagnosticEvidence(mixed, "SCY ERR is flashing slowly, what does that mean?").map((c) => c.content).join("\n");
    expect(slowText).toContain("Firmware update in progress");
    expect(slowText).not.toContain("Communication lost");
    // Control: with no printed rate anywhere, a rated question still gets the flashing row.
    const plain = cite([`ERR flashing: ${fastMeaning}`, "ERR off: Normal operation."].join("\n"));
    const plainText = diagnosticEvidence(plain, "SCY ERR is flashing slowly, what does that mean?").map((c) => c.content).join("\n");
    expect(plainText).toContain("Communication lost");
    expect(plainText).not.toContain("Normal operation");
  });

  it("accepts a same-chunk F004 step that an adjacent row also prints (R6 F14)", () => {
    // The selected row's own wording can carry a negation or name another code; merged into one
    // passage with the procedure, that wording used to veto the procedure's exception.
    for (const f004 of [
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F004 UnderVoltage Line voltage is not within limits.",
      "F004 UnderVoltage Same causes as F003, plus a sagging supply.",
      "F004 UnderVoltage Do not restart until the line is stable.",
    ]) {
      const table = ["F003 Power Loss Check the input fuses.", f004, "F005 OverVoltage Extend deceleration time."];
      const chunks = cite([...table, "", "F004: Troubleshooting", "Check the input fuses."].join("\n"));
      const scoped = diagnosticEvidence(chunks, f004Question);
      expect(scoped).toHaveLength(1);
      expect(scoped[0].content).toContain("Check the input fuses");
      expect(scoped[0].content).not.toMatch(/Power Loss|deceleration/);
      expect(citationSupportGaps("Check the input fuses [1].", scoped, f004Question)).toEqual([]);
      // The route checks against the original table and the scoped page together.
      expect(diagnosticRowSupportGaps("Check the input fuses [1].", chunks, scoped, f004Question)).toEqual([]);
      // Controls: without the F004 procedure the step is F003's and is withheld, and a procedure
      // paragraph that negates the step still never supports it.
      expect(diagnosticRowSupportGaps("Check the input fuses [1].", cite(table.join("\n")), cite(table.join("\n")), f004Question))
        .toContainEqual({ citationId: "1", reason: "row" });
      // A separate page that withdraws F004 in another paragraph never supports the step.
      const withdrawn = [chunks[0], { ...chunks[0], sourcePage: 3, content: "F004 troubleshooting\nCheck the input fuses.\n\nThis section does not apply to F004." }];
      expect(citationSupportGaps("Check the input fuses [2].", withdrawn, f004Question)).toContainEqual({ citationId: "2", reason: "row" });
      for (const tail of [["Do not check the input fuses while powered."], ["", "Do not check the input fuses while powered."]]) {
        const negated = [{ ...chunks[0], content: [...table, "", "F004: Troubleshooting", "Check the input fuses.", ...tail].join("\n") }];
        expect(diagnosticRowSupportGaps("Check the input fuses [1].", negated, negated, f004Question))
          .toContainEqual({ citationId: "1", reason: "row" });
      }
    }
  });

  it("lets a prohibition in any chunk of the cited page veto the F004 procedure (#6430 F1)", () => {
    const table = { content: "F003 Power Loss Check the input fuses.\nF004 UnderVoltage Monitor incoming AC line voltage.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const procedure = { ...table, sourcePage: 3, content: "F004: Troubleshooting\nCheck the input fuses." };
    const answer = "Check the input fuses [2].";
    // Precondition: the procedure alone supports the step under its own citation.
    expect(citationSupportGaps(answer, [table, procedure], f004Question)).toEqual([]);
    for (const prohibition of [
      "Do not check the input fuses.",
      "Never check the input fuses while the drive is powered.",
      "This procedure does not apply to F004.",
    ]) {
      const other = { ...procedure, content: prohibition };
      // Either chunk order on the same physical page.
      for (const page of [[procedure, other], [other, procedure]]) {
        expect(citationSupportGaps(answer, [table, ...page], f004Question)).toContainEqual({ citationId: "2", reason: "row" });
      }
      // The route's scoped view can drop the prohibiting chunk; the original page still vetoes.
      expect(diagnosticRowSupportGaps(answer, [table, procedure, other], [table, procedure], f004Question))
        .toContainEqual({ citationId: "2", reason: "row" });
    }
    // Controls: an unrelated negation on the page, or a prohibition on another page, is no veto.
    const unrelated = { ...procedure, content: "Do not touch the heatsink while it is hot." };
    expect(citationSupportGaps(answer, [table, procedure, unrelated], f004Question)).toEqual([]);
    expect(diagnosticRowSupportGaps(answer, [table, procedure, unrelated], [table, procedure], f004Question)).toEqual([]);
    const elsewhere = { ...procedure, sourcePage: 4, content: "Do not check the input fuses." };
    expect(diagnosticRowSupportGaps(answer, [table, procedure, elsewhere], [table, procedure], f004Question)).toEqual([]);
  });

  it("vetoes a shortened step when the page prohibits the full printed step (#6430 R2 F1)", () => {
    const table = { content: "F003 Power Loss Check the input fuses.\nF004 UnderVoltage Monitor incoming AC line voltage.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const procedure = { ...table, sourcePage: 3, content: "F004: Troubleshooting\nCheck the input fuses." };
    const answer = "Check fuses [2].";
    // Precondition: the shortening is faithful, so the procedure alone supports it.
    expect(citationSupportGaps(answer, [table, procedure], f004Question)).toEqual([]);
    for (const prohibition of ["Do not check the input fuses.", "Never check the input fuses while the drive is powered."]) {
      const other = { ...procedure, content: prohibition };
      for (const page of [[procedure, other], [other, procedure]]) {
        expect(citationSupportGaps(answer, [table, ...page], f004Question), prohibition).toContainEqual({ citationId: "2", reason: "row" });
      }
      expect(diagnosticRowSupportGaps(answer, [table, procedure, other], [table, procedure], f004Question), prohibition)
        .toContainEqual({ citationId: "2", reason: "row" });
      // The same prohibition inside the procedure chunk itself also vetoes the shortening.
      const inside = { ...procedure, content: `F004: Troubleshooting\nCheck the input fuses.\n${prohibition}` };
      expect(citationSupportGaps(answer, [table, inside], f004Question), prohibition).toContainEqual({ citationId: "2", reason: "row" });
    }
    // Controls: a prohibition of another action on the same fuses, an unrelated one, or one on
    // another page is no veto.
    for (const content of ["Do not replace the fuses with a higher rating.", "Do not touch the heatsink while it is hot."]) {
      const other = { ...procedure, content };
      expect(citationSupportGaps(answer, [table, procedure, other], f004Question), content).toEqual([]);
      expect(diagnosticRowSupportGaps(answer, [table, procedure, other], [table, procedure], f004Question), content).toEqual([]);
    }
    const elsewhere = { ...procedure, sourcePage: 4, content: "Do not check the input fuses." };
    expect(diagnosticRowSupportGaps(answer, [table, procedure, elsewhere], [table, procedure], f004Question)).toEqual([]);
  });

  it("binds the rows of a fault table stored one row per chunk (#6430 R2 F2)", () => {
    const layouts = {
      piped: ["F003 | Power Loss | Check the input fuses.", "F004 | UnderVoltage | Monitor incoming AC line voltage.", "F005 | OverVoltage | Extend deceleration time."],
      flat: ["F003 Power Loss Check the input fuses.", "F004 UnderVoltage Monitor incoming AC line voltage.", "F005 OverVoltage Extend deceleration time."],
    };
    for (const [layout, rows] of Object.entries(layouts)) {
      const printed = rows.map((content, order) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, pageChunkOrder: order }));
      // Printed order, and retrieval order that differs from it (the F004 row ranked first).
      for (const chunks of [printed, [printed[1], printed[2], printed[0]]]) {
        const scoped = diagnosticEvidence(chunks, f004Question);
        const text = scoped.map((c) => c.content).join("\n");
        expect(text, layout).toContain("Monitor incoming AC line voltage");
        expect(text, layout).not.toMatch(/input fuses|deceleration/);
        expect(new Set(scoped.map((c) => `${c.sourceUrl}#${c.sourcePage}`))).toEqual(new Set(["manual.pdf#2"]));
        expect(diagnosticRowSupportGaps("Monitor incoming AC line voltage [1].", chunks, scoped, f004Question), layout).toEqual([]);
        expect(diagnosticRowSupportGaps("Check the input fuses [1].", chunks, scoped, f004Question), layout)
          .toContainEqual({ citationId: "1", reason: "row" });
        expect(citationSupportGaps("Check the input fuses [1].", chunks, f004Question), layout)
          .toContainEqual({ citationId: "1", reason: "row" });
      }
    }
    // Control: a lone row on its page has no neighbors to bind against; the page is unchanged.
    const lone = [{ content: layouts.flat[1], sourceUrl: "manual.pdf", sourcePage: 2 }];
    expect(diagnosticEvidence(lone, f004Question)).toBe(lone);
  });

  it("blocks the selected row's own step when the same page restricts it (#6430 R3 F1)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const restriction = { ...table, content: "Do not check the input fuses while the drive is powered." };
    const answer = "Check the input fuses [1].";
    // Precondition: without the restriction the selected row's own step stands.
    expect(citationSupportGaps(answer, [table], f004Question)).toEqual([]);
    for (const chunks of [[table, restriction], [restriction, table]]) {
      expect(citationSupportGaps(answer, chunks, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
      expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question)).toContainEqual({ citationId: "1", reason: "row" });
      // The restriction reaches generation evidence under the same page.
      const scoped = diagnosticEvidence(chunks, f004Question);
      const text = withDiagnosticWarnings(scoped, chunks, f004Question).map((c) => c.content).join("\n");
      expect(text).toContain("Do not check the input fuses while the drive is powered.");
      expect(text).not.toMatch(/line reactor|deceleration/);
    }
    // Controls: the answer stating the page's prohibition stands; an unrelated restriction, one on
    // another page, and a negation in a neighboring list item are no veto.
    for (const qualified of ["Do not check the input fuses while the drive is powered [1].",
      "F004: do not check the input fuses while the drive is powered [1]."]) {
      expect(citationSupportGaps(qualified, [table, restriction], f004Question), qualified).toEqual([]);
    }
    // A condition of the draft's own is not the page's prohibition: it can say the opposite (#6430 R6).
    for (const reworded of ["Check the input fuses only after removing power [1].", "Check the input fuses before isolating power [1].",
      "Check the input fuses after powering the drive [1].", "Do not check the input fuses unless the drive is powered [1]."]) {
      expect(citationSupportGaps(reworded, [table, restriction], f004Question), reworded).toContainEqual({ citationId: "1", reason: "row" });
    }
    for (const other of [
      { ...restriction, content: "Do not touch the heatsink while it is hot." },
      { ...restriction, sourcePage: 4, content: "Do not check the input fuses." },
      { ...restriction, content: "- Do not reset the drive.\n- Check the input fuses." },
    ]) {
      expect(diagnosticRowSupportGaps(answer, [table, other], [table], f004Question), other.content).toEqual([]);
    }
    expect(withDiagnosticWarnings(diagnosticEvidence([table, { ...restriction, content: "Do not touch the heatsink while it is hot." }], f004Question),
      [table, { ...restriction, content: "Do not touch the heatsink while it is hot." }], f004Question).map((c) => c.content).join("\n"))
      .not.toContain("heatsink");
  });

  it("keeps a positively phrased precondition with the selected row's own step (#6430 R4 F1)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const precondition = { ...table, content: "Check the input fuses only after isolating power." };
    const answer = "Check the input fuses [1].";
    // Precondition: without the same-page condition the selected row's own step stands.
    expect(citationSupportGaps(answer, [table], f004Question)).toEqual([]);
    for (const chunks of [[table, precondition], [precondition, table]]) {
      expect(citationSupportGaps(answer, chunks, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
      expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question)).toContainEqual({ citationId: "1", reason: "row" });
      // The condition reaches generation evidence under the same page.
      const text = withDiagnosticWarnings(diagnosticEvidence(chunks, f004Question), chunks, f004Question).map((c) => c.content).join("\n");
      expect(text).toContain("Check the input fuses only after isolating power.");
      expect(text).not.toMatch(/line reactor|deceleration/);
      // Controls: the step that keeps the condition stands, in either word order.
      for (const qualified of ["Check the input fuses only after isolating power [1].", "After isolating power, check the input fuses [1]."]) {
        expect(diagnosticRowSupportGaps(qualified, chunks, [table], f004Question), qualified).toEqual([]);
      }
    }
    // Controls: a condition on another step, or on another page, is no veto and no warning.
    for (const other of [
      { ...precondition, content: "Clean the heatsink fins only after the drive cools." },
      { ...precondition, sourcePage: 4, content: "Check the input fuses only after isolating power." },
    ]) {
      expect(diagnosticRowSupportGaps(answer, [table, other], [table], f004Question), other.content).toEqual([]);
    }
    const heatsink = [table, { ...precondition, content: "Clean the heatsink fins only after the drive cools." }];
    expect(withDiagnosticWarnings(diagnosticEvidence(heatsink, f004Question), heatsink, f004Question)
      .map((c) => c.content).join("\n")).not.toContain("heatsink");
  });

  it("keeps a same-page restriction when the step is phrased as advice or carries extra words (#6430 R5 F1)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const framed = ["You should check the input fuses [1].", "Make sure to check the input fuses [1].",
      "I recommend that you check the fuses [1].", "Check the input fuses right away [1]."];
    // Precondition: with no restriction on the page, each wording of the selected row's own step stands.
    for (const answer of framed) expect(citationSupportGaps(answer, [table], f004Question), answer).toEqual([]);
    for (const restriction of ["Check the input fuses only after isolating power.", "After isolating power, check the input fuses.",
      "Do not check the input fuses while the drive is powered."]) {
      const page = { ...table, content: restriction };
      for (const chunks of [[table, page], [page, table]]) {
        for (const answer of framed) {
          expect(citationSupportGaps(answer, chunks, f004Question), `${restriction} / ${answer}`).toContainEqual({ citationId: "1", reason: "row" });
          expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question), `${restriction} / ${answer}`)
            .toContainEqual({ citationId: "1", reason: "row" });
        }
      }
    }
    // Controls: advice that keeps the printed condition stands; a condition on another step is no veto.
    const precondition = { ...table, content: "Check the input fuses only after isolating power." };
    for (const answer of ["You should check the input fuses only after isolating power [1].",
      "Make sure that, after isolating power, you check the input fuses [1]."]) {
      expect(diagnosticRowSupportGaps(answer, [table, precondition], [table], f004Question), answer).toEqual([]);
    }
    const heatsink = { ...table, content: "Clean the heatsink fins only after the drive cools." };
    for (const answer of framed) expect(diagnosticRowSupportGaps(answer, [table, heatsink], [table], f004Question), answer).toEqual([]);
  });

  it("holds every rewording of a restricted step until the answer states the restriction (#6430 R6)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const reworded = [
      "The input fuses should be checked [1].", "The input fuses need checking [1].", "Inspect the input fuses [1].",
      "Check the fuses on the input [1].", "Verify each input fuse [1].",
      // the condition reversed, denied, or moved to another sentence
      "Check the input fuses before isolating power [1].", "After you check the input fuses, isolate power [1].",
      "Check the input fuses, even without isolating power [1].", "Check the input fuses; you do not need to isolate power [1].",
      "Check the input fuses. Isolate power afterwards [1].",
    ];
    // Precondition: with no restriction on the page every one of these stands, so a hold below is the restriction's.
    for (const answer of reworded) expect(citationSupportGaps(answer, [table], f004Question), answer).toEqual([]);
    const restrictions: [string, string][] = [
      ["Check the input fuses only after isolating power.", "You should check the input fuses only after isolating power [1]."],
      ["After isolating power, check the input fuses.", "After isolating power, check the input fuses [1]."],
      ["Isolate power before checking the input fuses.", "Isolate power before checking the input fuses [1]."],
      ["WARNING: Input fuses must be checked only with power isolated.", "The input fuses must be checked only with power isolated [1]."],
      ["Do not check the input fuses while the drive is powered.", "Do not check the input fuses while the drive is powered [1]."],
    ];
    for (const [restriction, stated] of restrictions) {
      const page = { ...table, content: restriction };
      for (const chunks of [[table, page], [page, table]]) {
        for (const answer of reworded) {
          expect(citationSupportGaps(answer, chunks, f004Question), `${restriction} / ${answer}`).toContainEqual(expect.objectContaining({ reason: "row" }));
          expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question), `${restriction} / ${answer}`)
            .toContainEqual(expect.objectContaining({ reason: "row" }));
        }
        // Controls: the answer that states the restriction stands, and so does one that names nothing restricted.
        expect(diagnosticRowSupportGaps(stated, chunks, [table], f004Question), `${restriction} / ${stated}`).toEqual([]);
        expect(diagnosticRowSupportGaps("F004 is an undervoltage fault [1].", chunks, [table], f004Question), restriction).toEqual([]);
      }
    }
    // The restriction's own words, turned around: each holds under the one restriction named.
    for (const [restriction, answer] of [
      ["Check the input fuses only after isolating power.", "You need not check the input fuses only after isolating power [1]."],
      ["Check the input fuses only after isolating power.", "Check the input fuses, afterwards isolating power [1]."],
      ["Do not check the input fuses while the drive is powered.", "Check the input fuses while the drive is powered [1]."],
      ["Isolate power before checking the input fuses.", "Before checking the input fuses, reset the drive [1]."],
      ["Do not check the input fuses while the drive is powered.", "Check the input fuses while the drive is powered; do not wait [1]."],
      ["Do not check the input fuses while the drive is powered.", "Do not wait, check the input fuses while the drive is powered [1]."],
      ["Check the input fuses only after isolating power.", "Check the input fuses now rather than only after isolating power [1]."],
    ]) {
      const chunks = [table, { ...table, content: restriction }];
      expect(citationSupportGaps(answer, [table], f004Question), answer).toEqual([]);
      expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question), `${restriction} / ${answer}`)
        .toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // Controls: a sentence that describes rather than instructs holds nothing, though it negates or
    // conditions something and shares a word with the row or the question.
    for (const description of ["The drive does not log F004 while the bus is charging.", "UnderVoltage faults clear after the supply recovers.",
      "Fuses are not included with the drive.", "Note: fault codes are not shown until the drive is powered.",
      "Table 4 lists faults. Check this table before calling support."]) {
      for (const answer of ["Check the input fuses [1].", "F004 is an undervoltage fault; check the input fuses [1]."]) {
        expect(citationSupportGaps(answer, [table, { ...table, content: description }], f004Question), `${description} / ${answer}`).toEqual([]);
      }
    }
    // Nor does a negative description inside the selected row itself.
    const commLoss = { ...table, content: "F080 Other Replace the board.\nF081 Comm Loss Drive is not communicating. Check the cable.\nF082 Opt Loss Reseat the option." };
    for (const answer of ["Check the cable [1].", "F081 means the drive is not communicating; check the cable [1]."]) {
      expect(citationSupportGaps(answer, [commLoss], "PowerFlex 525 F081, what should I check?"), answer).toEqual([]);
    }
    // A rule naming one word of the step still applies.
    expect(citationSupportGaps("Check the input fuses [1].", [table, { ...table, content: "Never touch the fuses with the drive powered." }], f004Question))
      .toContainEqual({ citationId: "1", reason: "row" });
    // Controls: a restriction on another subject, on another page, or inside a neighboring row is no veto.
    for (const other of [
      { ...table, content: "Clean the heatsink fins only after the drive cools." },
      { ...table, sourcePage: 4, content: "Isolate power before checking the input fuses." },
      { ...table, content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Replace fuses only after discharge." },
    ]) {
      const chunks = other.content.startsWith("F003") ? [other] : [table, other];
      for (const answer of reworded.slice(0, 5)) expect(diagnosticRowSupportGaps(answer, chunks, [chunks[0]], f004Question), `${other.content} / ${answer}`).toEqual([]);
    }
  });

  it("holds an instruction beside a quoted restriction unless it carries the restriction itself (#6430 R6 F1)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const chunks = [table, { ...table, content: "Check the input fuses only after isolating power." }];
    const quoted = "Check the input fuses only after isolating power [1].";
    // Controls: the quoted restriction alone, and beside a sentence that instructs nothing.
    for (const answer of [quoted, `${quoted} F004 is an undervoltage fault [1].`, `F004 is an undervoltage fault [1]. ${quoted}`]) {
      expect(citationSupportGaps(answer, chunks, f004Question), answer).toEqual([]);
    }
    for (const extra of ["The input fuses should be checked before power is isolated.", "The input fuses should be checked before power is isolated [1].",
      "Do it before isolating.", "Then do it live.", "Check them live [1].", "The fuses are in the lower cabinet [1].",
      // no listed ordering word and no subject: held for adding what the page does not print
      "Check them with the supply on.", "Leave the power on for this [1].", "Do this with the drive running.",
      // only words the page prints: the bare step again, and the printed words in another order
      "Check the input fuses [1].", "Do this only after power [1].", "Isolating power only after this [1]."]) {
      // Precondition: without the restriction on the page the pair stands, so the hold below is the restriction's.
      expect(diagnosticRowSupportGaps(`Check the input fuses [1]. ${extra}`, [table], [table], f004Question), extra).toEqual([]);
      for (const answer of [`${quoted} ${extra}`, `${extra} ${quoted}`]) {
        expect(citationSupportGaps(answer, chunks, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
        expect(diagnosticRowSupportGaps(answer, chunks, [table], f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
      }
    }
  });

  it("reads an LED table only inside the chunk that prints its header (#6430 R7 F1)", () => {
    const at = (content: string, order: number | null) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, ...(order === null ? {} : { pageChunkOrder: order }) });
    // The reviewer's page: an ERR table, then a header with no ERR column, then that table's row.
    const errTable = at("RUN | ERR | Description\nOn | Flashing | Configuration fault.\nOn | Off | Normal operation.", 0);
    const ch0Header = at("RUN | CH0 | Description", 1);
    const ch0Row = at("Steady | Flashing | Network traffic.", 2);
    for (const chunks of [[errTable, ch0Header, ch0Row], [ch0Row, errTable, ch0Header], [errTable, ch0Row].map((c) => at(c.content, null))]) {
      const text = diagnosticEvidence(chunks, scyQuestion).map((c) => c.content).join("\n");
      expect(text).toBe("RUN | ERR | Description\nOn | Flashing | Configuration fault.");
      expect(citationSupportGaps("This indicates network traffic [1].", chunks, scyQuestion)).toContainEqual({ citationId: "1", reason: "row" });
      expect(citationSupportGaps("This indicates a configuration fault [1].", chunks, scyQuestion)).toEqual([]);
    }
    // A table stored one row per chunk is not rebuilt: its rows are evidence for no lamp, in any
    // layout, order or position, and an answer giving any row's meaning is held.
    const [, header, ...rows] = SCY_LED_TABLE.split("\n");
    const flat = (line: string) => line.replaceAll(" | ", " ");
    for (const lines of [[header, ...rows], [rows[1], header, rows[0], rows[2]], [header, "See the installation chapter.", ...rows], [header, ...rows].map(flat)]) {
      for (const placed of [true, false]) {
        const chunks = lines.map((line, index) => at(line, placed ? index : null));
        const text = diagnosticEvidence(chunks, scyQuestion).map((c) => c.content).join("\n");
        expect(text, lines[0]).not.toMatch(/Serious fault|Configuration fault|Line activity/);
        for (const answer of ["This indicates a serious fault [1].", "This indicates a configuration fault [1].", "This indicates line activity [1]."]) {
          expect(citationSupportGaps(answer, chunks, scyQuestion), answer).toContainEqual({ citationId: "1", reason: "row" });
        }
      }
    }
    // Control: the same table in one chunk binds its row.
    const whole = [at(SCY_LED_TABLE, 0)];
    expect(diagnosticEvidence(whole, scyQuestion)[0].content).toBe(`${header}\n${rows[1]}`);
    expect(citationSupportGaps("This indicates a configuration fault [1].", whole, scyQuestion)).toEqual([]);
  });

  it("answers a lamp-state question only from rows bound under a header in their own chunk (#6430 R8 F1)", () => {
    const at = (content: string, order: number) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, pageChunkOrder: order });
    const held = (chunks: ReturnType<typeof at>[], note: string) => {
      expect(diagnosticEvidence(chunks, scyQuestion).map((c) => c.content).join("\n"), note).not.toMatch(/Network traffic/);
      expect(citationSupportGaps("This indicates network traffic [1].", chunks, scyQuestion), note).toContainEqual({ citationId: "1", reason: "row" });
    };
    // The reviewer's page: an ERR header, a later CH0 header, and a row with a blank RUN cell.
    const page = [at("RUN | ERR | Description", 0), at("RUN | CH0 | Description", 1), at("| | Flashing | Network traffic. |", 2)];
    held(page, "printed");
    held([page[2], page[0], page[1]], "shuffled");
    // No row shape is recognized to do this: whatever a stray line looks like, it is not a bound row.
    for (const row of [" | Flashing | Network traffic.", "| - | Flashing | Network traffic. |", "Flashing | Network traffic.", "| Flashing |  | Network traffic. |",
      "Flashing Network traffic.", "- Flashing Network traffic.", "\tFlashing\tNetwork traffic.", "| Flashing slowly | Network traffic. |", "| Blinks twice | Network traffic. |",
      "| Flashing 2 Hz | - | Network traffic. |", "Network traffic. | | Flashing |", "| \u25cf | Flashing | Network traffic. |", "| X | Flashing | Network traffic. |",
      "| Lit | Flashing | Network traffic. |", "Steady Flashing Network traffic.", "| Network traffic. | Flashing |", "Network traffic occurs while the lamp flashes."]) {
      held([page[0], page[1], at(row, 2)], row);
      held([at(row, 0)], `alone: ${row}`);
    }
    // Nor does a row inside a chunk the reader cannot bind: another lamp's table, a row it cannot
    // parse, rows after the table closed, a header it does not recognize, a garbled extraction.
    for (const text of ["RUN | CH0 | Description\nSteady | Flashing | Network traffic.", "RUN | ERR | Description\nLit | Glowing | Network traffic.",
      "RUN | ERR | Description\nOn | Off | Idle.\n\nOn | Flashing | Network traffic.", "RUN | ERR | Status\nOn | Flashing | Network traffic.", "RUN ERR CH0 Comments\nNetwork traffic.\nKey:\nOff Flashing\nOn"]) {
      held([at(text, 0)], text);
      held([page[0], at(text, 1)], `beside a header: ${text}`);
    }
    // Controls. The blank-cell row under its own CH0 header answers a CH0 question.
    const ch0Question = "SCY CH0 flashing — what does it mean?";
    const ch0 = [at("RUN | CH0 | Description\n| | Flashing | Network traffic. |\n| On | Off | Idle. |", 0)];
    expect(diagnosticEvidence(ch0, ch0Question)[0].content).toBe("RUN | CH0 | Description\n| | Flashing | Network traffic. |");
    expect(citationSupportGaps("This indicates network traffic [1].", ch0, ch0Question)).toEqual([]);
    // A line that names its own lamp is bound by that name.
    const labeled = [at("ERR flashing: Network traffic.", 0)];
    expect(citationSupportGaps("This indicates network traffic [1].", labeled, scyQuestion)).toEqual([]);
    // A bound row's answer may be framed, not extended.
    const whole = [at(SCY_LED_TABLE, 0)];
    for (const answer of ["This indicates a configuration fault [1].", "According to the manual, the ERR lamp flashing indicates a configuration fault [1].",
      "ERR blinking means a configuration fault: no device is OK on the channel [1]."]) {
      expect(citationSupportGaps(answer, whole, scyQuestion), answer).toEqual([]);
    }
    for (const answer of ["This indicates a configuration fault and network traffic [1].", "This indicates a configuration fault [1]. Replace the module."]) {
      expect(citationSupportGaps(answer, whole, scyQuestion), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // Ordinary English that parses as a lamp state ("run on") is not a lamp question: its page is left as retrieved.
    const drivePage = [at("The motor runs on 24 V DC.\n| P041 | Accel Time | 10 s |", 0)];
    const ordinary = ["what does it run on", "why won't the motor run on startup", "does it run off the battery",
      "Is CH1 on the analog module 4-20 mA?", "What baud rate is COM on this drive?", "what is ch0 on the SCY card"];
    const specPage = [at("Channel 1 accepts 4-20 mA. COM port baud rate 9600.\n| CH0 | RS-485 | 19200 |", 0)];
    for (const question of ordinary) {
      expect(lampStateQuestion(question), question).toBe(false);
      expect(diagnosticEvidence(drivePage, question), question).toBe(drivePage);
      expect(diagnosticEvidence(specPage, question), question).toBe(specPage);
    }
    // The same wording on a page that prints a lamp header is held to bound rows: the page settles it.
    for (const question of ["scy run on, what does it mean", "the run is on, what does that mean"]) {
      expect(lampStateQuestion(question), question).toBe(false);
      const stray = [at("RUN | ERR | Description", 0), at("ERR | CH0 | Description", 1), at("| On | | Network traffic. |", 2)];
      expect(diagnosticEvidence(stray, question), question).toEqual([]);
      expect(citationSupportGaps("This indicates network traffic [1].", stray, question), question).toContainEqual({ citationId: "1", reason: "row" });
    }
    for (const question of ["run led on what does it mean", "run blinking what does it mean", "ERR LED on, is that a fault", scyQuestion]) {
      expect(lampStateQuestion(question), question).toBe(true);
      expect(diagnosticEvidence(drivePage, question), question).toEqual([]);
    }
    // Inside one chunk, a line that is not a row of the open table ends it: a header the reader
    // does not recognize, a caption or a paragraph may open another table.
    for (const between of ["RUN | CH0 | Status", "Channel 0 indicators", "The following applies to channel 0."]) {
      for (const flatten of [false, true]) {
        const lines = ["RUN | ERR | Description", "On | Off | Idle.", between, "Steady | Flashing | Network traffic."].map((line) => flatten ? line.replaceAll(" | ", " ") : line);
        held([at(lines.join("\n"), 0)], lines.join(" / "));
      }
    }
    // A labeled line that names a second lamp does not say whose meaning it gives.
    held([at("ERR flashing CH0: Network traffic.", 0)], "labeled, two lamps");
  });

  it("withholds a headerless piped LED row with a blank leading lamp cell (#6430 R8 F1)", () => {
    const at = (content: string, order: number | null) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, ...(order === null ? {} : { pageChunkOrder: order }) });
    const errHeader = at("RUN | ERR | Description", 0);
    const ch0Header = at("RUN | CH0 | Description", 1);
    const blankLeadRow = at("| | Flashing | Network traffic. |", 2);
    for (const chunks of [[errHeader, ch0Header, blankLeadRow], [blankLeadRow, errHeader, ch0Header], [ch0Header, blankLeadRow, errHeader]]) {
      const text = diagnosticEvidence(chunks, scyQuestion).map((c) => c.content).join("\n");
      expect(text).not.toMatch(/network traffic/i);
      expect(citationSupportGaps("This indicates network traffic [1].", chunks, scyQuestion)).toContainEqual({ citationId: "1", reason: "row" });
    }
    // Control: the same blank-cell row under its own CH0 header in one chunk supports a flashing CH0 question.
    const ownCh0 = [at("RUN | CH0 | Description\n| | Flashing | Network traffic. |", 0)];
    const ch0Question = "SCY CH0 blinking, what does it mean?";
    expect(diagnosticEvidence(ownCh0, ch0Question)[0].content).toBe("RUN | CH0 | Description\n| | Flashing | Network traffic. |");
    expect(citationSupportGaps("This indicates network traffic [1].", ownCh0, ch0Question)).toEqual([]);
  });

  it("preserves internal qualifiers (must/only) when matching a quoted prohibition (#6430 R8 F2)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const cases = [
      {
        printed: "Never check the input fuses unless the technician who must authorize the work is present.",
        verbatim: "Never check the input fuses unless the technician who must authorize the work is present [1].",
        mutated: [
          "Never check the input fuses unless the technician who authorizes the work is present [1].",
          "Never check the input fuses unless the technician who may authorize the work is present [1].",
        ],
      },
      {
        printed: "WARNING: Never check the input fuses unless only qualified personnel are present.",
        verbatim: "Never check the input fuses unless only qualified personnel are present [1].",
        mutated: [
          "Never check the input fuses unless qualified personnel are present [1].",
          "Never check the input fuses unless always qualified personnel are present [1].",
        ],
      },
    ];
    for (const { printed, verbatim, mutated } of cases) {
      const chunks = [table, { ...table, content: printed }];
      expect(citationSupportGaps(verbatim, chunks, f004Question), printed).toEqual([]);
      for (const altered of mutated) {
        expect(citationSupportGaps(altered, chunks, f004Question), altered).toContainEqual(expect.objectContaining({ reason: "row" }));
      }
    }
  });

  it("holds a tail added to a quoted restriction, and asks for every restriction in play (#6430 R6 F1)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const precondition = { ...table, content: "Check the input fuses only after isolating power." };
    const prohibition = { ...table, content: "Do not check the input fuses while the drive is powered." };
    const quoted = "Check the input fuses only after isolating power [1].";
    const forbidden = "Do not check the input fuses while the drive is powered [1].";
    expect(citationSupportGaps("Check the input fuses only after isolating power and restoring it [1].", [table, precondition], f004Question))
      .toContainEqual(expect.objectContaining({ reason: "row" }));
    // Control: advice framing around the quote stands.
    expect(citationSupportGaps("You should make sure that you check the input fuses only after isolating power [1].", [table, precondition], f004Question)).toEqual([]);
    // Every printed word of a prohibition counts, in place: an internal "must" or "only" is part of
    // the rule, and only a leading safety label is set aside (#6430 R8 F2).
    for (const rule of ["Never check the input fuses unless the technician who must authorize the work is present.",
      "Do not check the input fuses; only qualified personnel should open the enclosure.", "You must not check the input fuses while the drive is powered.",
      "The input fuses must never be checked with power applied.", "WARNING: Do not check the input fuses while the drive is powered.",
      "DO NOT CHECK THE INPUT FUSES WHILE THE DRIVE IS POWERED.", "Do not check the input fuses until the DC bus has discharged (wait 5 minutes).",
      "Do not check the input fuses, e.g. with a meter, while the drive is powered.", "Do not check the input fuses while the drive\nis powered."]) {
      const chunks = [table, { ...table, content: rule }];
      expect(citationSupportGaps(`${rule.replace("\n", " ").replace(/\.$/, "")} [1].`, chunks, f004Question), rule).toEqual([]);
      expect(citationSupportGaps("Check the input fuses [1].", chunks, f004Question), rule).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // The label may be left off the quote; the rule's own words may not be inflected.
    const labeled = [table, { ...table, content: "WARNING: Do not check the input fuses while the drive is powered." }];
    expect(citationSupportGaps("Do not check the input fuses while the drive is powered [1].", labeled, f004Question)).toEqual([]);
    expect(citationSupportGaps("Do not check the input fuse while the drive is powered [1].", labeled, f004Question)).toContainEqual(expect.objectContaining({ reason: "row" }));
    const internal = [table, { ...table, content: "Never check the input fuses unless the technician who must authorize the work is present." }];
    for (const answer of ["Never check the input fuses unless the technician who authorizes the work is present [1].",
      "Never check the input fuses unless the technician who may authorize the work is present [1].", "Never check the input fuses unless the technician is present [1]."]) {
      expect(citationSupportGaps(answer, internal, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // A prohibition that prints its own exception stands when quoted (#6430 R7 F2); the same
    // words turned around, or a turn-around word added outside the quote, are held.
    const unless = [table, { ...table, content: "Never check the input fuses unless power is isolated." }];
    expect(citationSupportGaps("Never check the input fuses unless power is isolated [1].", unless, f004Question)).toEqual([]);
    for (const answer of ["Check the input fuses unless power is isolated [1].", "Never check the input fuses unless power is isolated, even regardless [1].",
      "Unless power is isolated, check the input fuses, never [1]."]) {
      expect(citationSupportGaps(answer, unless, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // Two restrictions on one step: each stated in its own sentence stands; either alone is held.
    const both = [table, precondition, prohibition];
    expect(citationSupportGaps(`${quoted} ${forbidden}`, both, f004Question)).toEqual([]);
    expect(citationSupportGaps(`${forbidden} ${quoted}`, both, f004Question)).toEqual([]);
    for (const answer of [quoted, forbidden]) {
      expect(citationSupportGaps(answer, both, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
  });

  it("reads a prohibition wrapped across PDF lines as one clause (#6430 R3 F2)", () => {
    const table = { content: "F003 Power Loss Check the input fuses.\nF004 UnderVoltage Monitor incoming AC line voltage.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const procedure = { ...table, sourcePage: 3, content: "F004: Troubleshooting\nCheck the input fuses." };
    const answer = "Check fuses [2].";
    expect(citationSupportGaps(answer, [table, procedure], f004Question)).toEqual([]);
    for (const prohibition of ["Do not check the input\nfuses.", "Never check the\ninput fuses while the drive\nis powered."]) {
      const other = { ...procedure, content: prohibition };
      for (const page of [[procedure, other], [other, procedure]]) {
        expect(citationSupportGaps(answer, [table, ...page], f004Question), prohibition).toContainEqual({ citationId: "2", reason: "row" });
        expect(diagnosticRowSupportGaps(answer, [table, ...page], [table, procedure], f004Question), prohibition)
          .toContainEqual({ citationId: "2", reason: "row" });
      }
      const inside = { ...procedure, content: `F004: Troubleshooting\nCheck the input fuses.\n${prohibition}` };
      expect(citationSupportGaps(answer, [table, inside], f004Question), prohibition).toContainEqual({ citationId: "2", reason: "row" });
    }
    // Controls: a line break after a finished sentence, or a new list item, still ends the
    // clause, so a neighbor's negation never reads into the step.
    for (const content of ["Do not reset the drive.\nCheck the input fuses.", "1. Do not reset the drive\n2. Check the input fuses",
      "- Do not reset the drive\n- Check the input fuses"]) {
      expect(citationSupportGaps(answer, [table, procedure, { ...procedure, content }], f004Question), content).toEqual([]);
    }
  });

  it("binds unpunctuated flat fault rows stored one row per chunk (#6430 R3 F3)", () => {
    const rows = ["F003 Power Loss Check the input fuses", "F004 UnderVoltage Monitor incoming AC line voltage", "F005 OverVoltage Extend deceleration time"];
    const printed = rows.map((content, order) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, pageChunkOrder: order }));
    for (const chunks of [printed, [printed[1], printed[2], printed[0]], [printed[2], printed[0], printed[1]]]) {
      const scoped = diagnosticEvidence(chunks, f004Question);
      const text = scoped.map((c) => c.content).join("\n");
      expect(text).toContain("Monitor incoming AC line voltage");
      expect(text).not.toMatch(/input fuses|deceleration/);
      expect(diagnosticRowSupportGaps("Monitor incoming AC line voltage [1].", chunks, scoped, f004Question)).toEqual([]);
      expect(citationSupportGaps("Monitor incoming AC line voltage [1].", chunks, f004Question)).toEqual([]);
      expect(diagnosticRowSupportGaps("Check the input fuses [1].", chunks, scoped, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
      expect(citationSupportGaps("Check the input fuses [1].", chunks, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
    }
    // Control: an unpunctuated heading over the asked fault's procedure after the rows is still that
    // fault's procedure; its body is not folded into the selected row, so a neighbor's step stays out.
    const heading = { content: "F004 troubleshooting\nMeasure the DC bus voltage at the terminals.", sourceUrl: "manual.pdf", sourcePage: 2, pageChunkOrder: 3 };
    const withHeading = [...printed, heading];
    const scoped = diagnosticEvidence(withHeading, f004Question);
    const text = scoped.map((c) => c.content).join("\n");
    expect(text).toContain("Measure the DC bus voltage");
    expect(text).not.toMatch(/input fuses|deceleration/);
    expect(citationSupportGaps("Measure the DC bus voltage at the terminals [1].", withHeading, f004Question)).toEqual([]);
    expect(citationSupportGaps("Check the input fuses [1].", withHeading, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
    // The heading's body never becomes part of the selected row: a procedure that only mentions the
    // fuses must not let F003's fuse step pass as the F004 row.
    const mentions = [...printed, { ...heading, content: "F004 troubleshooting\nIf the fuses are intact, measure the DC bus voltage." }];
    expect(citationSupportGaps("Check the input fuses [1].", mentions, f004Question)).toContainEqual({ citationId: "1", reason: "row" });
    // Another fault's heading on the page stays out of the evidence.
    const other = { ...heading, content: "F005 troubleshooting\nMeasure the DC bus voltage at the terminals." };
    expect(diagnosticEvidence([...printed, other], f004Question).map((c) => c.content).join("\n")).not.toContain("Measure the DC bus");
  });

  it("decides the printed-rate requirement per lamp column (#6430 R2 F3)", () => {
    const question = "SCY RUN flashing fast and ERR flashing slowly, what does that mean?";
    const lines = [
      "RUN | ERR | Comments",
      "Fast flashing | Flashing | Link initializing.",
      "Slow flashing | Flashing | Waiting for configuration.",
      "On | Off | Normal operation.",
    ];
    const read = (rows: string[]) => diagnosticEvidence(cite(rows.join("\n")), question).map((c) => c.content).join("\n");
    // RUN prints rates, ERR does not: the RUN rate binds, ERR keeps its plain flashing row.
    const text = read(lines);
    expect(text).toContain("Link initializing");
    expect(text).not.toMatch(/Waiting for configuration|Normal operation/);
    // Control: once the ERR column prints a slow rate, an explicit slow ERR needs that row.
    const ratedErr = read([...lines, "Fast flashing | Slow flashing | Firmware fault."]);
    expect(ratedErr).toContain("Firmware fault");
    expect(ratedErr).not.toContain("Link initializing");
  });

  it("keeps an F004 procedure that shares the table's chunk (R5 F13)", () => {
    const chunks = cite([
      "F003 Power Loss Check input fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
      "",
      "F004: Troubleshooting",
      "Measure the DC bus voltage at the terminals.",
    ].join("\n"));
    const scoped = diagnosticEvidence(chunks, f004Question);
    const text = scoped.map((c) => c.content).join("\n");
    expect(text).toContain("Monitor incoming AC line voltage");
    expect(text).toContain("Measure the DC bus voltage");
    expect(text).not.toMatch(/input fuses|deceleration/);
    expect(scoped).toHaveLength(1);
    expect(citationSupportGaps("Measure the DC bus voltage at the terminals [1].", scoped, f004Question)).toEqual([]);
    // Control: a same-chunk procedure for another fault stays out.
    const other = cite(chunks[0].content.replace("F004: Troubleshooting", "F005: Troubleshooting"));
    expect(diagnosticEvidence(other, f004Question).map((c) => c.content).join("\n")).not.toContain("Measure the DC bus voltage");
  });

  it("rejects a shortened step that drops one of two coordinated targets (R4 F8)", () => {
    const table = cite([
      "F003 Power Loss Inspect output fuses.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n"))[0];
    for (const step of ["Inspect the input and output fuses.", "Inspect the input, output fuses.", "Inspect the input/output fuses."]) {
      const chunks = [table, { ...table, sourcePage: 3, content: "F004 troubleshooting\n" + step }];
      expect(citationSupportGaps("Inspect the output fuses [2].", chunks, f004Question)).toContainEqual({ citationId: "2", reason: "row" });
      expect(citationSupportGaps(step.replace(/\.$/, " [2]."), chunks, f004Question)).toEqual([]);
    }
    // Control: the plain modifier shortening still passes.
    const simple = [table, { ...table, sourcePage: 3, content: "F004 troubleshooting\nInspect the output fuses." }];
    expect(citationSupportGaps("Inspect the fuses [2].", simple, f004Question)).toEqual([]);
  });

  it("keeps both rows when one lamp name carries alternative states (R3 F10)", () => {
    const question = "SCY ERR on or blinking, what does each mean?";
    const chunks = cite(SCY_LED_TABLE);
    expect(diagnosticEvidence(chunks, question).map((c) => c.content).join("\n"))
      .toMatch(/Serious fault[\s\S]*Configuration fault/);
    const answer = "ERR on means a serious fault on the built-in channel [1]. ERR flashing means a configuration fault [1].";
    expect(citationSupportGaps(answer, chunks, question)).toEqual([]);
    // Control: one lamp state still binds to its own row.
    expect(diagnosticEvidence(chunks, scyQuestion).map((c) => c.content).join("\n")).not.toMatch(/Serious fault/);
  });

  it("accepts supported F004 claims that use ordinary drive and input terminology", () => {
    const answer = "F004 is an UnderVoltage fault on the drive [1]. Monitor incoming AC input voltage [1].";
    expect(citationSupportGaps(answer, cite(PF525_FAULT_TABLE), f004Question)).toEqual([]);
  });

  it("matches the flashing state in the ERR column, not the RUN or CH0 state", () => {
    const quote = relevantQuoteWindow(SCY_LED_TABLE, scyQuestion);
    expect(quote).toContain("Configuration fault");
    expect(quote).not.toMatch(/Serious fault|Line activity/);
    expect(relevantQuoteWindow(SCY_LED_TABLE, "SCY ERR solid")).toContain("Serious fault");
    expect(relevantQuoteWindow(SCY_LED_TABLE, "SCY ERR solid")).not.toContain("Configuration fault");
  });

  it("requires both named lamp states on the same row", () => {
    const question = "SCY RUN on and ERR blinking: what does it mean?";
    const chunks = cite(SCY_LED_TABLE);
    const [chunk] = diagnosticEvidence(chunks, question);
    expect(relevantQuoteWindow(SCY_LED_TABLE, question)).toBe(chunk.content);
    expect(chunk.content).toContain("Configuration fault");
    expect(chunk.content).not.toMatch(/Serious fault|Line activity/);
    expect(citationSupportGaps("This indicates a configuration fault [1].", chunks, question)).toEqual([]);
    expect(citationSupportGaps("This indicates a serious fault [1].", chunks, question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
  });

  it("keeps ordinary evidence selection for alternative lamp states", () => {
    const chunks = cite(SCY_LED_TABLE);
    expect(diagnosticEvidence(chunks, "SCY RUN on versus ERR blinking: what is the difference?")).toEqual(chunks);
    expect(diagnosticEvidence(chunks, "SCY ERR on or ERR blinking: what does each mean?")).toEqual(chunks);
  });

  it("holds explicitly negated evidence about the required lamp state", () => {
    const question = "SCY RUN on and ERR blinking: what does it mean?";
    const chunks = cite(SCY_LED_TABLE);
    expect(citationSupportGaps("RUN is on and ERR is not blinking, indicating a configuration fault [1].", chunks, question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
    expect(citationSupportGaps("RUN is on and ERR isn't blinking, indicating a configuration fault [1].", chunks, question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
    expect(diagnosticEvidence(chunks, "SCY RUN on and ERR not blinking: what does it mean?")).toEqual(chunks);
  });

  it("treats the letter-suffixed fault code as a neighboring row with its own action", () => {
    const text = [
      "F003 Power Loss Inspect the supply.",
      "F004 UnderVoltage Monitor incoming AC line voltage.",
      "F004A Network fault. Inspect fieldbus wiring.",
      "F005 OverVoltage Extend deceleration time.",
    ].join("\n");
    const chunks = cite(text);
    const question = "What does F004 mean on the drive?";
    expect(relevantQuoteWindow(text, question)).not.toContain("fieldbus wiring");
    expect(citationSupportGaps("F004 means undervoltage and inspect fieldbus wiring [1].", chunks, question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
    expect(relevantQuoteWindow(text, "What does F004A mean on the drive?")).toBe("F004A Network fault. Inspect fieldbus wiring.");
  });

  it("ends a hex fault row at a neighboring code with a different shape", () => {
    const content = [
      "0x1300 Converter alarm. Inspect converter.",
      "0x1400 Motor timeout. Inspect motor temperature.",
      "0x14A0 Network fault. Check fieldbus wiring.",
      "0x1500 Sensor fault. Inspect encoder.",
    ].join("\n");
    const question = "What does fault 0x1400 mean?";
    const chunks = cite(content);
    const [chunk] = diagnosticEvidence(chunks, question);
    expect(chunk.content).toBe("0x1400 Motor timeout. Inspect motor temperature.");
    expect(relevantQuoteWindow(content, question)).toBe(chunk.content);
    expect(citationSupportGaps("0x1400 means motor timeout [1].", chunks, question)).toEqual([]);
    expect(citationSupportGaps("0x1400 is a motor timeout. Check fieldbus wiring [1].", chunks, question)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
  });

  it("binds no row of another lamp's table or of a split dash-row table to the asked lamp (#6430 R9 F1)", () => {
    const at = (content: string, order: number) => ({ content, sourceUrl: "manual.pdf", sourcePage: 2, pageChunkOrder: order });
    const cases: [string, ReturnType<typeof at>[], string, RegExp][] = [
      ["CH0-only table", [at("RUN | CH0 | Description\nOn | Flashing | Network traffic.\nOn | Off | Idle.", 0)], "This indicates network traffic [1].", /Network traffic/],
      ["CH0-only table, flat", [at("RUN CH0 Description\nOn Flashing Network traffic.\nOn Off Idle.", 0)], "This indicates network traffic [1].", /Network traffic/],
      ["split dash rows", [at("RUN ERR Description", 0), at("- Flashing Configuration fault.", 1), at("- On Serious fault.", 2)], "This indicates a serious fault [1].", /Serious fault/],
      ["split dash rows, one chunk", [at("RUN ERR Description", 0), at("- Flashing Configuration fault.\n- On Serious fault.", 1)], "This indicates a serious fault [1].", /Serious fault/],
    ];
    for (const [name, chunks, answer, wrong] of cases) {
      for (const order of [chunks, [...chunks].reverse()]) {
        expect(diagnosticEvidence(order, scyQuestion).map((c) => c.content).join("\n"), name).not.toMatch(wrong);
        expect(citationSupportGaps(answer, order, scyQuestion), name).toContainEqual({ citationId: "1", reason: "row" });
      }
    }
    // Controls: the dash-row table whole, in one chunk, binds its flashing row and not its steady one;
    // bullet prose on an ordinary question is left as retrieved.
    const intact = [at("RUN ERR Description\n- Flashing Configuration fault.\n- On Serious fault.", 0)];
    expect(diagnosticEvidence(intact, scyQuestion)[0].content).toBe("RUN ERR Description\n- Flashing Configuration fault.");
    expect(citationSupportGaps("This indicates a configuration fault [1].", intact, scyQuestion)).toEqual([]);
    expect(citationSupportGaps("This indicates a serious fault [1].", intact, scyQuestion)).toContainEqual({ citationId: "1", reason: "row" });
    const prose = [at("On power-up the module runs a self-test.\n- On startup the fan runs briefly.", 0)];
    expect(diagnosticEvidence(prose, "what does the module do on startup")).toBe(prose);
  });

  it("applies a same-page warning to a step made of generic words, however the step is reworded (#6430 R9 F2)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check output voltage.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const drafts = ["Check output voltage [1].", "Measure the output voltage [1].", "The output voltage should be checked [1].", "Verify the output voltage [1].", "Take a reading at the drive terminals [1].",
      // no word of the warning at all: the step in other words still brings the warning into play
      "Take a reading at the terminals [1]."];
    // Precondition: with no warning on the page, the row's own step stands.
    expect(citationSupportGaps("Check output voltage [1].", [table], f004Question)).toEqual([]);
    for (const warning of ["WARNING: Do not check output voltage while the drive is energized.", "Never measure the output voltage with the drive energized.",
      "Do not check the output voltage unless the drive is isolated."]) {
      for (const chunks of [[table, { ...table, content: warning }], [{ ...table, content: warning }, table]]) {
        for (const draft of drafts) {
          expect(citationSupportGaps(draft, chunks, f004Question), `${warning} / ${draft}`).toContainEqual(expect.objectContaining({ reason: "row" }));
        }
        // Controls: the warning quoted stands, and so does an answer that cannot be giving the step.
        expect(citationSupportGaps(`${warning.replace(/^WARNING: /, "").replace(/\.$/, "")} [1].`, chunks, f004Question), warning).toEqual([]);
        expect(citationSupportGaps("F004 is an undervoltage fault [1].", chunks, f004Question), warning).toEqual([]);
      }
    }
    // Control: a warning about something else on the page restricts nothing here.
    const unrelated = [table, { ...table, content: "WARNING: Do not touch the heatsink while the drive is energized." }];
    expect(citationSupportGaps("Check output voltage [1].", unrelated, f004Question)).toEqual([]);
    // A step and a warning that share only words common to every drive page are still about each other.
    const current = { ...table, content: table.content.replace("Check output voltage.", "Read drive output current.") };
    const generic = [current, { ...table, content: "Never measure output current with the supply connected." }];
    expect(citationSupportGaps("Read drive output current [1].", [current], f004Question)).toEqual([]);
    for (const draft of ["Read drive output current [1].", "Measure the output current [1]."]) {
      expect(citationSupportGaps(draft, generic, f004Question), draft).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    expect(citationSupportGaps("Never measure output current with the supply connected [1].", generic, f004Question)).toEqual([]);
    // Or only short words.
    const short: [string, string, string[], string][] = [
      ["Check the DC bus.", "Never touch the DC bus until it has discharged.", ["Check the DC bus [1].", "Measure the DC bus [1].", "Probe the bus [1]."], "Do not touch the heatsink while hot."],
      ["Check the fan.", "Do not run the fan with the guard off.", ["Check the fan [1].", "Inspect the fan [1]."], "Do not touch the heatsink while hot."],
    ];
    for (const [step, warning, held, other] of short) {
      const row = { ...table, content: table.content.replace("Check output voltage.", step) };
      expect(citationSupportGaps(held[0], [row], f004Question), step).toEqual([]);
      expect(citationSupportGaps(held[0], [row, { ...row, content: other }], f004Question), step).toEqual([]);
      for (const draft of held) {
        expect(citationSupportGaps(draft, [row, { ...row, content: warning }], f004Question), draft).toContainEqual(expect.objectContaining({ reason: "row" }));
      }
      expect(citationSupportGaps(`${warning.replace(/\.$/, "")} [1].`, [row, { ...row, content: warning }], f004Question), warning).toEqual([]);
    }
    // A row that prints its own prohibition restricts its own step, however the step is worded.
    const selfRestricted = [{ ...table, content: table.content.replace("Check output voltage.", "Check the input fuses. Do not check them with power applied.") }];
    for (const draft of ["Check the input fuses [1].", "Inspect the input fuses [1].", "Verify each fuse on the input [1]."]) {
      expect(citationSupportGaps(draft, selfRestricted, f004Question), draft).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    expect(citationSupportGaps("Do not check them with power applied [1].", selfRestricted, f004Question)).toEqual([]);
    // What the rule costs, pinned: beside a warning about the row's step, an explanation that
    // brings a word the row does not print is withheld unless the warning is stated with it.
    const fuses = { ...table, content: table.content.replace("Check output voltage.", "Check the input fuses.") };
    const warned = [fuses, { ...fuses, content: "WARNING: Do not check the input fuses while the drive is powered." }];
    const explanation = "F004 UnderVoltage: the incoming line voltage is too low [1].";
    expect(citationSupportGaps(explanation, [fuses], f004Question)).toEqual([]);
    expect(citationSupportGaps(explanation, warned, f004Question)).toContainEqual(expect.objectContaining({ reason: "row" }));
    for (const served of ["F004 is an undervoltage fault [1].", "F004 is an undervoltage fault [1]. Do not check the input fuses while the drive is powered [1].",
      "F004 is an undervoltage fault. The manual warns: do not check the input fuses while the drive is powered [1]."]) {
      expect(citationSupportGaps(served, warned, f004Question), served).toEqual([]);
    }
  });

  it("holds an exception extended with another restriction's words (#6430 R9 F3)", () => {
    const table = { content: "F003 Power Loss Replace the line reactor.\nF004 UnderVoltage Check the input fuses.\nF005 OverVoltage Extend deceleration time.", sourcePage: 2, sourceUrl: "manual.pdf" };
    const first = "Do not check the input fuses unless the drive is isolated or locked out";
    const second = "Never check the input fuses while powered";
    const chunks = [table, { ...table, content: `${first}.\n${second}.` }];
    expect(citationSupportGaps(`${first} [1]. ${second} [1].`, chunks, f004Question)).toEqual([]);
    expect(citationSupportGaps(`The manual warns: ${first} [1]. ${second} [1].`, chunks, f004Question)).toEqual([]);
    for (const answer of [`${first} or powered [1]. ${second} [1].`, `${first.replace(" or locked out", ", locked out or powered")} [1]. ${second} [1].`,
      `${first} [1]. ${second} or isolated [1].`, `If powered, ${first.toLowerCase()} [1]. ${second} [1].`]) {
      expect(citationSupportGaps(answer, chunks, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
    // Nor do the question's words vouch for a word added to a quoted prohibition.
    const asked = "PowerFlex 525 F004, what should I check while powered?";
    expect(citationSupportGaps(`${first} [1]. ${second} [1].`, chunks, asked)).toEqual([]);
    expect(citationSupportGaps(`${first} or powered [1]. ${second} [1].`, chunks, asked)).toContainEqual(expect.objectContaining({ reason: "row" }));
    // Nor for a condition slipped into a reworded precondition: the question vouches for its subject only.
    const precondition = [table, { ...table, content: "Check the input fuses only after isolating power." }];
    expect(citationSupportGaps("Check the input fuses only after isolating power [1].", precondition, asked)).toEqual([]);
    expect(citationSupportGaps("Check the input fuses while powered only after isolating power [1].", precondition, asked))
      .toContainEqual(expect.objectContaining({ reason: "row" }));
    // A condition reworded, as a positive precondition may be, takes no word from the other restriction either.
    const condition = "Check the input fuses only after isolating power";
    const prohibition = "Do not check the input fuses while the drive is energized";
    const mixed = [table, { ...table, content: `${condition}.\n${prohibition}.` }];
    expect(citationSupportGaps(`${condition} [1]. ${prohibition} [1].`, mixed, f004Question)).toEqual([]);
    for (const answer of [`${condition} or while energized [1]. ${prohibition} [1].`, `Check the energized input fuses only after isolating power [1]. ${prohibition} [1].`]) {
      expect(citationSupportGaps(answer, mixed, f004Question), answer).toContainEqual(expect.objectContaining({ reason: "row" }));
    }
  });

  it("gives generation nothing from a page whose PDF extraction leaves no usable ERR rows (#6430 R8 F1)", () => {
    const text = "TSX SCY 21601\nRUN ERR CH0 Comments\n(1) Serious fault on built-in channel.\nConfiguration fault.\nKey:\nOff Flashing\nOn";
    expect(relevantQuoteWindow(text, scyQuestion)).toBe(text);
    // Until round 8 this page was passed through whole, with no row to check an answer against.
    expect(diagnosticEvidence(cite(text), scyQuestion)).toEqual([]);
    expect(citationSupportGaps("This indicates a configuration fault [1].", cite(text), scyQuestion)).toContainEqual({ citationId: "1", reason: "row" });
  });

  it.each([" | ", " "])("isolates colored and rate-qualified LED rows with %j separators", (separator) => {
    const header = ["RUN", "ERR", "CH0", "Comments", "Action"].join(separator);
    const flashing = ["Green On", "Red Fast flashing", "-", "Configuration fault.", "Check the channel configuration."].join(separator);
    const text = [
      header,
      ["Green On", "Red On", "*", "Serious fault.", "Replace the module."].join(separator),
      flashing,
      ["Green On", "Off", "Red Flashing", "Line activity.", "Observe the channel."].join(separator),
      ["Green On", "*", "Red Flashing", "Unspecified ERR state.", "Read the status register."].join(separator),
    ].join("\n");
    const selected = `${header}\n${flashing}`;
    expect(relevantQuoteWindow(text, scyQuestion)).toBe(selected);
    expect(diagnosticEvidence(cite(text), scyQuestion)).toEqual(cite(selected));
  });

  it("does not retain the page for an ERR state absent from a readable table", () => {
    const text = "RUN | ERR | CH0 | Comments | Action\nGreen On | Red On | - | Serious fault. | Replace the module.";
    expect(relevantQuoteWindow(text, scyQuestion)).toBe("");
    expect(diagnosticEvidence(cite(text), scyQuestion)).toEqual([]);
  });

  it("scopes line-preserving PDF text with no table pipes and keeps the column headings", () => {
    const [chunk] = diagnosticEvidence(cite(SCY_LED_TABLE.replaceAll(" | ", " ")), scyQuestion);
    expect(chunk).toMatchObject({ sourcePage: 2, sourceUrl: "manual.pdf" });
    expect(chunk.content).toContain("RUN ERR CH0 Comments");
    expect(chunk.content).toContain("On Flashing Off Configuration fault");
    expect(chunk.content).not.toMatch(/Serious fault|Line activity/);
  });

  it("rejects the solid ERR interpretation on the same page as the flashing interpretation", () => {
    const chunks = cite(SCY_LED_TABLE);
    expect(citationSupportGaps("ERR blinking indicates a configuration fault [1].", chunks, scyQuestion)).toEqual([]);
    expect(citationSupportGaps("ERR blinking indicates a serious fault on the built-in channel [1].", chunks, scyQuestion)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
    expect(citationSupportGaps("The ERR LED is solid [1].", chunks, scyQuestion)).toEqual([
      { citationId: "1", reason: "row" },
    ]);
  });
});

describe("citation quote window — the named identifier wins", () => {
  it("the quote contains the fault code the question names, not the row with the most common words", () => {
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "What does fault F004 mean on this drive");
    expect(q).toContain("F004(1) UnderVoltage");
  });

  it("an identifier in the question outweighs any number of plain words", () => {
    // The F006 row also matches "drive", "does" and "current".
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "Why does the drive current trip with F005");
    expect(q).toContain("F005(1) OverVoltage");
  });

  it("control: plain-word questions still pick the best plain-word segment", () => {
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "heatsink fins ambient temperature");
    expect(q).toContain("Heatsink OvrTmp");
  });

  it("a fault code still wins when the question also names the model", () => {
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "What does fault F004 mean on PowerFlex 525");
    expect(q).toContain("F004(1) UnderVoltage");
  });

  it("a code the question asks the meaning of is the claim, with no 'fault' in the question", () => {
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "What does F004 mean on this drive");
    expect(q).toContain("F004(1) UnderVoltage");
  });

  it("control: an unmarked code keeps the weighting it had before ('the F004 fault')", () => {
    const q = relevantQuoteWindow(PF525_FAULT_TABLE, "What does the F004 fault mean on this drive");
    expect(q).toContain("F004(1) UnderVoltage");
  });
});

// The model a question is asked ABOUT names the machine, not the claim (Codex review of #4307).
// A chunk's heading or page header often carries the model, so a model number given claim
// priority drags the quote onto the heading. Every claim below sits more than 240 characters
// past the heading, so a head-of-chunk window cannot pass these by accident.
const MINI_REFERENCE = [
  "PowerFlex 525 Mini Reference.",
  "Fault F004 (UnderVoltage) indicates the DC bus voltage fell below the minimum threshold.",
  "Check incoming line power, verify input fuses, and confirm supply voltage is within tolerance before resetting.",
  "Terminal torque: control I/O terminal block screw torque specification is 0.71 N-m (6.2 lb-in).",
  "Fault F005 (OverVoltage) indicates the DC bus exceeded the maximum.",
  "Check for high line voltage or a deceleration time that is too short.",
].join(" ");

// The same text with a letter-bearing model in the heading (the GS10 is the bench drive).
const GS10_REFERENCE = MINI_REFERENCE.replace("PowerFlex 525", "GS10");
const PF525_REFERENCE = MINI_REFERENCE.replace("PowerFlex 525", "PF525");

// Numbered (not letter-prefixed) fault codes, where every row shares "fault" and "drive".
const NUMBERED_FAULTS = [
  "Drive fault list.",
  "Fault 12: drive output current exceeded the limit. Check the drive load and the motor cable.",
  "Fault 13: the drive detected a ground current. Check the motor cable insulation and the drive output wiring.",
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time.",
  "Fault 15: the drive heatsink is too hot. Check the drive fan and the ambient temperature.",
].join(" ");

// Codes that contain the asked-for code as a prefix, listed before it.
const OVERLAPPING_CODES = [
  "Drive fault list.",
  "Fault 150: the drive output phase is open. Check the drive output wiring and the motor leads.",
  "Fault 151: the drive lost its encoder signal. Check the drive feedback cable and its shield.",
  "Fault 152: the drive bus capacitor is worn. Replace the drive power board before restarting.",
  "Fault 15: the drive heatsink is too hot. Check the drive fan and the ambient temperature.",
].join(" ");

// Dotted codes (Codex round 2 on #4307). The segmenter splits "15.1" at its dot, so a
// per-segment test read the "Fault 15." fragment as Fault 15 and could never see "1.07".
const DOTTED_CODES =
  "Drive fault list. Fault 15.1: the drive output current exceeded the limit. Check the drive load and the motor cable. " +
  "Fault 13: the drive detected a ground current. Check the motor cable insulation and the drive output wiring. " +
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time. " +
  "Fault 15: heatsink ambient temperature exceeds the rating. Check fan ventilation.";
const LEFT_DOTTED_CODES = [
  "Drive fault list.",
  "Fault 1.15 (drive overcurrent): output current exceeded the limit. Check the load and the motor cable.",
  "Fault 13: the drive detected a ground current. Check the motor cable insulation and the drive output wiring.",
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time.",
  "Fault 15: heatsink ambient temperature exceeds the rating. Check fan ventilation.",
].join(" ");
// PDF text often drops the space after a sentence-ending dot ("Fault 15.Check").
const NO_SPACE_SENTENCE_END = [
  "Fault 15 history: see the event log for this unit.",
  "Fault 12: output current exceeded the limit. Check the load and the motor cable.",
  "Fault 13: a ground current was detected. Check the motor cable insulation and the output wiring.",
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time.",
  "Heatsink overtemperature is Fault 15.Check the fan and the ambient temperature.",
].join(" ");
// A marked code that never occurs whole (only "F004A") keeps the substring match it had before.
const NO_WHOLE_CODE = [
  "Heatsink fan wiring diagram.",
  "Fault 12: output current exceeded the limit. Check the load and the motor cable.",
  "Fault 13: a ground current was detected. Check the motor cable insulation and the output wiring.",
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time.",
  "F004A Heatsink fan stalled. Replace the fan.",
].join(" ");
const DOTTED_PARAMETERS = [
  "Drive parameter list.",
  "Parameter 1.01: the drive accel time in seconds. Set the drive accel time to suit the load.",
  "Parameter 1.02: the drive decel time in seconds. Set the drive decel time to suit the load.",
  "Parameter 1.03: the drive base speed in rpm. Match the drive base speed to the motor nameplate.",
  "Parameter 1.07: motor overload current in amps. Set it to the motor full-load current.",
].join(" ");
const SENTENCE_END_CODE = [
  "Drive fault list.",
  "Fault 12: drive output current exceeded the limit. Check the drive load and the motor cable.",
  "Fault 13: the drive detected a ground current. Check the motor cable insulation and the drive output wiring.",
  "Fault 14: the DC bus voltage rose above the trip level. Extend the decel time.",
  "An overheated heatsink is reported as Fault 15. Check the drive fan.",
].join(" ");

describe("citation quote window — an equipment number does not outrank the claim", () => {
  it("a model-qualified torque question keeps the torque value, not the model heading", () => {
    const q = relevantQuoteWindow(MINI_REFERENCE, "What is the terminal block screw torque on PowerFlex 525?");
    expect(q).toContain("0.71");
  });

  it("a letter-bearing model is the machine, not the claim", () => {
    for (const [chunk, question] of [
      [GS10_REFERENCE, "What is the terminal block screw torque on the GS10?"],
      [GS10_REFERENCE, "What is the terminal block screw torque on GS10?"],
      [PF525_REFERENCE, "What is the terminal block screw torque on PF525?"],
      [GS10_REFERENCE, "GS10 terminal block screw torque"],
    ]) expect(relevantQuoteWindow(chunk, question), question).toContain("0.71");
  });

  it("a model-qualified fault question keeps the fault row, not the model heading", () => {
    const q = relevantQuoteWindow(MINI_REFERENCE, "What does fault F005 mean on PowerFlex 525?");
    expect(q).toContain("F005 (OverVoltage)");
  });

  it("a claim noun alone marks the code: 'PowerFlex 525 fault F005'", () => {
    const q = relevantQuoteWindow(MINI_REFERENCE, "PowerFlex 525 fault F005");
    expect(q).toContain("F005 (OverVoltage)");
  });

  it("a bare number the question labels as a fault is the claim", () => {
    const q = relevantQuoteWindow(NUMBERED_FAULTS, "What does fault 15 mean on this drive");
    expect(q).toContain("Fault 15: the drive heatsink");
  });

  it("a claim code is not the prefix of a dotted code: fault 15 is not fault 15.1", () => {
    const q = relevantQuoteWindow(DOTTED_CODES, "What does fault 15 mean, heatsink ambient temperature?");
    expect(q).toContain("Fault 15: heatsink ambient temperature");
  });

  it("a claim code is not the tail of a dotted code: fault 15 is not fault 1.15", () => {
    const q = relevantQuoteWindow(LEFT_DOTTED_CODES, "What does fault 15 mean on this drive");
    expect(q).toContain("Fault 15: heatsink ambient temperature");
  });

  it("a dotted claim code matches whole: parameter 1.07", () => {
    const q = relevantQuoteWindow(DOTTED_PARAMETERS, "What does parameter 1.07 mean on this drive");
    expect(q).toContain("Parameter 1.07: motor overload current");
  });

  it("a code before a sentence dot with no space still matches ('Fault 15.Check')", () => {
    const q = relevantQuoteWindow(NO_SPACE_SENTENCE_END, "What does fault 15 mean, heatsink fan?");
    expect(q).toContain("Heatsink overtemperature is Fault 15.");
  });

  it("a marked code that never occurs whole scores as a plain word, as before", () => {
    const q = relevantQuoteWindow(NO_WHOLE_CODE, "What does F004 mean, heatsink fan?");
    expect(q).toContain("F004A Heatsink fan stalled");
  });

  it("a code that ends a sentence still matches ('reported as Fault 15.')", () => {
    const q = relevantQuoteWindow(SENTENCE_END_CODE, "What does fault 15 mean on this drive");
    expect(q).toContain("reported as Fault 15.");
  });

  it("a claim code matches whole codes only: fault 15 is not fault 150", () => {
    const q = relevantQuoteWindow(OVERLAPPING_CODES, "What does fault 15 mean on this drive");
    expect(q).toContain("Fault 15: the drive heatsink");
  });
});


describe("claimIdentifiers — only a code the question marks is the claim", () => {
  const ids = (q: string) => [...claimIdentifiers(q)].sort();
  it("a claim noun, a following 'mean' or a trip marks the code", () => {
    expect(ids("What does fault F004 mean")).toEqual(["f004"]);
    expect(ids("What does fault 2310 mean")).toEqual(["2310"]);
    expect(ids("What is parameter 41")).toEqual(["41"]);
    expect(ids("What does F004 mean")).toEqual(["f004"]);
    expect(ids("Why does the drive current trip with F005")).toEqual(["f005"]);
  });
  it("a model the question does not mark stays an ordinary term", () => {
    expect(ids("torque on PowerFlex 525")).toEqual([]);
    expect(ids("torque on the GS10")).toEqual([]);
    expect(ids("torque on GS10")).toEqual([]);
    expect(ids("torque on PF525")).toEqual([]);
    expect(ids("What does CE10 mean on my GS10")).toEqual(["ce10"]);
  });
  it("an unmarked code also stays ordinary: the wording cannot tell it from a model", () => {
    expect(ids("My drive tripped on F004")).toEqual([]);
    expect(ids("What does the F004 fault mean")).toEqual([]);
    expect(ids("How do I set P041 on PowerFlex 525")).toEqual([]);
  });
});

describe("proseLampStatements (#6430 R10 F4)", () => {
  it("binds a sentence naming the asked lamp, its state and a meaning, and nothing negated, plural or tabular", async () => {
    const { proseLampStatements } = await import("./table-rows");
    const asked = { lamp: "ERR", state: "flashing", negated: false };
    expect(proseLampStatements("The ERR lamp flashes when the bus is down.", asked)).toEqual(["The ERR lamp flashes when the bus is down."]);
    expect(proseLampStatements("ERR LED is blinking: the module has lost its configuration.", asked)).toHaveLength(1);
    for (const text of [
      "The ERR lamp flashing does not mean the bus is down.",
      "The ERR lamp never flashes when the bus is down.",
      "The ERR and RUN lamps flash when the bus is down.",
      "The COM lamp flashes when the bus is down.",
      "The ERR lamp is on when the bus is down.",
      "State | ERR flashing | Network traffic.",
      "The ERR lamp flashes.",
    ]) expect(proseLampStatements(text, asked), text).toEqual([]);
  });
});

