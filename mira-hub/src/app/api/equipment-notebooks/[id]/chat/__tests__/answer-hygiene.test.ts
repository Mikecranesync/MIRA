/**
 * Answer-stage hygiene: citation-marker normalization (gpt-oss 【n】 → [n]),
 * honest-refusal detection (→ no citations), citation-entailment (ship only
 * the [n] the answer used), and garbled output detection (#6004 — mixed scripts,
 * draft markers). These are the guards that turn a correct-but-unlinked answer
 * into a cited one and kill "retrieved page shown as proof".
 */
import { describe, expect, it } from "vitest";
import {
  makeCitationNormalizer,
  buildProviderMessages,
  isProviderCascadeError,
  makeGeneralBracketStripper,
} from "../route";
import {
  citationsUsedInAnswer,
  isCitedPartialAnswer,
  isRefusal,
  refusalVerdict,
  stripOrphanCitationMarkers,
} from "@/capabilities/answer-shape";
import type { EvidenceCitation } from "@/lib/notebook-chat-types";
import type { ChatHistoryTurn } from "@/lib/notebook-query";

const cite = (id: string): EvidenceCitation => ({
  citationId: id,
  docId: "d1",
  sourceTitle: "pf525-quickstart.pdf",
  page: 21,
  fileId: null,
  quote: "P042 [Decel Time 1]",
});

describe("makeCitationNormalizer", () => {
  it("converts a plain fancy-bracket citation to [n] without colliding with adjacent identifiers", () => {
    const n = makeCitationNormalizer();
    expect(n.push("P042 sets decel【3】.") + n.flush()).toBe("P042 sets decel [3].");
  });

  it("converts the gpt-oss file-citation form 【4†L1-L7】 to [4] with identifier separation", () => {
    const n = makeCitationNormalizer();
    expect(n.push("shown by b002【4†L1-L7】 only") + n.flush()).toBe("shown by b002 [4] only");
  });

  it("handles a marker split across streamed deltas", () => {
    const n = makeCitationNormalizer();
    let out = n.push("the ramp is P042 【");
    out += n.push("3");
    out += n.push("†L2-L4】 done");
    out += n.flush();
    expect(out).toBe("the ramp is P042 [3] done");
  });

  it("separates an attached provider marker split right after an identifier across deltas", () => {
    const n = makeCitationNormalizer();
    let out = n.push("reset state");
    out += n.push("【1");
    out += n.push("†L3-L4】.");
    out += n.flush();
    expect(out).toBe("reset state [1].");
  });

  it("leaves normal [n] markers untouched", () => {
    const n = makeCitationNormalizer();
    expect(n.push("answer [1] and [2]") + n.flush()).toBe("answer [1] and [2]");
  });
});

describe("isRefusal", () => {
  it("flags an honest not-found answer", () => {
    expect(isRefusal("I could not find that in the selected sources.")).toBe(true);
    expect(isRefusal("The provided excerpts do not contain information about terminal 07.")).toBe(true);
  });
  it("does not flag a grounded answer that happens to mention 'find'", () => {
    expect(isRefusal("You can find the decel ramp under P042 [Decel Time 1] [1].")).toBe(false);
  });
  it("flags 'the references do not specify/state/list …' (staging trace d324d936, 2026-09-22)", () => {
    expect(isRefusal("The supplied references do not specify the TP700 Comfort panel's required supply voltage nor its operating temperature range.")).toBe(true);
    expect(isRefusal("The provided document does not state the torque value; consult the manual.")).toBe(true);
    expect(isRefusal("These excerpts don't list the fault codes.")).toBe(true);
  });
  it("flags the live case-5 refusal shapes: can't give the rating without the data sheet / don't have the specific rating (staging 2026-09-22)", () => {
    expect(isRefusal("I can't give an exact temperature rating without the specific data sheet for this unit. Check the full user manual or the name-plate on the screen.")).toBe(true);
    expect(isRefusal("I'm sorry, but I don't have the specific rating for that unit. The exact outdoor operating temperature range is listed in the product data sheet.")).toBe(true);
    expect(isRefusal("I can't give an exact temperature rating without the machine's specific documentation.")).toBe(true);
  });
  it("flags the 2026-10-19 stranger-walk refusals persisted as `answered` (#4514): say / define / curly apostrophes", () => {
    // Verbatim from staging walk rows (eaa4de988 and a249da17b): each shipped status `answered`.
    expect(isRefusal("The loaded excerpts do not say whether the MicroLogix 1100 detects duplicate IP addresses on the network.")).toBe(true);
    expect(isRefusal("The loaded excerpts do not define fault 39 or \u201cNVS Error\u201d for the SMC Flex, so I can\u2019t confirm its meaning from this documentation.")).toBe(true);
    expect(isRefusal("I can\u2019t find fault 46 \u201cOv Pwr Reac+\u201d in the loaded SMC-50 excerpts, so I can\u2019t identify its meaning from this document alone.")).toBe(true);
    expect(isRefusal("The loaded excerpts do not define fault 46 \u201cOv Pwr Reac+\u201d; the full user manual or fault table is needed to identify that code.")).toBe(true);
  });
  it("still does not flag grounded answers that use the new verbs affirmatively or that quote the manual", () => {
    expect(isRefusal("The manual says to wait 5 minutes after removing power before touching the terminals [1].")).toBe(false);
    expect(isRefusal("Fault 46 is defined as Ov Pwr Reac+ (overpower, reactive) in the fault table [2].")).toBe(false);
    expect(isRefusal("Don\u2019t open the cover until the DC bus has discharged; the manual confirms this takes 5 minutes [1].")).toBe(false);
    // The same instruction with a straight apostrophe was ALREADY misread before #4514 ("cover").
    expect(isRefusal("Don't remove the cover while powered. The manual shows the terminal layout on page 12 [1].")).toBe(false);
    expect(isRefusal("Do not touch the terminals until the charge LED is off; the documentation gives 5 minutes [1].")).toBe(false);
  });
  it("an instruction does not hide a real refusal — in the next sentence or the same one (Codex F2 on #4532)", () => {
    expect(isRefusal("Don\u2019t guess at this one. The loaded excerpts do not say what fault 46 means.")).toBe(true);
    expect(isRefusal("Do not guess; I cannot find this code in the supplied manual.")).toBe(true);
    expect(isRefusal("Don't reset it yet, I can't find fault 46 in the provided excerpts.")).toBe(true);
    // Codex F2 r2: any connector after the instruction, not only ; and ,
    for (const answer of [
      "Do not reset the drive because I cannot find the reset procedure in the supplied manual.",
      "Do not guess: I cannot find this code in the supplied manual.",
      "Never jumper the input \u2014 the provided excerpts do not say which terminal is safe.",
    ]) {
      expect(isRefusal(answer), answer).toBe(true);
      expect(refusalVerdict(answer, { docGrounded: true, citations: [] }), answer).toBe(true);
    }
  });
  it("diagnostic language with the new verbs is not a refusal (Codex F1 on #4532)", () => {
    const cites = [{ citationId: "1", docId: "d", sourceTitle: "m.pdf", page: 7, fileId: null, quote: null }] as never[];
    for (const answer of [
      "A flashing red LED could indicate a communication fault according to the manual [1].",
      "The manual confirms that this LED does not indicate a fault [1].",
    ]) {
      expect(isRefusal(answer), answer).toBe(false);
      expect(refusalVerdict(answer, { docGrounded: true, citations: cites }), answer).toBe(false);
    }
    // Control: the walk's genuine refusals are still refusals with no shipped citation.
    expect(refusalVerdict("The loaded excerpts do not define fault 39 for the SMC Flex.", { docGrounded: true, citations: [] })).toBe(true);
  });
  it("still does not flag a grounded answer that uses those verbs affirmatively", () => {
    expect(isRefusal("The manual specifies 24 VDC on page 12 [1] and lists the fault codes in section 7 [2].")).toBe(false);
    expect(isRefusal("The data sheet rates the supply at 24 VDC and the front face at IP65 [1].")).toBe(false);
    expect(isRefusal("You can give it 24 VDC per the specification on page 3 [1].")).toBe(false);
  });
});

describe("citationsUsedInAnswer", () => {
  it("keeps only the citations the answer actually cited", () => {
    const all = [cite("1"), cite("2"), cite("3")];
    const used = citationsUsedInAnswer("P042 is the decel ramp [3].", all);
    expect(used.map((c) => c.citationId)).toEqual(["3"]);
  });
  it("returns nothing when the answer cited nothing", () => {
    expect(citationsUsedInAnswer("no markers here", [cite("1")])).toEqual([]);
  });
});

describe("buildProviderMessages — multi-turn memory", () => {
  const history: ChatHistoryTurn[] = [
    { role: "user", content: "how do I communicate with this drive?" },
    { role: "assistant", content: "It supports EtherNet/IP and Modbus RTU [1]." },
  ];

  it("places history between the system prompt and the current evidence turn", () => {
    const msgs = buildProviderMessages("SYS", history, "USER+EXCERPTS");
    expect(msgs).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "how do I communicate with this drive?" },
      { role: "assistant", content: "It supports EtherNet/IP and Modbus RTU [1]." },
      { role: "user", content: "USER+EXCERPTS" },
    ]);
  });

  it("still produces a valid single-turn shape with empty history", () => {
    const msgs = buildProviderMessages("SYS", [], "USER");
    expect(msgs).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "USER" },
    ]);
  });

  it("keeps the CURRENT (evidence-bearing) turn last so grounding wins", () => {
    const msgs = buildProviderMessages("SYS", history, "CURRENT");
    expect(msgs.at(-1)).toEqual({ role: "user", content: "CURRENT" });
  });
});

describe("isProviderCascadeError — programming errors must not masquerade as provider exhaustion", () => {
  it("classifies programming errors as bugs (fail loud, never cascade)", () => {
    // The incident: a stale variable reference threw ReferenceError inside the
    // cascade try, was swallowed by `catch { continue }`, and every question
    // answered "No answer provider available".
    expect(isProviderCascadeError(new ReferenceError("isBroad is not defined"))).toBe(false);
    expect(isProviderCascadeError(new TypeError("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isProviderCascadeError(new RangeError("Invalid array length"))).toBe(false);
    expect(isProviderCascadeError(new SyntaxError("Unexpected token"))).toBe(false);
  });

  it("classifies external provider failures as cascade-able", () => {
    // undici surfaces network failure as TypeError('fetch failed') with a cause.
    const netErr = new TypeError("fetch failed");
    (netErr as TypeError & { cause?: unknown }).cause = new Error("ECONNREFUSED");
    expect(isProviderCascadeError(netErr)).toBe(true);
    expect(isProviderCascadeError(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
    expect(isProviderCascadeError(new DOMException("Aborted", "AbortError"))).toBe(true);
    expect(isProviderCascadeError(new Error("HTTP 429 rate limited"))).toBe(true);
    expect(isProviderCascadeError("weird non-Error throw")).toBe(true);
  });
});

describe("makeGeneralBracketStripper", () => {
  it("removes a complete marker with the space before it", () => {
    const s = makeGeneralBracketStripper();
    expect(s.push("Check the DC bus [1] and the fan [2].") + s.flush()).toBe(
      "Check the DC bus and the fan.",
    );
  });

  it("removes a marker SPLIT ACROSS DELTAS — the case a per-delta regex misses", () => {
    const s = makeGeneralBracketStripper();
    let out = s.push("the ramp is set by P042 ");
    out += s.push("[");
    out += s.push("12");
    out += s.push("] on this drive");
    out += s.flush();
    expect(out).toBe("the ramp is set by P042 on this drive");
  });

  it("never leaks a held-back partial as visible text", () => {
    // A trailing "[" that never completes is not a marker, so it must survive —
    // swallowing it would silently corrupt the answer.
    const s = makeGeneralBracketStripper();
    expect(s.push("see note [") + s.flush()).toBe("see note [");
  });

  it("leaves ordinary bracketed prose alone", () => {
    const s = makeGeneralBracketStripper();
    expect(s.push("terminal [A] and [B1]") + s.flush()).toBe("terminal [A] and [B1]");
  });

  it("preserves split PLC indices and Markdown links while removing orphan citations", () => {
    const s = makeGeneralBracketStripper();
    const deltas = ["`FaultHistory", "[0", "]` and `Local:1:I.Data", "[3]`", " See [4]", "(/reference) [9]", " and the note【8", "】."];
    expect(deltas.map(s.push).join("") + s.flush()).toBe(
      "`FaultHistory[0]` and `Local:1:I.Data[3]` See [4](/reference) and the note.",
    );
  });
});

/**
 * #3953 — a document-grounded answer that ANSWERS and cites, then adds a
 * limitation sentence, was being classified as a refusal by the whole-text
 * regex. The refusal path ships zero citations and downgrades the badge to
 * general, so the technician lost a real citation for a real answer.
 *
 * Live evidence: acceptance run 35721520600 case 3, trace
 * 7b32662ba50996561b05f58a91907a5f, staging 24197da68. Same code passed the
 * prior run only because the model phrased the limitation differently, so this
 * is phrasing-dependent and recurs.
 *
 * The rule: a limitation sentence qualifies an answer; it does not erase the
 * cited assertion beside it. A refusal that cites nothing is still a refusal.
 */
describe("#3953 — a cited partial answer is not a refusal", () => {
  const cites = [cite("1"), cite("2")];
  const CASE_3 =
    "The PLC exposes three tags for the conveyor VFD system: PLC-PANEL-01, VFD-LINE1, and CONV-MAIN-01 [1].  \n\n" +
    "The reference only lists the tag names; it does not provide definitions of what each tag represents.";

  it("1. grounded answer + shipped citation + limitation language → NOT a refusal", () => {
    // The whole-text classifier still matches — that is the trap being guarded.
    expect(isRefusal(CASE_3)).toBe(true);
    expect(isCitedPartialAnswer(CASE_3, cites)).toBe(true);
    expect(refusalVerdict(CASE_3, { docGrounded: true, citations: cites })).toBe(false);
  });

  it("2. a genuine refusal is still a refusal (no citation survives the limitation clause)", () => {
    const case2 =
      "The supplied references do not specify the TP700 Comfort panel's required supply voltage nor its operating " +
      "temperature range; you'll need the panel's name-plate data or the full manual.";
    expect(refusalVerdict(case2, { docGrounded: true, citations: cites })).toBe(true);
    // A refusal that cites the document it searched is still a refusal: the
    // citation sits INSIDE the limitation clause, so nothing is asserted.
    expect(refusalVerdict("The supplied references [1] do not specify the voltage.", { docGrounded: true, citations: cites })).toBe(true);
    // Refusal first, generic advice after, no citation anywhere.
    expect(
      refusalVerdict(
        "I can't give an exact temperature rating without the data sheet. Generally, outdoor panels derate in direct sunlight.",
        { docGrounded: true, citations: cites },
      ),
    ).toBe(true);
  });

  it("3. a non-grounded answer is unchanged — the general lane cannot cite, so refusals stand", () => {
    // Same text, general lane: [n] points at nothing (the bracket stripper runs
    // anyway), so the guard must not rescue it.
    expect(refusalVerdict(CASE_3, { docGrounded: false, citations: [] })).toBe(true);
    expect(refusalVerdict(CASE_3, { docGrounded: true, citations: [] })).toBe(true);
    // A [9] the model invented resolves to no shipped citation → still a refusal.
    expect(refusalVerdict("The tags are A, B and C [9]. The reference does not provide definitions.", { docGrounded: true, citations: cites })).toBe(true);
  });

  it("recognizes explicit missing-manual wording even with a lengthy uncited follow-up", () => {
    const answer = "The requested code isn't listed in the manual [1]. " +
      "Compare the exact model and manual revision before interpreting the code. ".repeat(6);
    expect(answer.length).toBeGreaterThan(400);
    expect(refusalVerdict(answer, { docGrounded: true, citations: cites })).toBe(true);
  });

  it("a plain grounded answer with no limitation clause is untouched by the guard", () => {
    const plain = "The panel is supplied from 24 V DC [1].";
    expect(isRefusal(plain)).toBe(false);
    expect(refusalVerdict(plain, { docGrounded: true, citations: cites })).toBe(false);
  });

  it("the guard needs substantive cited content, not a bare marker", () => {
    expect(refusalVerdict("[1]. The reference does not provide definitions.", { docGrounded: true, citations: cites })).toBe(true);
  });

  it("4. semicolon-qualified cited guidance stays grounded (#6405)", () => {
    const rs485Answer = "The manual does not specify a fixed maximum RS-485 cable length; use repeaters for longer runs [1][2].";
    expect(isRefusal(rs485Answer)).toBe(true);
    expect(isCitedPartialAnswer(rs485Answer, cites)).toBe(true);
    expect(refusalVerdict(rs485Answer, { docGrounded: true, citations: cites })).toBe(false);
  });

  it("5. pronoun-led refusal across a semicolon stays a refusal even when cited (#6422 F1)", () => {
    const pronounRefusal =
      "The supplied manual is the only reference available; it does not specify the requested current draw [1].";
    expect(isRefusal(pronounRefusal)).toBe(true);
    expect(isCitedPartialAnswer(pronounRefusal, cites)).toBe(false);
    expect(refusalVerdict(pronounRefusal, { docGrounded: true, citations: cites })).toBe(true);

    const setupCitedRefusal =
      "The supplied manual [1] is the only reference available; it does not specify the requested current draw.";
    expect(isRefusal(setupCitedRefusal)).toBe(true);
    expect(isCitedPartialAnswer(setupCitedRefusal, cites)).toBe(false);
    expect(refusalVerdict(setupCitedRefusal, { docGrounded: true, citations: cites })).toBe(true);
  });

  it("6. cited source attribution or evidence-availability clauses never override a refusal across semicolons or sentences (#6422 R2 F1)", () => {
    const metaRefusals = [
      "The supplied manual [1] is the only reference available; the manual does not specify the requested current draw.",
      "The supplied manual [1] is the only reference available. The manual does not specify the requested current draw.",
      "I checked the supplied manual [1]; the manual does not specify the 5 V current draw.",
      "The selected reference [1] only lists the tag names; the reference does not provide definitions.",
      "Only the PowerFlex 4M manual [1] is loaded for this machine; the manual does not specify the ambient rating.",
      "The provided excerpts [1] are available in this notebook; the manual does not include the voltage rating.",
    ];
    for (const text of metaRefusals) {
      expect(isRefusal(text), text).toBe(true);
      expect(isCitedPartialAnswer(text, cites), text).toBe(false);
      expect(refusalVerdict(text, { docGrounded: true, citations: cites }), text).toBe(true);
    }

    // Substantive technical guidance alongside a refusal still stays grounded.
    const citedGuidanceWithRefusal =
      "The drive supports 240 V AC single-phase input [1]; the manual does not specify the 5 V control draw.";
    expect(isCitedPartialAnswer(citedGuidanceWithRefusal, cites)).toBe(true);
    expect(refusalVerdict(citedGuidanceWithRefusal, { docGrounded: true, citations: cites })).toBe(false);
  });

  it("stripOrphanCitationMarkers removes raw [1][3] in prose without touching backtick, tilde, or container-nested code (#6405, #6422 R1/R2 F3)", () => {
    expect(stripOrphanCitationMarkers("The manual does not specify a fixed length [1][3]."))
      .toBe("The manual does not specify a fixed length.");
    expect(stripOrphanCitationMarkers("Check `arr[1]` and ```\nx[2]\n``` without citation [3]."))
      .toBe("Check `arr[1]` and ```\nx[2]\n``` without citation.");
    expect(stripOrphanCitationMarkers("See:\n~~~\nx[2]\n~~~\nand ``inner `tick` y[4]`` with prose [1]."))
      .toBe("See:\n~~~\nx[2]\n~~~\nand ``inner `tick` y[4]`` with prose.");
    expect(stripOrphanCitationMarkers("> ~~~\n> x[2]\n> ~~~\nOutside prose [1]."))
      .toBe("> ~~~\n> x[2]\n> ~~~\nOutside prose.");
    expect(stripOrphanCitationMarkers("> > ~~~\n> > arr[3]\n> > ~~~\n> Quoted prose [2]."))
      .toBe("> > ~~~\n> > arr[3]\n> > ~~~\n> Quoted prose.");
    expect(stripOrphanCitationMarkers("- Example:\n  ~~~\n  z[4]\n  ~~~\n- Next bullet [5]."))
      .toBe("- Example:\n  ~~~\n  z[4]\n  ~~~\n- Next bullet.");
    expect(stripOrphanCitationMarkers("1. ```ts\n   val[6]\n   ```\nAfter list [7]."))
      .toBe("1. ```ts\n   val[6]\n   ```\nAfter list.");
    expect(stripOrphanCitationMarkers("> ~~~\n> unclosed[8]\n\nAfter blockquote [9]."))
      .toBe("> ~~~\n> unclosed[8]\n\nAfter blockquote.");
  });
});
