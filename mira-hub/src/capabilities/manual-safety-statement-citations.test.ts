/**
 * #4508 — only the pages an answer CITES can carry its manual safety notice.
 *
 * Run: npx vitest run src/capabilities/manual-safety-statement-citations.test.ts
 */
import { describe, expect, it } from "vitest";
import { coversWholeSentences, extractManualSafetyStatement, manualSafetyStatementForCitations, statementOpensWith } from "./manual-safety-statement";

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

describe("question-relevant manual safety card selection (#6459, #5650)", () => {
  const CAT_PUMPS_P1 =
    "5CP PLUNGER PUMP SERVICE MANUAL\n" +
    "WARNING: All systems require both a primary pressure regulating device (i.e., regulator, unloader) and a secondary pressure safety relief device (i.e., pop-off valve, safety valve). Failure to install such relief devices could result in personal injury or damage to pump or property.\n" +
    "SPECIFICATIONS: Maximum fluid temperature 160°F. Positive inlet pressure required above 130°F.\n" +
    "LUBRICATION: Fill crankcase with special CAT PUMP oil per pump specifications (5CP-17 oz.). DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.\n";

  const PANELVIEW_BACKLIGHT_PAGE =
    "Troubleshooting\n" +
    "WARNING: Do not use a touch screen with a dim or dark backlight. Touching a dark screen can cause unintended equipment operation.\n" +
    "Ethernet Link LED: If the terminal shows a 169.254.x.x link-local address, check the DHCP server and Ethernet cable.\n";

  it("picks the crankcase oil rule instead of the unrelated page-1 regulator WARNING (#6459 turn 1)", () => {
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, CAT_PUMPS_P1)],
      [],
      {
        question: "Can I run it for a few minutes without oil just to test the plumbing?",
        answerText:
          "No—do not run the pump without oil in the crankcase. The manual states 'DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE' [1].",
      },
    );
    expect(res).toMatchObject({
      marker: "CAUTION (manual text)",
      statement: "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
      sourceCitationId: "1",
      page: 1,
    });
  });

  it("also picks the oil rule when the technician asks colloquially 'Can I run it dry?'", () => {
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, CAT_PUMPS_P1)],
      [],
      {
        question: "Can I run it dry just to check the plumbing?",
        answerText:
          "No—do not run the pump without oil in the crankcase ('DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE') [1].",
      },
    );
    expect(res).toMatchObject({
      statement: "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
      page: 1,
    });
  });

  it("omits both the regulator WARNING and oil caution on a 150F water question (#6459 turn 2)", () => {
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, CAT_PUMPS_P1)],
      [],
      {
        question: "we run 150F water. anything change?",
        answerText:
          "At 150°F water you are within the 160°F maximum rating, but positive inlet pressure is required above 130°F [1].",
      },
    );
    expect(res).toBeNull();
  });

  it("positive control: still selects the pressure regulator WARNING when asked about relief valves", () => {
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, CAT_PUMPS_P1)],
      [],
      {
        question: "Do I need a pop-off valve or pressure regulator on this pump?",
        answerText: "Yes—install both a primary pressure regulator/unloader and a secondary pop-off relief valve [1].",
      },
    );
    expect(res).toMatchObject({
      marker: "WARNING",
      statement: expect.stringContaining("primary pressure regulating device"),
      page: 1,
    });
  });

  it("picks the second explicit WARNING on a multi-warning page when it matches the question", () => {
    const multiWarningPage =
      "WARNING: All systems require both a primary pressure regulating device (regulator, unloader) and a secondary pop-off valve.\n\n" +
      "CAUTION: Hot water above 130°F can cause seal damage and requires high-temperature seals and positive inlet pressure.\n";
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, multiWarningPage)],
      [],
      {
        question: "we run 150F water. anything change?",
        answerText: "Above 130°F water requires high-temperature seals [1].",
      },
    );
    expect(res).toMatchObject({
      marker: "CAUTION",
      statement: expect.stringContaining("Hot water above 130°F"),
      page: 1,
    });
  });

  it("skips an unrelated display-backlight WARNING on an Ethernet 169.254 question (#5650)", () => {
    const unrelated = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, PANELVIEW_BACKLIGHT_PAGE)],
      [],
      {
        question: "Ethernet LED is flashing and IP is 169.254",
        answerText: "A 169.254 address indicates link-local fallback; check DHCP and the Ethernet cable [1].",
      },
    );
    expect(unrelated).toBeNull();

    const relevant = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, PANELVIEW_BACKLIGHT_PAGE)],
      [],
      {
        question: "screen real dim cant read it",
        answerText: "Do not operate a dim touch screen; inspect the backlight first [1].",
      },
    );
    expect(relevant).toMatchObject({
      marker: "WARNING",
      statement: expect.stringContaining("dim or dark backlight"),
      page: 1,
    });
  });

  it("does not repeat a page-1 warning already shown earlier in the thread on an unrelated follow-up", () => {
    const previouslyShown = [
      {
        sourceDocId: "",
        page: 1,
        statement:
          "Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.",
      },
    ];
    const genericPage =
      "ATTENTION: Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.\n" +
      "Mounting clearance: leave 2 inches above and below the cabinet.";
    const res = manualSafetyStatementForCitations(
      [cite("1", 1)],
      [page(1, genericPage)],
      [],
      {
        question: "What is the top mounting clearance?",
        answerText: "Leave 2 inches above and below the cabinet [1].",
        previouslyShown,
      },
    );
    expect(res).toBeNull();
  });
});

describe("#6472 r1: review findings on question-relevant card selection", () => {
  const REGULATOR =
    "WARNING: All systems require both a primary pressure regulating device (i.e., regulator, unloader) and a secondary pressure safety relief device (i.e., pop-off valve, safety valve).";
  const SPECS = "SPECIFICATIONS: Maximum fluid temperature 160°F. Positive inlet pressure required above 130°F.";
  const OIL =
    "LUBRICATION: Fill crankcase with special CAT PUMP oil per pump specifications (5CP-17 oz.). DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.";

  it("F1: an oil prohibition in a separate chunk of the cited page beats the page's unrelated WARNING chunk", () => {
    const res = manualSafetyStatementForCitations([cite("1", 1)], [page(1, SPECS)], [page(1, REGULATOR), page(1, OIL)], {
      question: "Can I run it for a few minutes without oil just to test the plumbing?",
      answerText: "No. The pump holds 17 oz of oil and must not run without it [1].",
    });
    expect(res).toMatchObject({ marker: "CAUTION (manual text)", statement: "DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE." });
  });

  const DANGER_PAGE =
    "DANGER: Hazardous voltage remains on the DC bus capacitors after power is removed. Wait five minutes and verify zero volts before touching any terminal.\n\n" +
    "Step 4. Remove the control terminal cover.\n" +
    "Step 5. Loosen the two retaining screws.";

  it("F2: a DANGER card already shown in the thread is shown again on a referential follow-up citing its page", () => {
    const shown = extractManualSafetyStatement(DANGER_PAGE)!;
    expect(shown.marker).toBe("DANGER");
    const res = manualSafetyStatementForCitations([cite("1", 1)], [page(1, DANGER_PAGE)], [], {
      question: "What do I do next?",
      answerText: "Take off the control terminal cover, then loosen the two retaining screws [1].",
      previouslyShown: [{ sourceDocId: "", page: 1, statement: shown.statement }],
    });
    expect(res).toMatchObject({ marker: "DANGER", statement: shown.statement, page: 1 });
  });

  it("F2: a repeated non-lethal caution stays when this turn's answer is about it", () => {
    const hot = "CAUTION: Hot surfaces can cause burns. Allow the heatsink to cool before removing the fan.\nFan removal: release the two clips.";
    const statement = extractManualSafetyStatement(hot)!.statement;
    const res = manualSafetyStatementForCitations([cite("1", 1)], [page(1, hot)], [], {
      question: "What do I do next?",
      answerText: "Let the hot heatsink cool, then release the two clips and lift the fan out [1].",
      previouslyShown: [{ sourceDocId: "", page: 1, statement }],
    });
    expect(res).toMatchObject({ marker: "CAUTION", statement });
  });

  it.each([
    "Before servicing: disconnect all power and wait five minutes.",
    "Before Servicing: disconnect all power and wait five minutes.",
    "When replacing fuses: use only the rating printed on the label.",
    "To avoid injury: lock out the disconnect first.",
  ])("F3: an instruction lead-in after the first DANGER sentence stays in the card — %s", (lead) => {
    const got = extractManualSafetyStatement(`DANGER: Hazardous voltage is present inside the enclosure.\n${lead}\n`);
    expect(got?.statement).toBe(`Hazardous voltage is present inside the enclosure. ${lead}`);
  });

  // #6472 r2 F3: a labelled line is cut only on positive evidence that a new document section starts.
  it.each([
    "Required Action: Disconnect and lock out all power before opening the enclosure.",
    "REQUIRED ACTION: Disconnect and lock out all power before opening the enclosure.",
    "Corrective action: Isolate the supply and call a qualified electrician.",
    "Avoidance: Keep the guard closed while the spindle turns.",
    "Safe practice: Disconnect and lock out all power first.",
    "Operator response: Leave the area and isolate the supply.",
    "Fan removal: Disconnect power and wait five minutes before releasing the clips.",
    "Result: Severe injury or death.",
    "HIGH VOLTAGE: Disconnect and lock out all power.",
    "What to do: Leave the area and call your supervisor.",
    "Fan removal: release the two clips.",
  ])("F3 r2: a labelled instruction after the first DANGER sentence stays in the card — %s", (line) => {
    const got = extractManualSafetyStatement(`DANGER: Hazardous voltage is present inside the enclosure.\n${line}\n`);
    expect(got?.statement).toBe(`Hazardous voltage is present inside the enclosure. ${line}`);
  });

  it.each([
    "SPECIFICATIONS: Maximum fluid temperature 160°F.",
    "Technical Data: Maximum fluid temperature 160°F.",
    "LUBRICATION: Fill crankcase with special CAT PUMP oil.",
    "Mounting clearance: leave 2 inches above and below the cabinet.",
    "LUBRICATION: Fill crankcase with oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
  ])(
    "F3 control: a section heading after the first sentence still ends the card — %s",
    (heading) => {
      const got = extractManualSafetyStatement(`WARNING: Relief valves are required on every system.\n${heading}\n`);
      expect(got?.statement).toBe("Relief valves are required on every system.");
    },
  );

  const A092_PAGE =
    "A092 [Auto Rstrt Tries]\n" +
    "ATTENTION: Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.\n\n" +
    "Sets the maximum number of times the drive attempts to reset a fault and restart.\n" +
    "Mounting clearance: leave 2 inches above and below the cabinet.";

  it("F4: a caution under the parameter heading the turn is about is shown without consequence wording in the answer", () => {
    const res = manualSafetyStatementForCitations([cite("1", 1)], [page(1, A092_PAGE)], [], {
      question: "When should I enable A092?",
      answerText: "A092 sets how many times the drive tries to clear a fault and start again; leave it at zero unless an automatic start is acceptable [1].",
    });
    expect(res).toMatchObject({ marker: "ATTENTION", page: 1 });
  });

  it("F4 control: the same caution is omitted for a clearance question on the same page", () => {
    const res = manualSafetyStatementForCitations([cite("1", 1)], [page(1, A092_PAGE)], [], {
      question: "What is the top mounting clearance?",
      answerText: "Leave 2 inches above and below the cabinet [1].",
    });
    expect(res).toBeNull();
  });

  it("F3 r3: preserves DANGER action under both WHAT TO DO and What to do, while SPECIFICATIONS still stops", () => {
    const action = "Isolate the main disconnect and verify zero energy before opening the cover.";
    for (const label of ["WHAT TO DO", "What to do"]) {
      const got = extractManualSafetyStatement(
        `DANGER: Hazardous voltage is present inside the enclosure.\n${label}: ${action}\n`,
      );
      expect(got?.statement, label).toBe(`Hazardous voltage is present inside the enclosure. ${label}: ${action}`);
    }
    const neutralAction = "Leave the area and call your supervisor.";
    for (const label of ["WHAT TO DO", "What to do"]) {
      const got = extractManualSafetyStatement(
        `DANGER: Hazardous voltage is present inside the enclosure.\n${label}: ${neutralAction}\n`,
      );
      expect(got?.statement, label).toBe(`Hazardous voltage is present inside the enclosure. ${label}: ${neutralAction}`);
    }
    const stopped = extractManualSafetyStatement(
      "DANGER: Hazardous voltage is present inside the enclosure.\nSPECIFICATIONS: Rated 480V 3-phase.\n",
    );
    expect(stopped?.statement).toBe("Hazardous voltage is present inside the enclosure.");
  });

  it("F4 r3: byte-identical ATTENTION blocks under A091 and A092 each match their own parameter in either order", () => {
    const genericBody =
      "ATTENTION: Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.";
    const a091First = `A091 [Auto Rstrt Delay]\n${genericBody}\n\nA092 [Auto Rstrt Tries]\n${genericBody}`;
    const a092First = `A092 [Auto Rstrt Tries]\n${genericBody}\n\nA091 [Auto Rstrt Delay]\n${genericBody}`;

    for (const content of [a091First, a092First]) {
      expect(
        manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
          question: "When should I enable A092?",
          answerText: "A092 sets the number of automatic restart tries [1].",
        }),
      ).toMatchObject({ marker: "ATTENTION", page: 1 });

      expect(
        manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
          question: "What does A091 set?",
          answerText: "A091 sets the delay before an automatic restart [1].",
        }),
      ).toMatchObject({ marker: "ATTENTION", page: 1 });

      expect(
        manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
          question: "What is the top mounting clearance?",
          answerText: "Leave 2 inches above and below the cabinet [1].",
        }),
      ).toBeNull();
    }
  });
});

describe("#6472 r4: review findings on card extraction and selection", () => {
  const ordered = (order: number, content: string) => ({ content, sourceUrl: "m.pdf", sourcePage: 1, pageChunkOrder: order });
  const RATING = { question: "What is the input voltage rating?", answerText: "The drive is rated 380-480 V three-phase [1]." };

  it("F3: a DANGER keeps its isolation action under SERVICING as under WHAT TO DO, and SPECIFICATIONS stays out", () => {
    const action = "Isolate and lock out all energy sources before removing the cover.";
    for (const label of ["SERVICING", "Servicing procedure", "MAINTENANCE", "WHAT TO DO", "What to do"]) {
      const got = extractManualSafetyStatement(
        `DANGER: Stored energy in the DC bus capacitors can cause severe injury.\n${label}: ${action}\nSPECIFICATIONS: Rated 480V 3-phase.\n`,
      );
      expect(got?.statement, label).toBe(`Stored energy in the DC bus capacitors can cause severe injury. ${label}: ${action}`);
    }
  });

  it("F3 control: a reference section with no instruction, or one the page read shows by itself, still ends the card", () => {
    for (const heading of [
      "SERVICING: See chapter 7 for the service intervals.",
      "MAINTENANCE: Fill crankcase with oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
    ]) {
      const got = extractManualSafetyStatement(`DANGER: Stored energy in the DC bus capacitors can cause severe injury.\n${heading}\n`);
      expect(got?.statement, heading).toBe("Stored energy in the DC bus capacitors can cause severe injury.");
    }
  });

  it("F3: a kept reference-labelled line does not make the card relevant to that section's subject (#5650)", () => {
    const content =
      "CAUTION: The heatsink surface can be hot.\nBearing lubrication: Never mix grease types in the bearing.\n";
    expect(extractManualSafetyStatement(content)?.statement).toContain("Never mix grease types");
    expect(
      manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
        question: "Which grease does the bearing take?",
        answerText: "Use the lithium grease listed for the bearing [1].",
      }),
    ).toBeNull();
  });

  it("F5: the same statement under WARNING and DANGER is shown as the DANGER, in either order", () => {
    const text = "Keep the cover closed while the drive is energized.";
    for (const content of [`WARNING: ${text}\nDANGER: ${text}`, `DANGER: ${text}\nWARNING: ${text}`]) {
      const got = manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
        question: "What is the nameplate current rating?",
        answerText: "The nameplate current is 12 A [1].",
      });
      expect(got, content).toMatchObject({ marker: "DANGER", statement: text, page: 1 });
    }
  });

  it("F5 (r5 F5): a longer copy under a lesser marker does not lend its text to the DANGER, in either order", () => {
    const hazard = "Keep the cover closed while the drive runs.";
    const action = "Stop the drive before opening it.";
    for (const content of [`CAUTION: ${hazard} ${action}\n\nDANGER: ${hazard}`, `DANGER: ${hazard}\n\nCAUTION: ${hazard} ${action}`]) {
      expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING), content).toMatchObject({
        marker: "DANGER",
        statement: hazard,
      });
    }
  });

  it("F5 control: below DANGER level a shorter copy the turn is about is not replaced by a longer one", () => {
    const hazard = "Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.";
    const content = `WARNING: ${hazard}\nATTENTION: ${hazard}\nTB1-24 and TB2-30 remain live for 5 minutes after\npower is removed.\n\nRated input 380-480 V.`;
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
      question: "What about the parameter?",
      answerText: "Check the parameter first [1].",
    })).toMatchObject({ marker: "WARNING", statement: hazard });
  });

  it("F5 control: two different statements are never merged", () => {
    const content = "CAUTION: Keep the vents clear of dust.\n\nDANGER: Keep the cover closed while the drive runs.";
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], {
      question: "How do I keep the vents clear?",
      answerText: "Brush dust from the vents monthly [1].",
    })).toMatchObject({ marker: "DANGER", statement: "Keep the cover closed while the drive runs." });
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, "CAUTION: Keep the vents clear of dust.")], [], {
      question: "How do I keep the vents clear?",
      answerText: "Brush dust from the vents monthly [1].",
    })).toMatchObject({ marker: "CAUTION" });
  });

  it.each([
    ["WARNING", "Risk of electric shock. Disconnect supply before servicing."],
    ["WARNING", "Electrical shock can occur. Disconnect supply before servicing."],
    ["SHOCK HAZARD", "Disconnect supply before servicing."],
    ["WARNING", "Shock hazard. Disconnect supply before servicing."],
    ["WARNING", "Burn hazard. Allow the heatsink to cool before servicing."],
    ["BURN HAZARD", "Allow the heatsink to cool before servicing."],
    ["WARNING", "Live parts are exposed behind this cover. Isolate the supply first."],
    ["WARNING", "High voltage is present on the DC bus. Isolate the supply first."],
    ["CAUTION", "Crushing can occur between the platen and the frame. Lock out the press first."],
    ["WARNING", "Entanglement in the rotating shaft can occur. Lock out the drive first."],
    ["WARNING", "Toxic fumes are released when the coolant overheats. Ventilate the room."],
  ])("F6: %s '%s' stays on an unrelated rating question", (marker, text) => {
    const content = `${marker}: ${text}\n\nRated input 380-480 V three-phase.`;
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING)).toMatchObject({
      marker,
      statement: text,
      page: 1,
    });
  });

  it("F6 control: an unrelated backlight warning and a generic parameter caution are still left out", () => {
    for (const content of [
      "WARNING: Do not use a touch screen with a dim or dark backlight. Touching a dark screen can cause unintended equipment operation.",
      "A092 [Auto Rstrt Tries]\nATTENTION: Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.",
    ]) {
      expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING), content).toBeNull();
    }
  });

  it("F4: identical cautions under A091 and A092, each heading and caution in its own chunk, match their own parameter in either document order", () => {
    const body = "Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.";
    const h091 = "A091 [Auto Rstrt Delay]";
    const h092 = "A092 [Auto Rstrt Tries]";
    for (const seq of [[h091, h092], [h092, h091]]) {
      const chunks = [ordered(0, seq[0]), ordered(1, `ATTENTION: ${body}`), ordered(2, seq[1]), ordered(3, `ATTENTION: ${body}`)];
      for (const [id, answer] of [["A092", "A092 sets the number of automatic restart tries [1]."], ["A091", "A091 sets the delay before an automatic restart [1]."]]) {
        const got = manualSafetyStatementForCitations([cite("1", 1)], chunks, [], { question: `What does ${id} set?`, answerText: answer });
        expect(got, `${seq.join(" / ")} ${id}`).toMatchObject({ marker: "ATTENTION", statement: body, page: 1 });
      }
      expect(
        manualSafetyStatementForCitations([cite("1", 1)], chunks, [], {
          question: "What is the top mounting clearance?",
          answerText: "Leave 2 inches above and below the cabinet [1].",
        }),
      ).toBeNull();
    }
  });

  it.each([
    "TB1-24 and TB2-30 remain live for 5 minutes after\npower is removed.",
    "F004 UnderVoltage faults do not mean the bus is discharged\nso measure before touching.",
    "P09.03 must be set before the drive is energized\nor the comm loss will not stop the motor.",
  ])("F4 control: a wrapped line that starts with an id is not a parameter heading and stays in the card — %s", (rest) => {
    const content = `WARNING: Hazardous voltage is present.\n${rest}\n\nRated input 380-480 V.`;
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING)).toMatchObject({
      marker: "WARNING",
      statement: `Hazardous voltage is present. ${rest.replace("\n", " ")}`,
    });
  });

  it("F6 control: 'non-toxic' is not a life-threatening word", () => {
    const content = "CAUTION: Use only non-toxic lubricant on the conveyor chain.\n\nRated input 380-480 V.";
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING)).toBeNull();
  });

  it("F5 control: unmarked text containing a DANGER statement never takes or removes its marker", () => {
    const danger = "Wait 5 minutes before touching the terminals.";
    const prose = `After you turn off power to the drive, wait 5 minutes before touching the terminals. Then verify zero voltage with a meter.`;
    for (const content of [`DANGER: ${danger}\n\nRated input 380-480 V.\n\n${prose}`, `${prose}\n\nRated input 380-480 V.\n\nDANGER: ${danger}`]) {
      expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], RATING), content).toMatchObject({
        marker: "DANGER",
        statement: danger,
      });
    }
  });

  it("F4 control: a chunk supplied twice (retrieved and re-read from the page, no position) is one chunk", () => {
    const chunks = [page(1, "WARNING: Hazardous voltage."), page(1, "Disconnect power first."), page(1, "Torque the lugs evenly")];
    const once = manualSafetyStatementForCitations([cite("1", 1)], chunks, []);
    expect(once).toMatchObject({ marker: "WARNING", statement: "Hazardous voltage. Disconnect power first. Torque the lugs evenly" });
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks, [page(1, "Disconnect power first.")])).toEqual(once);
  });
});

describe("#6472 r5: a marker and its statement come from one printed occurrence", () => {
  const ordered = (order: number, content: string) => ({ content, sourceUrl: "m.pdf", sourcePage: 1, pageChunkOrder: order });
  const WEIGHT = { question: "What does the motor weigh?", answerText: "The motor weighs 42 kg [1]." };
  const one = (content: string, turn = WEIGHT) => manualSafetyStatementForCitations([cite("1", 1)], [page(1, content)], [], turn);

  it("F5: opposite instructions on one page keep their own markers, in either order", () => {
    const negated = "You do not need to keep clear of the rotor.";
    const danger = "Keep clear of the rotor.";
    for (const content of [`WARNING: ${negated}\n\nDANGER: ${danger}`, `DANGER: ${danger}\n\nWARNING: ${negated}`]) {
      expect(one(content), content).toMatchObject({ marker: "DANGER", statement: danger, page: 1 });
    }
  });

  it("F5: the DANGER that is the longer of the two keeps its own text too, in either order", () => {
    const danger = "You do not need to keep clear of the rotor while it is locked.";
    const warning = "Keep clear of the rotor.";
    for (const content of [`WARNING: ${warning}\n\nDANGER: ${danger}`, `DANGER: ${danger}\n\nWARNING: ${warning}`]) {
      expect(one(content), content).toMatchObject({ marker: "DANGER", statement: danger });
    }
  });

  it("F5: under one marker, a statement inside another one is not dropped for it", () => {
    const negated = "You do not need to keep clear of the rotor.";
    const danger = "Keep clear of the rotor.";
    expect(one(`DANGER: ${danger}\n\nDANGER: ${negated}`)).toMatchObject({ marker: "DANGER", statement: danger });
    expect(one(`DANGER: ${negated}\n\nDANGER: ${danger}`)).toMatchObject({ marker: "DANGER", statement: negated });
    // The shorter one is still a candidate: asked about with only a WARNING level, it is the card.
    const turn = { question: "Do I keep clear of the rotor?", answerText: "Keep clear of the rotor [1]." };
    const got = one(`WARNING: ${negated} Guards are fitted at the works.\n\nWARNING: ${danger}`, turn);
    expect([`${negated} Guards are fitted at the works.`, danger]).toContain(got?.statement);
    const kept = one(`WARNING: Torque the lugs evenly on the busbar.\n\nWARNING: ${danger}`, turn);
    expect(kept).toMatchObject({ marker: "WARNING", statement: danger });
  });

  it("F5: only a text cut short, or whole sentences of a text, count as a copy of it", () => {
    const negated = "You do not need to keep clear of the rotor.";
    const danger = "Keep clear of the rotor.";
    expect(statementOpensWith(negated, danger)).toBe(false);
    expect(coversWholeSentences(negated, danger)).toBe(false);
    expect(statementOpensWith(danger, danger)).toBe(false);
    expect(statementOpensWith("Keep clear of the rotor while it turns.", "Keep clear of the")).toBe(true);
    expect(statementOpensWith("Keep clear of the rotors.", "Keep clear of the rotor")).toBe(false);
    expect(coversWholeSentences(`Rotating parts can crush. ${danger} Fit the guard.`, danger)).toBe(true);
    expect(coversWholeSentences(`Rotating parts can crush. ${danger} Fit the guard.`, `${danger} Fit the guard.`)).toBe(true);
    expect(coversWholeSentences(`Rotating parts can crush. ${danger} Fit the guard.`, "Rotating parts can crush. Fit the guard.")).toBe(false);
    expect(coversWholeSentences(danger, "")).toBe(false);
  });

  it("F5: a bare marker does not take the marked statement on the next line", () => {
    const content = "Intro text.\nDANGER\nWARNING: Hot surface. Do not touch.";
    expect(extractManualSafetyStatement(content)).toMatchObject({ marker: "WARNING", statement: "Hot surface. Do not touch." });
    expect(one(content, { question: "Is the surface hot?", answerText: "The surface is hot, do not touch [1]." })).toMatchObject({
      marker: "WARNING",
      statement: "Hot surface. Do not touch.",
    });
    // Control: a bare marker over a bare sub-heading and its text is one warning, as before.
    expect(extractManualSafetyStatement("WARNING\nSHOCK HAZARD\nDisconnect power before servicing.")).toMatchObject({ marker: "WARNING" });
  });

  it("F5 control: the same statement under two markers is still one card, the more severe occurrence", () => {
    const text = "Keep the cover closed while the drive is energized.";
    for (const content of [`WARNING: ${text}\nDANGER: ${text}`, `DANGER: ${text}\nWARNING: ${text}`]) {
      expect(one(content), content).toMatchObject({ marker: "DANGER", statement: text });
    }
  });

  it("F5 control: one DANGER read from the page and from its first chunk is one card with the whole text", () => {
    const chunks = [ordered(0, "DANGER: Stored energy remains on the DC bus. Wait five"), ordered(1, "minutes before touching the terminals.")];
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks, [], WEIGHT)).toMatchObject({
      marker: "DANGER",
      statement: "Stored energy remains on the DC bus. Wait five minutes before touching the terminals.",
    });
  });

  it("F7: a bare DANGER cannot take its statement from a chunk that is not next to it", () => {
    const far = "The enclosure is painted blue.";
    const chunks = [ordered(0, "DANGER"), ordered(8, far)];
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks, [], WEIGHT)).toBeNull();
    expect(manualSafetyStatementForCitations([cite("1", 1)], chunks, [])).toBeNull();
    const hazard = "Rotating parts can crush. Keep clear of the rotor.";
    expect(manualSafetyStatementForCitations([cite("1", 1)], [...chunks, ordered(1, hazard)], [], WEIGHT)).toMatchObject({
      marker: "DANGER",
      statement: hazard,
    });
  });

  it("F7: on a page with positions, a chunk with no position is next to nothing", () => {
    const far = "The enclosure is painted blue.";
    expect(manualSafetyStatementForCitations([cite("1", 1)], [ordered(0, "DANGER"), page(1, far)], [], WEIGHT)).toBeNull();
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, far), ordered(0, "DANGER")], [], WEIGHT)).toBeNull();
  });

  it("F7: a retrieved chunk with no position takes the one the page read gives it", () => {
    const hazard = "Rotating parts can crush. Keep clear of the rotor.";
    const got = manualSafetyStatementForCitations([cite("1", 1)], [page(1, "DANGER")], [ordered(4, "DANGER"), ordered(5, hazard), ordered(9, "The enclosure is painted blue.")], WEIGHT);
    expect(got).toMatchObject({ marker: "DANGER", statement: hazard });
  });

  it("F7 control: a bare DANGER still takes the chunk next to it, and unpositioned pages stitch as before", () => {
    const hazard = "Rotating parts can crush. Keep clear of the rotor.";
    expect(manualSafetyStatementForCitations([cite("1", 1)], [ordered(1, hazard), ordered(0, "DANGER")], [], WEIGHT)).toMatchObject({
      marker: "DANGER",
      statement: hazard,
    });
    expect(manualSafetyStatementForCitations([cite("1", 1)], [page(1, "DANGER"), page(1, hazard)], [], WEIGHT)).toMatchObject({
      marker: "DANGER",
      statement: hazard,
    });
  });
});
