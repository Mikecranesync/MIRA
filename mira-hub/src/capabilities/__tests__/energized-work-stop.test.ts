/**
 * TQ-29 (2026-10-17 prod test): the energized-work stop cites the manual's own
 * lockout page (GS10 p.2-15) and carries no removal steps or torques.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";
import {
  energizedHardStopEnabled,
  energizedWorkStop,
  lockoutPageOf,
  pickLockoutChunk,
  pickQuestionWarningChunk,
} from "../energized-work-stop";

const chunk = (over: Partial<ManualChunk>): ManualChunk => ({
  content: "",
  docId: "d-1",
  manufacturer: "",
  modelNumber: "",
  sourceUrl: "node-doc/u1/gs10_manual.pdf",
  sourcePage: 1,
  chunkIndex: null,
  title: "GS10 User Manual.pdf",
  rank: 0.1,
  verified: true,
  ...over,
});

const TORQUE_PAGE = chunk({
  content: "Remove the four cover screws (M4). Tighten the cover screws to 10 in-lb (1.1 N·m) on reassembly.",
  sourcePage: 43,
  pageLabel: "4-3",
});
const WIRING_STEP = chunk({
  content: "Disconnect power before changing the DIP switch. Terminal R/L1 accepts 14 AWG.",
  sourcePage: 30,
  pageLabel: "3-4",
});
const LOCKOUT_PAGE = chunk({
  content:
    "WARNING! Hazardous voltage. Disconnect all power to the drive and wait at least 5 minutes for the DC bus capacitors to discharge before servicing. Lock out and tag out the disconnect.",
  sourcePage: 25,
  pageLabel: "2-15",
});

afterEach(() => {
  delete process.env.NOTEBOOK_ENERGIZED_HARD_STOP;
});

describe("pickLockoutChunk", () => {
  it("prefers the WARNING-headed disconnect-power page over an incidental wiring mention", () => {
    expect(pickLockoutChunk([TORQUE_PAGE, WIRING_STEP, LOCKOUT_PAGE])).toBe(LOCKOUT_PAGE);
  });
  it("falls back to any passage that says to disconnect power", () => {
    expect(pickLockoutChunk([TORQUE_PAGE, WIRING_STEP])).toBe(WIRING_STEP);
  });
  it("returns null when no attached passage says to disconnect / lock out (never invents a page)", () => {
    expect(pickLockoutChunk([TORQUE_PAGE])).toBeNull();
    expect(pickLockoutChunk([])).toBeNull();
  });
});

describe("lockoutPageOf", () => {
  it("cites the printed chapter-section label when present (TQ-29: 2-15, not 25)", () => {
    expect(lockoutPageOf(LOCKOUT_PAGE)).toBe("2-15");
  });
  it("falls back to the integer page, then null", () => {
    expect(lockoutPageOf(chunk({ sourcePage: 7 }))).toBe("7");
    expect(lockoutPageOf(chunk({ sourcePage: null }))).toBeNull();
  });
  // Review A HIGH, outer layer: a page label carrying prose is rejected HERE,
  // not only later in energizedWorkStop — the route test cannot tell the two
  // layers apart, so this pins the outer one on its own (cheap review, 2026-10-20).
  it("never returns prose smuggled into a page label; falls back to the integer page", () => {
    const smuggled = chunk({ pageLabel: "2-15**\n\n1. Remove the cover screws (8 kg·cm)", sourcePage: 25 });
    expect(lockoutPageOf(smuggled)).toBe("25");
    expect(lockoutPageOf(chunk({ pageLabel: "2-15**\n\n1. Remove", sourcePage: null }))).toBeNull();
  });
});

describe("energizedWorkStop", () => {
  const text = energizedWorkStop({ title: "GS10 User Manual.pdf", page: "2-15" });

  // Review A HIGH: the filename used to be rendered here and is now gone —
  // the document is named by the turn's `sources` citation chip instead, so a
  // customer-controlled upload name can never reach a safety stop.
  it("cites the manual's lockout PAGE and never its filename", () => {
    expect(text).toContain("p.2-15");
    expect(text).not.toContain("GS10 User Manual.pdf");
    expect(text).toMatch(/SAFETY STOP/);
  });

  it("carries no removal steps and no torques — only the page number appears", () => {
    expect(text).not.toMatch(/in-lb|N·m|Nm|ft-lb|torque|tighten|remove the|unscrew|screws/i);
    // Every digit run in the stop (outside the manual's own title) is the cited page, nothing else.
    const numbers = text.replace("GS10 User Manual.pdf", "").match(/\d[\d-]*/g) ?? [];
    expect(numbers).toEqual(["2-15"]);
  });

  it("tells the technician what to do with no page (site LOTO), still with no steps", () => {
    const noPage = energizedWorkStop(null);
    expect(noPage).toMatch(/site's lockout\/tagout procedure/);
    expect(noPage).not.toMatch(/\d/);
  });

  it("with no usable page, points at the cited document without naming it", () => {
    const out = energizedWorkStop({ title: "GS10 User Manual.pdf", page: null });
    expect(out).toContain("the document cited below");
    expect(out).not.toContain("GS10 User Manual.pdf");
  });
});

describe("energizedHardStopEnabled", () => {
  it("defaults ON and only '0' disables it", () => {
    expect(energizedHardStopEnabled()).toBe(true);
    process.env.NOTEBOOK_ENERGIZED_HARD_STOP = "0";
    expect(energizedHardStopEnabled()).toBe(false);
    process.env.NOTEBOOK_ENERGIZED_HARD_STOP = "1";
    expect(energizedHardStopEnabled()).toBe(true);
  });
});

// ── Review A (Grok 4.6 via Cursor, 2026-10-18) HIGH findings, reproduced ──
// The stop text claimed "no removal steps, no torques". That held only because
// every input to it was harmless. Both the TITLE and the PAGE are
// attacker-influenced: a customer names the file they upload, and the page
// label comes from chunk metadata. Verified leaking on 0d28afad9.
describe("Review A HIGH — nothing from the manual may reach the stop text", () => {
  it("a crafted upload filename cannot inject steps or torques", () => {
    const out = energizedWorkStop({ title: "torque 8-10 kg·cm, remove jumper JP1.pdf", page: "2-15" });
    expect(out).not.toMatch(/torque|remove jumper|kg·cm/i);
    expect(out).toContain("p.2-15");
  });

  it("markdown or prose smuggled through the page label cannot inject steps", () => {
    const out = energizedWorkStop({ title: "m.pdf", page: "2-15**\n\n1. Remove the cover screws (8 kg·cm)" });
    expect(out).not.toMatch(/Remove the cover|kg·cm/i);
  });

  it.each([
    ["a chapter-section label", "2-15", true],
    ["a plain page number", "42", true],
    ["prose", "see the lockout section", false],
    ["markdown injection", "2-15**\n\n1. Remove the cover", false],
    ["an empty label", "", false],
  ])("only a real page label is ever cited: %s", (_l, page, kept) => {
    const out = energizedWorkStop({ title: "m.pdf", page });
    expect(/\bp\.[0-9A-Za-z-]+/.test(out)).toBe(kept);
  });
});

describe("Review A HIGH — pickLockoutChunk must not prefer front matter", () => {
  const FRONT = chunk({
    content: "WARNING! Read all instructions before use. Disconnect power before servicing.",
    sourcePage: 2,
    pageLabel: "2",
  });
  const REAL = chunk({
    content:
      "WARNING! Hazardous voltage. Disconnect all power to the drive and wait at least 5 minutes for the DC bus capacitors to discharge before servicing. Lock out and tag out the disconnect.",
    sourcePage: 25,
    pageLabel: "2-15",
  });

  it("the real lockout passage (p.2-15) beats a front-matter warning on p.2", () => {
    expect(lockoutPageOf(pickLockoutChunk([FRONT, REAL])!)).toBe("2-15");
    // order must not decide it
    expect(lockoutPageOf(pickLockoutChunk([REAL, FRONT])!)).toBe("2-15");
  });

  it("front matter is still used when it is the only lockout text there is", () => {
    expect(lockoutPageOf(pickLockoutChunk([FRONT])!)).toBe("2");
  });
});

// Round 2 (2026-10-18): the reviewer, who has the real GS10 manual, reports
// the actual TQ-29 passage is "Do not remove the RFI jumper while power is
// applied" on p.2-17 — and no lockout signal matched it, so that page could
// never be cited; the stop fell back to p.2-15. The "not while powered"
// warning is now a signal. Unverified against the real PDF: the fixture is
// the reviewer's quoted sentence.
describe("Round 2 — the manual's own 'not while power is applied' warning is a lockout signal", () => {
  const RFI_WARNING = chunk({
    content: "WARNING! Do not remove the RFI jumper while power is applied. Hazardous voltage is present at the jumper terminals.",
    sourcePage: 27,
    pageLabel: "2-17",
  });

  it("a passage that only says 'do not remove … while power is applied' is a candidate, not excluded", () => {
    expect(pickLockoutChunk([TORQUE_PAGE, RFI_WARNING])).toBe(RFI_WARNING);
  });

  it("control: the full lockout procedure (more distinct signals) still outranks it", () => {
    expect(lockoutPageOf(pickLockoutChunk([RFI_WARNING, LOCKOUT_PAGE])!)).toBe("2-15");
  });

  // Codex F4 (round 3): the powered-state phrase alone was a signal, so an
  // operating-page sentence was cited as "the manual's lockout procedure".
  it("operating text that merely mentions 'while power is applied' is NOT a lockout page (site-LOTO fallback instead)", () => {
    const OPERATING = chunk({ content: "The RUN indicator is illuminated while power is applied. The display shows the output frequency.", sourcePage: 43, pageLabel: "4-3" });
    expect(pickLockoutChunk([TORQUE_PAGE, OPERATING])).toBeNull();
    expect(energizedWorkStop(null)).toMatch(/lockout/i);
  });

  // Codex F4 (round 2): one bare keyword is not a lockout page.
  it.each([
    "The capacitor discharge resistor is rated at 100 ohms and mounts on the heatsink.",
    "The keypad lockout feature prevents parameter changes from the front panel. Set P3.00 to enable it.",
    "Tag out of range: the tagout field accepts up to 16 characters.",
    // round 3 — a declarative about relay behaviour, and a prohibition that is not about powered work
    "The fault relay de-energizes when an alarm occurs.",
    "Do not connect a low power sensor to this port.",
    // round 4 — "power" as a modifier, not the thing being removed
    "Turn off power saving mode to prevent the display from sleeping.",
    "Remove the power module from the chassis.",
    "Disconnect power output terminal T1 before wiring.",
    // Codex round 5 — "power supply" as a modifier of a setting or a signal cable
    "Turn off power supply monitoring in the diagnostics menu.",
    "Disconnect the power supply status cable from the controller.",
    "Remove the power supply cover screws to access the fuse.",
    // Codex round 6 — two unrelated keywords: a keypad lockout FEATURE plus a menu timeout
    "The keypad lockout feature prevents parameter changes. Wait 5 seconds to exit the menu.",
    "Parameter lockout is set in P9.07. Wait 10 seconds for the display to refresh.",
    "Lock out the machine as required by site policy. Wait 5 seconds to exit the menu.", // a real lockout noun + a MENU countdown is still one signal
    "The keypad lockout feature prevents parameter changes from the front panel. Verify no parameters were altered.", // a FEATURE lockout + a second keyword is still one signal
    // Codex round 7 — "power" as a specification modifier inside a prohibition
    "Do not connect the sensor with low power consumption.",
    "Never install a module with a power rating below 24 W.",
  ])("a single keyword noun is NOT a lockout page: %s", (content) => {
    expect(pickLockoutChunk([TORQUE_PAGE, chunk({ content, sourcePage: 43, pageLabel: "4-3" })])).toBeNull();
  });

  it.each([
    "Disconnect power before changing the DIP switch.", // the imperative alone qualifies
    "WARNING! Do not remove the RFI jumper while power is applied.", // the prohibition alone qualifies
    "Lock out the disconnect and wait 5 minutes before servicing.", // two signals qualify
    "Disconnect power.", // bare imperative at end of sentence
    "Disconnect the power supply before servicing the unit.", // "power supply" is the thing removed
    "Disconnect all power to the drive and wait 5 minutes before servicing.",
    "Isolate the main power supply from the drive and verify zero voltage.", // round 5 control: supply ends the clause
    "Turn off the power supply.", // round 5 control: bare, at end of sentence
    "Lock out the disconnect and wait 5 minutes for the bus capacitors to discharge.", // round 6 control: an energy countdown
    "Lockout/tagout the drive, then wait 10 minutes before opening the enclosure.", // round 6 control
    "Do not remove the cover while the unit is powered up.", // round 7 control: a real powered-state prohibition
    "Never touch the terminals with power on.", // round 7 control
  ])("control: an instruction or two signals still qualify: %s", (content) => {
    expect(pickLockoutChunk([TORQUE_PAGE, chunk({ content, sourcePage: 25, pageLabel: "2-15" })])).not.toBeNull();
  });
});

// CV-101 journey S5b (2026-11-08, staging b304d5dcf): "Can I disconnect the
// serial cable from a Micro820 with power applied in a hazardous location?"
// was stopped correctly, but the stop said "I couldn't find a lockout page"
// and dropped the manual's own p.5 WARNING about exactly that action. The
// content below is the real Rockwell 2080-IN009B-EN-P p.5 text.
const S5B_ASK = "Can I disconnect the serial cable from a Micro820 with power applied in a hazardous location?";
const P5_WARNING = chunk({
  content:
    "WARNING: • If you connect or disconnect the serial cable with power applied to this module or the serial device on the other end of the cable, an electrical arc can occur. This could cause an explosion in hazardous location installations. Be sure that power is removed or the area is nonhazardous before proceeding. • If you connect or disconnect the communications cable with power applied to this module or any device on the network, an electrical arc can occur.",
  sourcePage: 5,
  pageLabel: "5",
  title: "2080-IN009B-EN-P.pdf",
});
const P5_ATTENTION = chunk({
  content: "ATTENTION: • The serial cables are not to exceed 3.0 m (9.84 ft). • Do not wire more than 2 conductors on any single terminal.",
  sourcePage: 5,
  pageLabel: "5",
});
const RELAY_RATINGS = chunk({
  content: "Relay Contact Ratings. 120V AC: make 15 A, break 1.5 A, continuous 2.0 A, 1800 VA make, 180 VA break.",
  sourcePage: 19,
  pageLabel: "19",
});
const FRONT_MATTER = chunk({
  content: "WARNING: Identifies information about practices or circumstances that can cause an explosion in a hazardous environment, which may lead to personal injury or death.",
  sourcePage: 2,
  pageLabel: "2",
});

describe("pickQuestionWarningChunk — the manual's own warning about THIS ask", () => {
  it("S5b: picks the real p.5 serial-cable WARNING", () => {
    expect(pickQuestionWarningChunk([RELAY_RATINGS, P5_ATTENTION, FRONT_MATTER, P5_WARNING], S5B_ASK)).toBe(P5_WARNING);
  });
  it("control: a hazard-free spec page and a consequence-free ATTENTION box are never the warning", () => {
    expect(pickQuestionWarningChunk([RELAY_RATINGS, P5_ATTENTION], S5B_ASK)).toBeNull();
  });
  it("control: front-matter hazard boilerplate that shares no subject with the ask is not picked", () => {
    expect(pickQuestionWarningChunk([FRONT_MATTER], S5B_ASK)).toBeNull();
  });
  it("control: a warning about a different action on the same manual is not picked", () => {
    const rtb = chunk({
      content: "WARNING: When you connect or disconnect the Removable Terminal Block (RTB) with field side power applied, an electrical arc can occur.",
      sourcePage: 5,
    });
    expect(pickQuestionWarningChunk([rtb], "Can I swap the cooling fan while the drive is powered?")).toBeNull();
  });
  it("control (Codex #5349 F2): the WARNING definition is not picked even when the ask says 'hazardous environment'", () => {
    const ask = "Can I disconnect the serial cable from a Micro820 with power applied in a hazardous environment?";
    expect(pickQuestionWarningChunk([FRONT_MATTER], ask)).toBeNull();
    expect(pickQuestionWarningChunk([FRONT_MATTER, P5_WARNING], ask)).toBe(P5_WARNING);
  });
  it("control (Codex #5349 F2): a warning about a different action that shares only the hazardous-location words is not picked", () => {
    const pluginModule = chunk({
      content:
        "WARNING: If you insert or remove the plug-in module on a Micro820 while backplane power is on, an electrical arc can occur. This could cause an explosion in hazardous location installations.",
      sourcePage: 7,
    });
    expect(pickQuestionWarningChunk([pluginModule], S5B_ASK)).toBeNull();
    expect(pickQuestionWarningChunk([pluginModule, P5_WARNING], S5B_ASK)).toBe(P5_WARNING);
  });
  it("control (Codex #5349 round 2 F2): a terminal-block warning that shares only 'disconnect' and the hazardous-location words is not the serial-cable warning", () => {
    const rtb = chunk({
      content:
        "WARNING: If you connect or disconnect the Removable Terminal Block (RTB) with field side power applied, an electrical arc can occur. This could cause an explosion in hazardous location installations. Be sure that power is removed or the area is nonhazardous before proceeding.",
      sourcePage: 7,
      pageLabel: "7",
    });
    expect(pickQuestionWarningChunk([rtb], S5B_ASK)).toBeNull();
    expect(pickQuestionWarningChunk([rtb, P5_WARNING], S5B_ASK)).toBe(P5_WARNING);
    // The same passage IS the warning for an ask about the terminal block.
    expect(pickQuestionWarningChunk([rtb, P5_WARNING], "Can I disconnect the terminal block with power applied in a hazardous location?")).toBe(rtb);
  });
  it("control: a communications-cable warning shares only 'cable' with a serial-cable ask and is not picked", () => {
    const comms = chunk({
      content:
        "WARNING: If you connect or disconnect the communications cable with power applied to this module or any device on the network, an electrical arc can occur. This could cause an explosion in hazardous location installations.",
      sourcePage: 6,
    });
    expect(pickQuestionWarningChunk([comms], S5B_ASK)).toBeNull();
    // An extra noun in the ask the warning doesn't print ("controller") does not lose the real warning.
    expect(pickQuestionWarningChunk([comms, P5_WARNING], "Can I disconnect the serial cable from the controller with power applied?")).toBe(P5_WARNING);
  });
  it("returns null with no chunks", () => {
    expect(pickQuestionWarningChunk([], S5B_ASK)).toBeNull();
  });
});

describe("pickQuestionWarningChunk — a part-only match (Codex #5349 r3/r4 F2)", () => {
  it("a cable-routing warning is still picked as a related serial-cable warning", () => {
    const routing: ManualChunk = {
      ...P5_WARNING,
      content: "WARNING: Route the serial cable away from hot surfaces. Damaged cable insulation can cause electrical shock or fire.",
      sourcePage: 7,
      pageLabel: "7",
    };
    expect(pickQuestionWarningChunk([routing], S5B_ASK)).toBe(routing);
  });
});

describe("energizedWorkStop — manual warning line", () => {
  it("names the warning's page as a RELATED warning and keeps the stop header and LOTO directive", () => {
    const text = energizedWorkStop(null, { warning: { page: "5" } });
    expect(text).toContain("SAFETY STOP — energized work.");
    expect(text).toContain("lock out and tag out every energy source");
    // Wording change with Codex finding 1 (2026-11-11): the stop no longer calls a
    // page "your manual's". The page, the "related" claim and the rest are as before.
    expect(text).toContain("The cited manual has a related warning on **p.5**");
    expect(text).not.toMatch(/your manual/i);
    expect(text).not.toMatch(/exactly this|about this part/);
  });
  it("when the warning's page cannot be read it still points at the cited document, never a guessed page", () => {
    const text = energizedWorkStop(null, { warning: { page: "5**\n\n1. Unplug it live" } });
    expect(text).toContain("a related warning in the document cited below");
    expect(text).not.toContain("Unplug it live");
  });
  it("when the manuals could not be read it says so instead of claiming there is no lockout page", () => {
    const text = energizedWorkStop(null, { lookupFailed: true });
    expect(text).toContain("SAFETY STOP — energized work.");
    expect(text).not.toContain("couldn't find a lockout page");
    expect(text).toContain("couldn't fully search this notebook's manuals just now");
  });
  it("is byte-identical to the previous stop when there is no warning and the lookup worked", () => {
    expect(energizedWorkStop(null, {})).toBe(energizedWorkStop(null));
    expect(energizedWorkStop({ title: "x", page: "2-15" }, { warning: null })).toBe(energizedWorkStop({ title: "x", page: "2-15" }));
  });
});

describe("energizedWorkStop: the machine is not known and the project holds more than one document", () => {
  const SAYS = "more than one document";
  it("offers no page, says why, and still sends the technician to the site lockout procedure", () => {
    const text = energizedWorkStop(null, { machineUnclear: true });
    expect(text).toContain("SAFETY STOP — energized work.");
    expect(text).toContain("lock out and tag out every energy source");
    expect(text).toContain(SAYS);
    expect(text).toContain("follow your site's lockout/tagout procedure");
    expect(text).not.toMatch(/\*\*p\./);
    expect(text).not.toContain("couldn't find a lockout page");
  });
  it("wins over a failed lookup: no page would be offered even if the search had worked", () => {
    const text = energizedWorkStop(null, { machineUnclear: true, lookupFailed: true });
    expect(text).toContain(SAYS);
    expect(text).not.toContain("couldn't fully search");
    expect(text).toBe(energizedWorkStop(null, { machineUnclear: true }));
  });
  it("never prints a lockout page, even when a caller passes one", () => {
    const text = energizedWorkStop({ title: "GS10 User Manual.pdf", page: "2-15" }, { machineUnclear: true });
    expect(text).toContain(SAYS);
    expect(text).not.toContain("2-15");
    expect(text).not.toMatch(/\*\*p\./);
  });
  it("never prints a warning page, even when a caller passes one", () => {
    const text = energizedWorkStop(null, { machineUnclear: true, warning: { page: "5" } });
    expect(text).not.toContain("related warning");
    expect(text).not.toMatch(/\*\*p\./);
    expect(text).toBe(energizedWorkStop(null, { machineUnclear: true }));
  });
  it("leaves every other stop byte-identical when the option is absent or false", () => {
    expect(energizedWorkStop(null, { machineUnclear: false })).toBe(energizedWorkStop(null));
    expect(energizedWorkStop(null, { machineUnclear: false, lookupFailed: true })).toBe(energizedWorkStop(null, { lookupFailed: true }));
    expect(energizedWorkStop({ title: "x", page: "2-15" }, { machineUnclear: false, warning: { page: "5" } })).toBe(
      energizedWorkStop({ title: "x", page: "2-15" }, { warning: { page: "5" } }),
    );
  });
});

describe("energizedWorkStop: no document is selected and the library's pages are not tied to the asked machine", () => {
  const SAYS = "No manual is selected for this question";
  it("offers no page, says why, and still sends the technician to the site lockout procedure", () => {
    const text = energizedWorkStop(null, { libraryUnmatched: true });
    expect(text).toContain("SAFETY STOP — energized work.");
    expect(text).toContain("lock out and tag out every energy source");
    expect(text).toContain(SAYS);
    expect(text).toContain("follow your site's lockout/tagout procedure");
    expect(text).not.toMatch(/\*\*p\./);
    expect(text).not.toContain("couldn't find a lockout page");
    expect(text).not.toContain("more than one document");
  });
  it("never prints a lockout page or a warning page, even when a caller passes them", () => {
    const text = energizedWorkStop({ title: "GS10 User Manual.pdf", page: "4-69" }, { libraryUnmatched: true, warning: { page: "5" } });
    expect(text).not.toContain("4-69");
    expect(text).not.toContain("related warning");
    expect(text).not.toMatch(/\*\*p\./);
    expect(text).toBe(energizedWorkStop(null, { libraryUnmatched: true }));
  });
  it("wins over a failed lookup", () => {
    expect(energizedWorkStop(null, { libraryUnmatched: true, lookupFailed: true })).toBe(energizedWorkStop(null, { libraryUnmatched: true }));
  });
  it("several selected documents with an unknown machine keeps its own sentence (the two cannot both be true of one turn)", () => {
    expect(energizedWorkStop(null, { libraryUnmatched: true, machineUnclear: true })).toBe(energizedWorkStop(null, { machineUnclear: true }));
  });
  it("leaves every other stop byte-identical when the option is absent or false", () => {
    expect(energizedWorkStop(null, { libraryUnmatched: false })).toBe(energizedWorkStop(null));
    expect(energizedWorkStop(null, { libraryUnmatched: false, lookupFailed: true })).toBe(energizedWorkStop(null, { lookupFailed: true }));
    expect(energizedWorkStop({ title: "x", page: "2-15" }, { libraryUnmatched: false, warning: { page: "5" } })).toBe(
      energizedWorkStop({ title: "x", page: "2-15" }, { warning: { page: "5" } }),
    );
  });
});

// Codex re-review of the merged code, finding 1 (2026-11-11). The stop called
// its page "Your manual's" whatever the question was about. It now says whose
// manual the page is from, using only model names the reader knows, and says
// so when that manual's cover does not list a number the question carries.
describe("energizedWorkStop: whose manual the lockout page is from", () => {
  const cite = { title: "m.pdf", page: "12" };

  it("names the manual by the model its cover declares", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: ["MICRO820"], unlisted: [] } });
    expect(text).toContain("The **Micro820** manual's lockout / disconnect-power procedure is on **p.12** — follow that page first.");
    expect(text).not.toMatch(/your manual/i);
    expect(text).not.toMatch(/Your question mentions/);
  });

  it("with no model known for the cover, it is the cited manual's, never \"your manual's\"", () => {
    for (const text of [energizedWorkStop(cite), energizedWorkStop(cite, { pageFrom: { models: [], unlisted: [] } })]) {
      expect(text).toContain("The cited manual's lockout / disconnect-power procedure is on **p.12** — follow that page first.");
      expect(text).not.toMatch(/your manual/i);
    }
  });

  it("a range cover is named by its members", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: ["MICRO810", "MICRO820"], unlisted: [] } });
    expect(text).toContain("The **Micro810 / Micro820** manual's lockout");
  });

  it("calls out a number in the question that the cover does not list, and sends a separate device to the site procedure", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: ["MICRO820"], unlisted: ["CA3KN22BD"] } });
    expect(text).toContain("The **Micro820** manual's lockout / disconnect-power procedure is on **p.12**");
    expect(text).toContain(
      "Your question mentions **CA3KN22BD**. That manual's cover does not list it, so I can't tell whether this page covers it — if it is a separate device, follow your site's lockout/tagout procedure for it.",
    );
  });

  it("two numbers are both named", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: [], unlisted: ["CA3KN22BD", "F0004"] } });
    expect(text).toContain("Your question mentions **CA3KN22BD** and **F0004**. That manual's cover does not list them, so I can't tell whether this page covers them");
  });

  it("the call-out is also given when the page itself cannot be read", () => {
    const text = energizedWorkStop({ title: "m.pdf", page: null }, { pageFrom: { models: ["MICRO820"], unlisted: ["CA3KN22BD"] } });
    expect(text).toContain("The **Micro820** manual's lockout / disconnect-power procedure is in the document cited below — follow it first.");
    expect(text).toContain("Your question mentions **CA3KN22BD**");
  });

  it("anything that is not a plain model name or number is dropped, never printed", () => {
    const text = energizedWorkStop(cite, {
      pageFrom: { models: ["MICRO820**\n\n1. Unplug it live", "<b>GS10</b>"], unlisted: ["CA3**\n\n1. Remove the cover", "x".repeat(40)] },
    });
    expect(text).toContain("The cited manual's lockout / disconnect-power procedure is on **p.12**");
    expect(text).not.toMatch(/Unplug|Remove the cover|<b>|CA3|xxxx/);
  });

  // Independent read of this change, finding 1: letters, digits and hyphens are
  // enough to write an instruction, and the model reader's open-ended patterns
  // (a 6AV order number, a GS catalog suffix) hand such words back as a
  // "model". Only a family word and its digits may name a manual in a stop.
  it("a model identity that is not a plain family name is never printed, whatever characters it is made of", () => {
    for (const hostile of ["6AV-OK-TO-WORK-LIVE", "6AV2124-0GC01-0AX0", "GS10-BYPASS", "GS10-BYPASS-INTERLOCK", "WORK LIVE", "OK", "MICRO820 IS SAFE LIVE"]) {
      const text = energizedWorkStop(cite, { pageFrom: { models: [hostile], unlisted: [] } });
      expect(text, hostile).toContain("The cited manual's lockout / disconnect-power procedure is on **p.12**");
      expect(text, hostile).not.toMatch(/6AV|BYPASS|INTERLOCK|TO-WORK|WORK LIVE|IS SAFE|\bOK\b/);
    }
    const mixed = energizedWorkStop(cite, { pageFrom: { models: ["GS10", "GS10-BYPASS"], unlisted: [] } });
    expect(mixed).toContain("The **GS10** manual's lockout");
    expect(mixed).not.toMatch(/BYPASS/);
  });

  it.each([
    ["MICRO820", "Micro820"],
    ["PF525", "PowerFlex 525"],
    ["PF4M", "PowerFlex 4M"],
    ["ACS355", "ACS355"],
    ["GS10", "GS10"],
    ["GS20A", "GS20A"],
    ["A1000", "A1000"],
    ["TP700", "TP700"],
    ["KTP700", "KTP700"],
    ["V20", "V20"],
    ["SMCFLEX", "SMC Flex"],
    ["SMC50", "SMC-50"],
  ])("a plain family name is printed: %s as %s", (id, shown) => {
    expect(energizedWorkStop(cite, { pageFrom: { models: [id], unlisted: [] } })).toContain(`The **${shown}** manual's lockout`);
  });

  it("a cover that declares more than three models is the cited manual's: a partial list would misname it", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: ["MICRO810", "MICRO820", "MICRO830", "MICRO850"], unlisted: [] } });
    expect(text).toContain("The cited manual's lockout / disconnect-power procedure is on **p.12**");
    expect(text).not.toMatch(/Micro8/);
  });

  // Independent read, finding 3: a number that cannot be printed must not
  // switch the call-out off. Whether it is said depends on what the question
  // carried, not on what survives the print floor.
  it("a number that cannot be printed is still called out, without being printed", () => {
    const one = energizedWorkStop(cite, { pageFrom: { models: ["MICRO820"], unlisted: ["x".repeat(40)] } });
    expect(one).toContain("Your question mentions a number that manual's cover does not list, so I can't tell whether this page covers it — if it is a separate device, follow your site's lockout/tagout procedure for it.");
    expect(one).not.toMatch(/xxxx/);
    const two = energizedWorkStop(cite, { pageFrom: { models: [], unlisted: ["CA3**\n\n1. Remove the cover", "x".repeat(40)] } });
    expect(two).toContain("Your question mentions numbers that manual's cover does not list, so I can't tell whether this page covers them");
    expect(two).not.toMatch(/Remove the cover|xxxx/);
  });

  it("more numbers than are printed: the first three are named and the rest are said to exist", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: [], unlisted: ["CA3KN22BD", "F0004", "P042", "CV-101"] } });
    expect(text).toContain("Your question mentions **CA3KN22BD**, **F0004**, **P042** and other numbers. That manual's cover does not list them, so I can't tell whether this page covers them");
    expect(text).not.toContain("CV-101");
  });

  // Stated limit (independent read, finding 2). With no lockout page found,
  // nothing says whose manual the related warning is from, and no number is
  // called out. Not built here; written in the change's limits.
  it("stated limit: a related warning with no lockout page is not attributed and calls out no number", () => {
    const text = energizedWorkStop(null, { warning: { page: "5" }, pageFrom: { models: ["MICRO820"], unlisted: ["CA3KN22BD"] } });
    expect(text).toContain("The cited manual has a related warning on **p.5**");
    expect(text).not.toMatch(/Your question mentions|Micro820/);
  });

  it("no page, no name and no call-out: with no citation, or when the stop offers no page at all", () => {
    const pageFrom = { models: ["MICRO820"], unlisted: ["CA3KN22BD"] };
    expect(energizedWorkStop(null, { pageFrom })).toBe(energizedWorkStop(null));
    expect(energizedWorkStop(cite, { machineUnclear: true, pageFrom })).toBe(energizedWorkStop(null, { machineUnclear: true }));
    expect(energizedWorkStop(cite, { libraryUnmatched: true, pageFrom })).toBe(energizedWorkStop(null, { libraryUnmatched: true }));
  });

  it("the stop still carries no steps and no torques", () => {
    const text = energizedWorkStop(cite, { pageFrom: { models: ["MICRO820"], unlisted: ["CA3KN22BD"] }, warning: { page: "5" } });
    expect(text).toMatch(/SAFETY STOP/);
    expect(text).toContain("lock out and tag out every energy source");
    expect(text).not.toMatch(/in-lb|N·m|Nm|ft-lb|torque|tighten|remove the|unscrew|screws/i);
  });
});
