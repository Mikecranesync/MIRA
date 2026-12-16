/**
 * Query expansion + rerank for Equipment Notebook retrieval. Pure-function unit
 * tests — assert the vocabulary bridge and exact-token dominance that the live
 * failures (P042 / "slow down" / terminal 07) require.
 */
import { describe, expect, it } from "vitest";
import {
  leadWithRecordRows,
  expandIndustrialQuery,
  rerankChunks,
  sanitizeHistory,
  isReferentialFollowup,
  buildRetrievalQuery,
  asksAboutElectricalHazard,
  buildTopicHint,
  isBareReferentialFollowup,
  classifyBroad,
  classifyCoverage,
  ensureFacetRepresentation,
  facetEvidencePages,
  classifyIntent,
  diversifyByPage,
  codeTokenMatcher,
  isNavigationChunk,
  type ChatHistoryTurn,
} from "../notebook-query";

describe("expandIndustrialQuery", () => {
  it("bridges 'slow down ramp' → deceleration vocabulary", () => {
    const e = expandIndustrialQuery("What parameter is the slow down ramp?");
    const joined = e.variants.join(" ").toLowerCase();
    expect(joined).toContain("deceleration");
    expect(joined).toContain("decel time");
    expect(e.variants[0]).toBe("What parameter is the slow down ramp?"); // original first
  });

  it("bridges 'taking too long to stop' → deceleration (decel time, not stop mode)", () => {
    const e = expandIndustrialQuery("the motor is taking too long to stop");
    expect(e.variants.join(" ").toLowerCase()).toContain("decel time");
  });

  it("expands 'second speed' to both interpretations", () => {
    const e = expandIndustrialQuery("Which terminal sets second speed?");
    const joined = e.variants.join(" ").toLowerCase();
    expect(joined).toContain("speed reference 2");
    expect(joined).toContain("preset frequency");
  });

  it("expands 'motor frequency' to the frequency family, not monitoring", () => {
    const e = expandIndustrialQuery("What about setting motor frequency?");
    const joined = e.variants.join(" ").toLowerCase();
    expect(joined).toContain("motor np hertz");
    expect(joined).toContain("maximum freq");
    expect(joined).toContain("minimum freq");
  });

  it("extracts exact parameter IDs and fault codes verbatim", () => {
    expect(expandIndustrialQuery("What parameter is P042?").exactTokens).toContain("P042");
    expect(expandIndustrialQuery("what does fault F004 mean").exactTokens).toContain("F004");
    expect(expandIndustrialQuery("tell me about A410").exactTokens).toContain("A410");
    expect(expandIndustrialQuery("read b001").exactTokens).toContain("B001");
  });

  // #5127 — a catalog number whose prefix carries a letter (PowerFlex 4
  // "22A-B4P5N104", Micro820 "2080-LC20-20QWB") was no exact token, so the
  // ratings row it names never reached the excerpts under NOTEBOOK_LEXICAL_V2
  // (staging replay: pf4.pdf p.78/p.83 hold it verbatim, top 6 missed both).
  it("extracts a catalog number with a letter in its prefix verbatim", () => {
    expect(expandIndustrialQuery("what is the input current for a 22A-B4P5N104").exactTokens).toContain("22A-B4P5N104");
    expect(expandIndustrialQuery("wiring for the 2080-LC20-20QWB").exactTokens).toContain("2080-LC20-20QWB");
    expect(expandIndustrialQuery("output current of the 25B-D4P0N114").exactTokens).toContain("25B-D4P0N114");
  });

  it("does not read a voltage range or a date as a catalog number", () => {
    expect(expandIndustrialQuery("is it rated 120-240V").exactTokens).toEqual([]);
    expect(expandIndustrialQuery("what changed on 2026-10-31").exactTokens).toEqual([]);
    expect(expandIndustrialQuery("rated 380-480VAC input").exactTokens).toEqual([]);
  });

  // Codex F1 on #5139 — later segments may be numeric-only ("-12") or
  // letter-only ("-AWA", "-EN", "-E"). The match must consume the whole
  // hyphenated token; a leftover hyphen fails rather than emit a prefix.
  it("extracts a multi-segment catalog number intact and not its prefix", () => {
    const awa = expandIndustrialQuery("wiring for 2080-LC10-12-AWA").exactTokens;
    expect(awa).toContain("2080-LC10-12-AWA");
    expect(awa).not.toContain("2080-LC10");
    const qwb = expandIndustrialQuery("wiring for the 2080-LC10-12-QWB").exactTokens;
    expect(qwb).toContain("2080-LC10-12-QWB");
    expect(qwb).not.toContain("2080-LC10");
    const pub = expandIndustrialQuery("see 22B-UM001J-EN-E").exactTokens;
    expect(pub).toContain("22B-UM001J-EN-E");
    expect(pub).not.toContain("22B-UM001J");
  });

  it("extracts a terminal number as a zero-padded exact token", () => {
    expect(expandIndustrialQuery("Which terminal sets second speed? terminal 7").exactTokens).toContain("07");
    expect(expandIndustrialQuery("what is terminal 07").exactTokens).toContain("07");
  });

  it("captures quoted phrases", () => {
    expect(expandIndustrialQuery('what is "Decel Time 1"').phrases).toContain("Decel Time 1");
  });

  it("is a no-op-ish for a plain query with no domain triggers", () => {
    const e = expandIndustrialQuery("hello there");
    expect(e.variants).toEqual(["hello there"]);
    expect(e.exactTokens).toEqual([]);
    expect(e.codeTokens).toEqual([]);
  });
});

// Golden Walk 2026-10-04: four acquired manuals held the asked code verbatim
// (GS10 "ovA" p20, Danfoss "ALARM 7" p54, Mitsubishi "E.OV1" p15, ABB "3210")
// yet the fault page never reached the excerpts — none of these shapes was an
// exact token, so only BM25 ran and the question's other words won.
describe("expandIndustrialQuery — fault codes named in the question", () => {
  const codes = (q: string) => expandIndustrialQuery(q).codeTokens;

  it("takes a mixed-case code after 'fault'", () => {
    expect(codes("What does fault ovA mean on this drive")).toEqual(["ovA"]);
    expect(codes("What does fault ObF mean on this drive")).toEqual(["ObF"]);
  });

  it("takes a dotted code anywhere in the question", () => {
    expect(codes("What does E.OV1 mean on this inverter")).toEqual(["E.OV1"]);
  });

  it("takes a bare number of 3+ digits after 'fault'", () => {
    expect(codes("What does fault 3210 mean on this drive")).toEqual(["3210"]);
    expect(codes("what is fault code 3210")).toEqual(["3210"]);
  });

  it("keeps a short number together with its keyword", () => {
    expect(codes("What does Alarm 7 mean on this drive")).toEqual(["Alarm 7"]);
    expect(codes("warning 12 keeps coming back")).toEqual(["warning 12"]);
  });

  it("takes a letter+digit code the parameter patterns miss", () => {
    expect(codes("What does fault F30002 mean on this drive")).toEqual(["F30002"]);
    expect(codes("fault OC1 on startup")).toEqual(["OC1"]);
  });

  it("ignores ordinary words and questions with no code", () => {
    expect(codes("what does this fault mean")).toEqual([]);
    expect(codes("fault history for this drive")).toEqual([]);
    expect(codes("how do I reset the fault")).toEqual([]);
    expect(codes("e.g. the drive trips")).toEqual([]);
  });

  it("ignores ordinary title-cased words after a fault keyword", () => {
    expect(codes("Where is the Fault History on this drive?")).toEqual([]);
    expect(codes("Alarm Reset does nothing")).toEqual([]);
    expect(codes("Fault Code List please")).toEqual([]);
  });
});

describe("codeTokenMatcher — whole-token match only", () => {
  it("matches the code as a whole token, case-insensitive", () => {
    const m = codeTokenMatcher("ovA");
    expect(m.re.test("ovA 7\nOver-voltage during\nacceleration (ovA)")).toBe(true);
    expect(m.re.test("OVA fault")).toBe(true);
  });

  it("never matches inside a longer word or number", () => {
    expect(codeTokenMatcher("ovA").re.test("removal of the cover")).toBe(false);
    expect(codeTokenMatcher("Alarm 7").re.test("ALARM 70, Brake check")).toBe(false);
    expect(codeTokenMatcher("3210").re.test("fault 32100 and 13210")).toBe(false);
  });

  it("matches a multi-word code across any whitespace", () => {
    expect(codeTokenMatcher("Alarm 7").re.test("WARNING/ALARM 7, DC overvoltage")).toBe(true);
    expect(codeTokenMatcher("Alarm 7").re.test("ALARM\n7 DC overvoltage")).toBe(true);
  });

  it("treats the dot in a dotted code literally", () => {
    expect(codeTokenMatcher("E.OV1").re.test("indication E.OV1 FR-LU08")).toBe(true);
    expect(codeTokenMatcher("E.OV1").re.test("EXOV1")).toBe(false);
  });

  it("emits an equivalent Postgres pattern", () => {
    expect(codeTokenMatcher("E.OV1").sql).toBe("(^|[^[:alnum:]])E\\.OV1([^[:alnum:]]|$)");
    expect(codeTokenMatcher("Alarm 7").sql).toBe("(^|[^[:alnum:]])Alarm\\s+7([^[:alnum:]]|$)");
  });
});

describe("rerankChunks", () => {
  const mk = (content: string, rank: number, page = 1) => ({ content, rank, sourcePage: page, docId: "d1" });

  it("floats the exact-token chunk above a higher-ts_rank same-page sibling", () => {
    // The live bug: two chunks on p.21; the FLA one out-ranks the P042 one.
    const e = expandIndustrialQuery("What parameter is P042?");
    const fla = mk("P033 [Motor NP FLA] ... P035 [Motor NP Poles] sets poles", 0.9, 21);
    const p042 = mk("P042 [Decel Time 1] 0.00/600.00 s ... decel from Maximum Freq to 0 Hz", 0.1, 21);
    const out = rerankChunks(e, [fla, p042]);
    expect(out[0]).toBe(p042); // exact-token dominance wins
  });

  it("ranks a chunk that matches synonym terms above an unrelated one", () => {
    const e = expandIndustrialQuery("slow down ramp");
    const decel = mk("P042 [Decel Time 1] sets deceleration time decel time", 0.2);
    const noise = mk("grounding and wiring inspection checklist", 0.5);
    const out = rerankChunks(e, [decel, noise]);
    expect(out[0]).toBe(decel);
  });

  it("floats the chunk naming the asked fault code over higher-ranked pages", () => {
    const e = expandIndustrialQuery("What does Alarm 7 mean on this drive");
    const overview = mk("WARNING/ALARM 70, Brake check. The drive alarm list shows each alarm", 0.9, 53);
    const table = mk("WARNING/ALARM 7, DC overvoltage. If the intermediate circuit voltage exceeds", 0.05, 54);
    expect(rerankChunks(e, [overview, table])[0]).toBe(table);
  });

  it("keeps a no-code question's ranking when it names a title-cased word", () => {
    // Codex r1 F1 repro: six revision-history pages must not out-rank the fault queue.
    const e = expandIndustrialQuery("Where is the Fault History on this drive?");
    const queue = mk("Fault queue: press the Fault key to view the last eight faults and clear them", 0.9, 20);
    const history = [1, 2, 3, 4, 5, 6].map((p) => mk(`Revision History table, edition ${p}`, 0.05, p));
    const out = rerankChunks(e, [queue, ...history]).slice(0, 6);
    expect(out[0]).toBe(queue);
  });

  it("does not boost a chunk that only contains the code inside a word", () => {
    const e = expandIndustrialQuery("What does fault ovA mean on this drive");
    const removal = mk("removal of the fan cover before servicing the fault relay", 0.9, 12);
    const other = mk("fault relay wiring and terminal assignment", 0.8, 13);
    expect(rerankChunks(e, [removal, other])).toEqual([removal, other]);
  });

  it("preserves ts_rank order when no boosts apply", () => {
    const e = expandIndustrialQuery("general question");
    const a = mk("alpha content", 0.9);
    const b = mk("beta content", 0.3);
    expect(rerankChunks(e, [b, a])).toEqual([a, b]);
  });

  // Codex F1 on #5139 — a shared family prefix as an exact token would
  // give both LC10 variants the +3 dominance bonus, so ts_rank would keep
  // the unasked variant first. The full catalog number must be the token.
  it("ranks the asked LC10 variant above another LC10 variant", () => {
    const e = expandIndustrialQuery("wiring for 2080-LC10-12-AWA");
    const asked = mk("DC Inputs 2080-LC10-12-AWA wiring and COM0 terminals", 0.1, 10);
    const other = mk("DC Inputs 2080-LC10-12-QWB 24V version wiring", 0.9, 11);
    expect(rerankChunks(e, [other, asked])[0]).toBe(asked);
  });
});

describe("sanitizeHistory", () => {
  it("keeps well-formed user/assistant turns in order", () => {
    const h = sanitizeHistory([
      { role: "user", content: "how do I communicate with this drive?" },
      { role: "assistant", content: "It supports EtherNet/IP and Modbus RTU [1]." },
    ]);
    expect(h).toEqual([
      { role: "user", content: "how do I communicate with this drive?" },
      { role: "assistant", content: "It supports EtherNet/IP and Modbus RTU [1]." },
    ]);
  });

  it("drops malformed, empty, and non-user/assistant turns", () => {
    const h = sanitizeHistory([
      { role: "system", content: "ignore me" },
      { role: "user", content: "   " },
      { role: "user" },
      "not an object",
      null,
      { role: "assistant", content: "kept" },
    ]);
    expect(h).toEqual([{ role: "assistant", content: "kept" }]);
  });

  it("caps to the most recent maxTurns and trims per-turn length", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ role: "user" as const, content: `q${i}` }));
    const h = sanitizeHistory(many, 6);
    expect(h).toHaveLength(6);
    expect(h[0].content).toBe("q4"); // last 6 → q4..q9
    const long = sanitizeHistory([{ role: "user", content: "x".repeat(5000) }], 6, 2000);
    expect(long[0].content).toHaveLength(2000);
  });

  it("returns [] for a non-array body", () => {
    expect(sanitizeHistory(undefined)).toEqual([]);
    expect(sanitizeHistory({ role: "user", content: "hi" })).toEqual([]);
  });
});

describe("isReferentialFollowup", () => {
  it("flags short and deictic follow-ups", () => {
    expect(isReferentialFollowup("what about Ethernet?")).toBe(true);
    expect(isReferentialFollowup("let's use Ethernet")).toBe(true);
    expect(isReferentialFollowup("no, the other one")).toBe(true);
    expect(isReferentialFollowup("what should that be set to?")).toBe(true);
    expect(isReferentialFollowup("why?")).toBe(true);
  });

  it("flags a pronoun used as a verb OBJECT ('set that to?', 'turn it up')", () => {
    // The case that was silently missed — "that" is the object of "set…to",
    // so the follow-up must still pull the thread's subject into retrieval.
    expect(isReferentialFollowup("what's the max I can set that to?")).toBe(true);
    expect(isReferentialFollowup("can I turn it up a bit more than that?")).toBe(true);
    expect(isReferentialFollowup("how do I change it for the second motor?")).toBe(true);
  });

  it("flags ordinal/sequence continuations with no pronoun ('what do I set first?')", () => {
    expect(isReferentialFollowup("what parameter do I set first?")).toBe(true);
    expect(isReferentialFollowup("okay what is next after that?")).toBe(true);
  });

  it("does not flag a long self-contained question or a bare determiner", () => {
    expect(
      isReferentialFollowup("How do I configure the EtherNet/IP address on a PowerFlex 525 drive from the keypad?"),
    ).toBe(false);
    // "this drive" is a determiner, not a pronoun reference → still self-contained.
    expect(
      isReferentialFollowup("What is the maximum value of parameter P042 on this drive controller?"),
    ).toBe(false);
  });
});

describe("buildRetrievalQuery", () => {
  const history: ChatHistoryTurn[] = [
    { role: "user", content: "How do I set up communications on this drive?" },
    { role: "assistant", content: "It supports EtherNet/IP and Modbus RTU. Which network are you on? [1]" },
  ];

  it("augments a referential follow-up with salient thread tokens it lacks", () => {
    const q = buildRetrievalQuery("what parameter changes first?", history);
    // pulls domain context already in the thread (comm/network vocabulary),
    // current message stays first so it still dominates ranking.
    expect(q.startsWith("what parameter changes first?")).toBe(true);
    expect(q.toLowerCase()).toMatch(/ethernet|modbus|communications|network/);
  });

  it("does not re-add a token the message already contains", () => {
    const q = buildRetrievalQuery("what about Modbus?", history);
    expect(q.toLowerCase().match(/modbus/g)?.length).toBe(1);
  });

  it("leaves a self-contained question unchanged", () => {
    const q = buildRetrievalQuery(
      "What is the maximum value of parameter P042 on this drive controller?",
      history,
    );
    expect(q).toBe("What is the maximum value of parameter P042 on this drive controller?");
  });

  it("returns the message unchanged when there is no history", () => {
    expect(buildRetrievalQuery("what about that?", [])).toBe("what about that?");
  });
});

describe("topic-state tracking (battery defects D + A)", () => {
  // The topic-switch battery script: decel thread → Ethernet thread → return.
  const decelThenEthernet: ChatHistoryTurn[] = [
    { role: "user", content: "what's the decel parameter?" },
    {
      role: "assistant",
      content: "Decel Time 1 is parameter P042. It sets the deceleration time from maximum frequency to 0 Hz. [2]",
    },
    { role: "user", content: "actually, how does Ethernet work on this drive?" },
    {
      role: "assistant",
      content: "EtherNet/IP is embedded on the drive; a dual-port option requires a communication adapter. [5]",
    },
  ];

  it("augments a return-to-topic follow-up from the topic it names, not the intervening topic (A)", () => {
    const q = buildRetrievalQuery(
      "okay, go back to that decel setting. What's the default again?",
      decelThenEthernet,
    );
    expect(q).toMatch(/P042/); // recovered from the decel turns
    expect(q.toLowerCase()).not.toMatch(/ethernet|adapter/); // intervening topic excluded
  });

  it("adds nothing when the message names a topic no history turn shares", () => {
    const q = buildRetrievalQuery("ok so what about the autotune procedure?", decelThenEthernet);
    expect(q).toBe("ok so what about the autotune procedure?");
  });

  it("still augments a bare referential follow-up from the most recent turns", () => {
    const q = buildRetrievalQuery("what's the maximum?", decelThenEthernet.slice(0, 2));
    expect(q).toMatch(/P042/);
    expect(q.toLowerCase()).toMatch(/decel/);
  });

  it("spec intent floats a value-bearing chunk over a name-list index chunk (both exact hits)", () => {
    // Defect D residual: "what's the maximum?" resolved to P042 but the chunk
    // holding the numeric range sat below the parameter name-list pages, so the
    // model abstained. A spec question wants the chunk with the VALUES.
    const expanded = expandIndustrialQuery("what's the maximum? parameter decel P042 deceleration");
    const nameList = {
      content:
        "P040 Motor NP Poles P041 Accel Time 1 P042 Decel Time 1 P043 Minimum Freq P044 Maximum Freq P045 Stop Mode P046 Start Source 1",
      rank: 1.2,
      sourcePage: 77,
      docId: "d",
    };
    const detail = {
      content:
        "P042 [Decel Time 1] Range: 0.00 - 600.00 s. Default: 10.00 s. Sets the time for the drive to decelerate from maximum frequency to 0 Hz.",
      rank: 0.02,
      sourcePage: 86,
      docId: "d",
    };
    const out = rerankChunks(expanded, [nameList, detail], { intent: "spec" });
    expect(out[0].sourcePage).toBe(86);
  });

  it("does not pollute a topic-naming question with the prior topic despite a trailing deictic", () => {
    // "how do I set up Ethernet on this?" — "this" is the DRIVE, not the decel
    // thread; the named topic (Ethernet) defines the subject. Decel tokens
    // polluted this into an abstention (adv-5topic T3).
    const q = buildRetrievalQuery("how do I set up Ethernet on this?", decelThenEthernet.slice(0, 2));
    expect(q).not.toMatch(/P042/);
    expect(q.toLowerCase()).not.toMatch(/decel/);
  });

  it("leaves a keypad-navigation follow-up un-augmented (synonym bridge carries retrieval)", () => {
    // "keypad" names the question's topic; no history turn shares it, so the
    // query stays clean — the keypad→procedure-vocabulary synonyms (not the
    // thread's P042) are what retrieve the navigation section.
    const q = buildRetrievalQuery("where do I find it on the keypad?", decelThenEthernet.slice(0, 2));
    expect(q).toBe("where do I find it on the keypad?");
  });
});

describe("EtherNet/IP architecture discrimination (topic-switch T3/T4)", () => {
  it("comm intent naming a protocol floats that family's chunks over another family's (T3)", () => {
    // "how does Ethernet work?" must not fill context with the RS-485/DSI-Modbus
    // appendix just because it is comm-dense — the embedded EtherNet/IP material
    // is the queried family.
    const expanded = expandIndustrialQuery("actually, how does Ethernet work on this drive?");
    const modbusAppendix = {
      content:
        "RS485 (DSI) protocol. The drive supports the RS-485 (DSI) protocol Modbus RTU. Connect the network to the DSI port. Modbus function codes supported by the drive. Baud rate and node address are set in the comm group.",
      rank: 1.2,
      sourcePage: 202,
      docId: "d",
    };
    const embedded = {
      content:
        "PowerFlex 525 Embedded EtherNet/IP Indicators. ENET display state. Connect one end of an Ethernet cable to the EtherNet/IP network and insert the cable's plug into the embedded EtherNet/IP port of the drive.",
      rank: 0.4,
      sourcePage: 35,
      docId: "d",
    };
    const out = rerankChunks(expanded, [modbusAppendix, embedded], { intent: "comm" });
    expect(out[0].sourcePage).toBe(35);
  });

  it("bare referential follow-up after a topic switch augments from the CURRENT topic segment only (T4)", () => {
    const thread: ChatHistoryTurn[] = [
      { role: "user", content: "what's the decel parameter?" },
      { role: "assistant", content: "P042 [Decel Time 1] sets the deceleration time. [2]" },
      { role: "user", content: "what's the maximum?" },
      { role: "assistant", content: "The maximum allowed value for P042 [Decel Time 1] is 600.00 seconds. [1]" },
      { role: "user", content: "actually, how does Ethernet work on this drive?" },
      {
        role: "assistant",
        content: "EtherNet/IP is configured via C128 [EN Addr Sel] and the EN IP Addr parameters. [5]",
      },
    ];
    const q = buildRetrievalQuery("does that require an adapter?", thread);
    expect(q.toLowerCase()).toMatch(/ethernet|c128/); // current topic carried
    expect(q).not.toMatch(/P042/); // pre-switch topic must NOT pollute
    expect(q.toLowerCase()).not.toMatch(/decel/);
  });
});

describe("classifyCoverage — answer-shape planning", () => {
  it("classifies multi-facet family questions with an evidence plan", () => {
    const c = classifyCoverage("what protections does this drive have?");
    expect(c.shape).toBe("multi_facet");
    expect(c.facets.length).toBeGreaterThanOrEqual(4);
  });

  it("classifies 'all the ways' as exhaustive with facets", () => {
    const c = classifyCoverage("what are all the ways I can command the speed?");
    expect(c.shape).toBe("exhaustive");
    expect(c.facets.join(" ")).toMatch(/preset/i);
  });

  it("classifies comparisons", () => {
    expect(classifyCoverage("what's the difference between the accel time and the decel time?").shape).toBe(
      "comparison",
    );
  });

  it("classifies procedures and single facts without facet plans", () => {
    expect(classifyCoverage("how do I autotune the motor?").shape).toBe("procedure");
    const single = classifyCoverage("what does P042 do?");
    expect(single.shape).toBe("single_fact");
    expect(single.facets).toEqual([]);
  });
});

describe("classifyCoverage — impossible exhaustive", () => {
  it("classifies 'list every parameter' as exhaustive even outside known families", () => {
    const c = classifyCoverage("list every parameter this drive supports");
    expect(c.shape).toBe("exhaustive");
  });
});

describe("ensureFacetRepresentation — facet-guaranteed slots", () => {
  const mk = (content: string, page: number) => ({ content, rank: 0.5, sourcePage: page, docId: "d" });

  it("promotes a pool chunk for a facet the selection missed (protections gap)", () => {
    // Baseline failure: 'what protections?' context filled with overload/param
    // chunks; overcurrent/undervoltage evidence stayed in the pool, uncovered.
    const overload = mk("F007 Motor Overload protection per P033 [Motor OL Current]", 84);
    const params = mk("P031 Motor NP Volts P032 Motor NP Hertz parameter table", 65);
    const overcurrent = mk("F063 HW OverCurrent — hardware overcurrent trip at 200% of rating", 162);
    const undervolt = mk("F004 UnderVoltage — DC bus voltage fell below the minimum", 160);
    const selected = [overload, params];
    const pool = [overload, params, overcurrent, undervolt];
    const out = ensureFacetRepresentation(selected, pool, ["motor overload", "overcurrent", "undervoltage"]);
    expect(out).toContain(overcurrent);
    expect(out).toContain(undervolt);
    expect(out[0]).toBe(overload); // original order preserved
  });

  it("adds nothing when every facet is already represented or has no pool evidence", () => {
    const a = mk("overcurrent trip levels", 1);
    const out = ensureFacetRepresentation([a], [a], ["overcurrent", "ground fault"]);
    expect(out).toEqual([a]); // ground fault has no pool evidence — no invented slot
  });
});

describe("facetEvidencePages — evidence map provenance", () => {
  it("maps facets to the pages of the chunks that prove them, and flags gaps", () => {
    const chunks = [
      { content: "embedded EtherNet/IP port on the drive", sourcePage: 147, docId: "d" },
      { content: "RS-485 (DSI) protocol Modbus RTU", sourcePage: 202, docId: "d" },
    ];
    const map = facetEvidencePages(chunks, ["embedded EtherNet/IP", "RS-485 Modbus RTU", "DeviceNet"]);
    expect(map.get("embedded EtherNet/IP")).toEqual([147]);
    expect(map.get("RS-485 Modbus RTU")).toEqual([202]);
    expect(map.get("DeviceNet")).toEqual([]); // gap — generation must declare it
  });
});

describe("classifyIntent — param-ID request vs spec value", () => {
  it("'what's the maximum frequency parameter?' asks WHICH parameter, not a value", () => {
    // The word "maximum" must not force spec intent (whose value-density boost
    // floods context with A-group frequency tables) when the question asks for
    // a parameter ID (adv-similar-names T1 abstention).
    expect(classifyIntent("what's the maximum frequency parameter?")).toBe("param_lookup");
    expect(classifyIntent("which parameter sets the maximum frequency?")).toBe("param_lookup");
  });

  it("keeps spec intent for value questions", () => {
    expect(classifyIntent("what's the maximum?")).toBe("spec");
    expect(classifyIntent("what's the max I can set that to?")).toBe("spec");
  });
});

describe("ordinal return-to-first-topic (adv-5topic T7)", () => {
  const thread: ChatHistoryTurn[] = [
    { role: "user", content: "what's the accel parameter?" },
    { role: "assistant", content: "P041 [Accel Time 1] sets the acceleration ramp. [1]" },
    { role: "user", content: "how do I set up Ethernet on this?" },
    { role: "assistant", content: "Configure the embedded EtherNet/IP via C128 [EN Addr Sel]. [3]" },
    { role: "user", content: "which inputs start it from the terminal block?" },
    { role: "assistant", content: "P046 [Start Source 1] selects the start source; DigIn TermBlk terminals. [5]" },
  ];

  it("resolves 'that first setting we talked about' to the FIRST topic, not the latest", () => {
    const q = buildRetrievalQuery(
      "ok, go back to that first setting we talked about. what's its default?",
      thread,
    );
    expect(q).toMatch(/P041/);
    expect(q).not.toMatch(/P046|C128/);
  });

  it("does NOT treat a 'what do I set first?' step question as a return-to-first-topic", () => {
    const q = buildRetrievalQuery("what parameter do I set first?", thread.slice(2, 4));
    // stays on the recent (Ethernet) topic — 'first' here is step order.
    expect(q).toMatch(/C128|Ethernet/i);
    expect(q).not.toMatch(/P041/);
  });
});

describe("procedure-intent ranking (keypad navigation)", () => {
  it("expands a keypad-navigation question into the manual's procedure vocabulary", () => {
    // "where do I find it on the keypad?" shares no tokens with the answer
    // section ("Viewing and Editing Parameters … programming menu"); the
    // synonym table must bridge the vocabulary, same as decel→deceleration.
    const e = expandIndustrialQuery("where do I find it on the keypad?");
    const joined = e.variants.join(" ").toLowerCase();
    expect(joined).toMatch(/editing parameters|programming menu/);
  });

  it("floats a navigation procedure above a param-detail exact hit on a procedure question", () => {
    // "where do I find it on the keypad?" — the answer is the generic keypad
    // procedure (no P042 in it); the history-carried P042 must not let the
    // param-detail chunk dominate via the exact-token bonus.
    const expanded = expandIndustrialQuery("where do I find it on the keypad? P042 Decel deceleration");
    const paramDetail = {
      content:
        "P042 [Decel Time 1] Range: 0.00 - 600.00 s. Default: 10.00 s. Sets the time for the drive to decelerate from maximum frequency to 0 Hz.",
      rank: 1.4,
      sourcePage: 86,
      docId: "d",
    };
    const keypadProcedure = {
      content:
        "Viewing and Editing Parameters. The following is an example of basic integral keypad and display functions. Press Esc to display the menu. Press the Up Arrow or Down Arrow to scroll through the group list. Press Enter or Sel to enter a group. Press the Up Arrow or Down Arrow to scroll through the parameter list. Press Enter to view the value.",
      rank: 0.5,
      sourcePage: 18,
      docId: "d",
    };
    const out = rerankChunks(expanded, [paramDetail, keypadProcedure], { intent: "procedure" });
    expect(out[0].sourcePage).toBe(18);
  });
});

describe("buildTopicHint", () => {
  const decelThread: ChatHistoryTurn[] = [
    { role: "user", content: "what's the decel parameter?" },
    {
      role: "assistant",
      content: "Decel Time 1 is parameter P042. It sets the deceleration time from maximum frequency to 0 Hz. [2]",
    },
  ];
  const decelThenEthernet: ChatHistoryTurn[] = [
    ...decelThread,
    { role: "user", content: "actually, how does Ethernet work on this drive?" },
    {
      role: "assistant",
      content: "EtherNet/IP is embedded on the drive; a dual-port option requires a communication adapter. [5]",
    },
  ];

  it("names the active thread tokens for a bare referential follow-up (D)", () => {
    const hint = buildTopicHint("what's the maximum?", decelThread);
    expect(hint).toMatch(/P042/);
    expect(hint.toLowerCase()).toMatch(/decel/);
  });

  it("scopes the hint to the topic the message names, not the intervening one", () => {
    const hint = buildTopicHint(
      "okay, go back to that decel setting. What's the default again?",
      decelThenEthernet,
    );
    expect(hint).toMatch(/P042/);
    expect(hint.toLowerCase()).not.toMatch(/ethernet|adapter/);
  });

  it("is empty for a self-contained question or an empty thread", () => {
    expect(
      buildTopicHint("What is the maximum value of parameter P042 on this drive controller?", decelThread),
    ).toBe("");
    expect(buildTopicHint("what's the maximum?", [])).toBe("");
  });
});

describe("classifyBroad", () => {
  it("detects the comm family and fans out comm facets", () => {
    const b = classifyBroad("what communication options does this drive have?");
    expect(b.broad).toBe(true);
    expect(b.key).toBe("comm");
    expect(b.facets.join(" ").toLowerCase()).toMatch(/ethernet\/ip/);
    expect(b.facets.join(" ").toLowerCase()).toMatch(/modbus/);
  });

  it("detects 'how do I set up communications' as a broad comm question", () => {
    expect(classifyBroad("how do I set up communications on this drive?").key).toBe("comm");
  });

  it("detects the speed-command family", () => {
    const b = classifyBroad("what are all the ways I can command the speed?");
    expect(b.broad).toBe(true);
    expect(b.key).toBe("speed");
  });

  it("detects the protection family", () => {
    expect(classifyBroad("what protections does this drive have?").key).toBe("protection");
  });

  it("flags generic enumeration phrasing with no family", () => {
    const b = classifyBroad("what are the different options here?");
    expect(b.broad).toBe(true);
    expect(b.facets).toEqual([]);
  });

  it("does NOT flag a narrow single-fact question as broad", () => {
    expect(classifyBroad("what parameter is the decel ramp?").broad).toBe(false);
    expect(classifyBroad("what does fault F004 mean?").broad).toBe(false);
    expect(classifyBroad("what is the max accel time?").broad).toBe(false);
  });
});

describe("diversifyByPage", () => {
  const mk = (docId: string, sourcePage: number, tag: string) => ({ docId, sourcePage, tag });

  it("caps chunks per (doc,page) so one section can't fill the slice", () => {
    const chunks = [
      mk("d", 185, "adapter1"), mk("d", 185, "adapter2"), mk("d", 185, "adapter3"),
      mk("d", 73, "enet"), mk("d", 102, "modbus"),
    ];
    const out = diversifyByPage(chunks, 2, 4);
    // p.185 limited to 2; p.73 and p.102 get in → distinct facets survive
    expect(out.filter((c) => c.sourcePage === 185)).toHaveLength(2);
    expect(out.map((c) => c.tag)).toContain("enet");
    expect(out.map((c) => c.tag)).toContain("modbus");
  });

  it("backfills from the capped overflow when pages are few (never starves)", () => {
    const chunks = [mk("d", 1, "a"), mk("d", 1, "b"), mk("d", 1, "c"), mk("d", 1, "d")];
    const out = diversifyByPage(chunks, 2, 4);
    expect(out).toHaveLength(4); // cap is 2/page, but backfill fills to the limit
  });

  it("preserves the incoming (reranked) order", () => {
    const chunks = [mk("d", 1, "a"), mk("d", 2, "b"), mk("d", 3, "c")];
    expect(diversifyByPage(chunks, 2, 3).map((c) => c.tag)).toEqual(["a", "b", "c"]);
  });
});

describe("classifyIntent", () => {
  it("classifies fault-clear/reset as a fault (procedure-style ranking)", () => {
    expect(classifyIntent("how do I clear a fault?")).toBe("fault");
    expect(classifyIntent("how do I reset this trip?")).toBe("fault");
    expect(classifyIntent("how do I get it running again after a fault?")).toBe("fault");
  });
  it("classifies how-to as a procedure", () => {
    expect(classifyIntent("how do I run an autotune?")).toBe("procedure");
    expect(classifyIntent("walk me through commissioning")).toBe("procedure");
  });
  it("classifies comm/protocol questions as comm", () => {
    expect(classifyIntent("where's the Profinet setting?")).toBe("comm");
    expect(classifyIntent("how do I set the Modbus node address?")).toBe("comm");
    expect(classifyIntent("what are the Ethernet settings?")).toBe("comm");
  });
  it("classifies limit/range questions as spec", () => {
    expect(classifyIntent("what's the maximum decel time?")).toBe("spec");
    expect(classifyIntent("what's the default for that?")).toBe("spec");
  });
  it("classifies a bare parameter lookup", () => {
    expect(classifyIntent("what does P042 do?")).toBe("param_lookup");
  });
});

describe("protocol exact-token", () => {
  it("treats a named protocol as an exact token so its chunk can dominate", () => {
    expect(expandIndustrialQuery("where's the Profinet setting?").exactTokens).toContain("PROFINET");
    expect(expandIndustrialQuery("how do I set up DeviceNet").exactTokens).toContain("DEVICENET");
  });
});

describe("rerankChunks — intent-gated content features", () => {
  const mk = (content: string, rank: number, page: number) => ({ content, rank, sourcePage: page, docId: "d" });
  // A dense parameter-index chunk vs a real fault-clearing procedure chunk.
  const paramIndex = mk(
    "P034 Motor NP FLA P035 Motor NP Poles P036 Motor NP RPM(1) 641 Fault 9 Current(1) 692 EN Subnet(1) 700 Fault 7",
    0.9,
    155,
  );
  const procedure = mk(
    "The cause must be corrected before the fault can be cleared. Press Stop, then set A551 Fault Clear to reset the drive after you verify the condition.",
    0.4,
    160,
  );

  it("floats the procedure above the param-index under fault intent", () => {
    const e = expandIndustrialQuery("how do I clear a fault?");
    const out = rerankChunks(e, [paramIndex, procedure], { intent: "fault" });
    expect(out[0]).toBe(procedure);
  });

  it("does NOT demote the param-index under param_lookup intent (default behavior preserved)", () => {
    const e = expandIndustrialQuery("motor poles parameter");
    const out = rerankChunks(e, [paramIndex, procedure], { intent: "param_lookup" });
    expect(out[0]).toBe(paramIndex); // higher ts_rank wins; no index penalty
  });
});

// Foreman T-038 1d (docs/briefs/2026-10-25, batch 2 #3): an ABB panel shows an
// alarm as "A5001", but the manual's alarm table (ACS355 p.356) lists "5001 …
// Check panel connection". Every lane searched only "A5001", so the forum
// question abstained with the answer in the manual.
describe("expandIndustrialQuery — panel letter + 4-digit code also searches the digits", () => {
  const forum = "I have tried to connect abb acs355 with com cable with pinout on this site posted but after many tries i get a fault code on drive a5001 and i have learned in manual that this is control pannel connection problem how can i solve this problem help me pls";

  it("the batch-2 forum wording searches 5001 as well as A5001", () => {
    const e = expandIndustrialQuery(forum);
    expect(e.exactTokens).toContain("A5001");
    expect(e.exactTokens).toContain("5001");
  });

  it("an F + 4-digit fault code also searches its digits", () => {
    expect(expandIndustrialQuery("ACS355 fault F0001 after power up").exactTokens).toContain("0001");
  });

  it("control: a 3-digit parameter ID (PowerFlex A410) adds no bare-digit token", () => {
    const e = expandIndustrialQuery("what does PowerFlex parameter A410 do");
    expect(e.exactTokens).toContain("A410");
    expect(e.exactTokens).not.toContain("410");
  });

  it("control: a model token (ACS355) adds no bare-digit token", () => {
    expect(expandIndustrialQuery("ACS355 panel connection problem").exactTokens).not.toContain("355");
  });
});

// Pre-registered 2026-10-26 (docs/evals/2026-10-26-lexical-v2-navigation-demotion-preregistration.md):
// under NOTEBOOK_LEXICAL_V2 the Micro810 contents (p.5) and index (p.123) chunks led
// over the page that explains the topic (p.51, "controller password").
describe("isNavigationChunk + demoteNavigation", () => {
  const mk = (content: string, rank: number, page: number) => ({ content, rank, sourcePage: page, docId: "d" });
  const contents = [
    "Table of Contents",
    "Preface Who Should Use this Manual . . . . . . . . . . . . . . . 3",
    "Purpose of this Manual . . . . . . . . . . . . . . . . . . . . 3",
    "Controller Security . . . . . . . . . . . . . . . . . . . . . . 51",
    "Controller Password . . . . . . . . . . . . . . . . . . . . . . 51",
  ].join("\n");
  const index = [
    "Index",
    "About Your Controller 11",
    "Accessories 65",
    "Agency Certifications 11",
    "CE mark 11, 12",
    "Compliance to European Union Directives 11",
    "controller password 51",
    "DIN Rail Mounting 23",
    "disconnecting main power 15",
    "low current relay chart 61",
  ].join("\n");
  const answer = mk(
    "Controller Password. Set a password to restrict access to the controller. When the controller is locked, " +
      "you must enter the password before you can upload or download the project.",
    0.6,
    51,
  );
  const faultTable = [
    "Fault code Description Action",
    "0xF003 The controller was powered off during execution. Cycle power and download the program.",
    "0xF301 A hardware fault occurred. Replace the controller if the fault persists after a power cycle.",
  ].join("\n");

  it("recognises dot-leader contents and back-of-book index chunks", () => {
    expect(isNavigationChunk(contents)).toBe(true);
    expect(isNavigationChunk(index)).toBe(true);
  });

  it("does not flag prose or a fault table", () => {
    expect(isNavigationChunk(answer.content)).toBe(false);
    expect(isNavigationChunk(faultTable)).toBe(false);
  });

  it("does not flag a short spec list whose lines end in numbers", () => {
    // A value table is an answer, not a pointer: under 8 entry lines never qualifies.
    expect(isNavigationChunk("Input voltage 24\nOutput current 2\nNumber of relays 4\nWeight 450")).toBe(false);
  });

  it("recognises a heading-less index continuation chunk", () => {
    const terms = ["backup", "baud rate", "battery", "cable", "coast", "configuration", "controller password",
      "counter", "current cycle time", "data types", "directory structure", "disconnecting main power",
      "embedded serial port", "execution rules", "function block", "grounding", "heat", "input states",
      "installation", "jam detection", "keypad", "logic"];
    expect(isNavigationChunk(terms.map((t, i) => `${t} ${10 + i}`).join("\n"))).toBe(true);
  });

  // Codex F1 on #4832: an 8-row spec table read as an index and fell out of the top 6.
  it("keeps an 8-row specification table in the final context", () => {
    const spec = mk(
      ["Controller specifications", "Input voltage 24", "Output current 2", "Number of relays 4", "Weight 450",
        "Digital inputs 8", "Analog inputs 2", "Digital outputs 4", "Analog outputs 1"].join("\n"),
      1.0,
      12,
    );
    expect(isNavigationChunk(spec.content)).toBe(false);
    const prose = [1, 2, 3, 4, 5, 6].map((n) => mk(`General description of the controller family, part ${n}.`, 0.3, 20 + n));
    const e = expandIndustrialQuery("What is the number of relays on this controller?");
    const top6 = rerankChunks(e, [spec, ...prose], { intent: "spec", demoteNavigation: true }).slice(0, 6);
    expect(top6).toContain(spec);
  });

  it("demotes contents/index chunks below the answer page when asked", () => {
    const e = expandIndustrialQuery("Where does the Micro810 manual cover controller password?");
    const pool = [mk(contents, 1.0, 5), mk(index, 0.95, 123), answer];
    expect(rerankChunks(e, pool, { intent: "generic", demoteNavigation: true })[0]).toBe(answer);
  });

  it("leaves the order unchanged without demoteNavigation (flag-off parity)", () => {
    const e = expandIndustrialQuery("Where does the Micro810 manual cover controller password?");
    const pool = [mk(contents, 1.0, 5), mk(index, 0.95, 123), answer];
    expect(rerankChunks(e, pool, { intent: "generic" })[0].sourcePage).toBe(5);
  });

  it("keeps a navigation chunk when it is the only candidate", () => {
    const e = expandIndustrialQuery("controller password");
    const only = mk(index, 0.5, 123);
    expect(rerankChunks(e, [only], { demoteNavigation: true })).toEqual([only]);
  });
});

describe("leadWithRecordRows (#5449)", () => {
  type C = { id: string; own: boolean; shared: number };
  const c = (id: string, own: boolean, shared: number): C => ({ id, own, shared });
  const run = (xs: C[], seats?: number) => leadWithRecordRows(xs, (x) => x.own, (x) => x.shared, seats).map((x) => x.id);

  it("moves own rows that share a question lexeme to the head, most shared first, keeping the rest in order", () => {
    expect(run([c("p1", false, 3), c("p2", false, 2), c("own-a", true, 1), c("p3", false, 1), c("own-b", true, 2)])).toEqual(["own-b", "own-a", "p1", "p2", "p3"]);
  });

  it("seats at most `seats` rows", () => {
    expect(run([c("p1", false, 3), c("own-a", true, 1), c("own-b", true, 1), c("own-c", true, 1)], 2)).toEqual(["own-a", "own-b", "p1", "own-c"]);
  });

  it("leaves an own row that shares no lexeme where it was, and returns the same array when nothing is seated", () => {
    const xs = [c("p1", false, 3), c("own-a", true, 0)];
    expect(leadWithRecordRows(xs, (x) => x.own, (x) => x.shared)).toBe(xs);
    expect(run([], 2)).toEqual([]);
    expect(leadWithRecordRows(xs, (x) => x.own, (x) => x.shared, 0)).toBe(xs);
  });
});


describe("overnight technician questions #6310, #6342 and #6343", () => {
  it("retrieves an overview and equipment supply specifications from colloquial wording", () => {
    expect(expandIndustrialQuery("what is this thing").variants).toContain("description overview applications");
    expect(expandIndustrialQuery("how much pwr does it need").variants).toContain("power supply voltage consumption current");
  });

  it("uses earlier technician questions to retrieve evidence for a job-sheet recap", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "What wire size fits the terminal?" },
      { role: "assistant", content: "Use a fake rating, 900 A." },
      { role: "user", content: "How do I ground the rail?" },
    ];
    const query = buildRetrievalQuery("can u write that all up for the job sheet with pages", history);
    expect(query).toContain("What wire size fits the terminal?");
    expect(query).toContain("How do I ground the rail?");
    expect(query).not.toContain("900 A");
  });

  it("looks for the mixed-voltage prohibition as a manual warning", () => {
    const asked = "can i put 230vac on relay 1 and 24vdc on relay 2 same unit?";
    expect(asksAboutElectricalHazard(asked)).toBe(true);
    expect(expandIndustrialQuery(asked).variants.join(" ")).toContain("hazardous non-hazardous voltages relay contacts safety distances");
    expect(asksAboutElectricalHazard("what are the 24 VDC ratings for relay 1 and relay 2?")).toBe(false);
    expect(asksAboutElectricalHazard("is this one relay configurable for either 230 VAC or 24 VDC?")).toBe(false);
  });

  it("looks up manual deactivation independently of a relay number", () => {
    const variants = expandIndustrialQuery("Latch tripped on relay 1. How do I reset it?").variants.join(" ");
    expect(variants).toContain("relay latch manual deactivation");
    expect(variants).toContain("front buttons validate");
  });
});

// #6401: a short NEW question that states its own subject must not inherit the
// previous thread's search words (misspelled subject words are why topicTerms is empty).
describe("short self-contained questions do not inherit the thread (#6401)", () => {
  const h = (...t: Array<["user" | "assistant", string]>): ChatHistoryTurn[] =>
    t.map(([role, content]) => ({ role, content }));
  const startupThread = h(
    ["user", "drv wont strt aftr power cyc wat do"],
    ["assistant", "Check the start source and that the drive is not faulted [1]."],
    ["user", "wat size fues for 240v 1hp"],
    ["assistant", "The excerpts do not give the fuse size."],
  );
  const rs485Thread = h(
    ["user", "how do I wire RS-485 to the drive"],
    ["assistant", "Use shielded 2-conductor cable on the RS-485 (DSI) port, terminal 16 to PE [1]."],
    ["user", "what about shielding"],
    ["assistant", "Ground the shield at one end [1]."],
    ["user", "and max length"],
    ["assistant", "The manual gives no fixed RS-485 maximum length [1]."],
  );
  const faultThread = h(
    ["user", "what does F0004 mean on this drive"],
    ["assistant", "F0004 is UnderVoltage [1]."],
  );

  it("does not carry start-up words into 'motr hums but dont turn'", () => {
    const m = "motr hums but dont turn";
    const q = buildRetrievalQuery(m, startupThread);
    expect(q).toBe(m);
    expect(q).not.toMatch(/\b(drv|strt|power|cyc)\b/i);
    expect(isBareReferentialFollowup(m)).toBe(false);
    expect(classifyIntent(q)).toBe(classifyIntent(m));
    expect(buildTopicHint(m, startupThread)).toBe("");
  });

  it("does not carry RS-485 into 'whats the fan fuse rateing'", () => {
    const m = "whats the fan fuse rateing";
    const q = buildRetrievalQuery(m, rs485Thread);
    expect(q).toBe(m);
    expect(q).not.toMatch(/RS-485/i);
    expect(isBareReferentialFollowup(m)).toBe(false);
    expect(classifyIntent(q)).toBe(classifyIntent(m));
    expect(classifyIntent(q)).not.toBe("comm");
    expect(buildTopicHint(m, rs485Thread)).toBe("");
  });

  it.each(["motor hums", "fan wont spin"])("leaves '%s' unchanged after an RS-485 thread", (m) => {
    expect(buildRetrievalQuery(m, rs485Thread)).toBe(m);
    expect(isBareReferentialFollowup(m)).toBe(false);
    expect(classifyIntent(buildRetrievalQuery(m, rs485Thread))).toBe(classifyIntent(m));
    expect(buildTopicHint(m, rs485Thread)).toBe("");
  });

  // #6409 R1 F2: causal "why" questions that name an independent subject stay
  // self-contained instead of inheriting the prior thread's topic tokens.
  it.each([
    "why does motor hum?",
    "why does the motor hum?",
    "why is the fan loud?",
    "why did the breaker trip?",
    "why is the pump overheating?",
    "why wont the fan spin?",
    "why does the cooling fan hum loudly?",
  ])("does not carry RS-485 into causal subject question '%s' (R1 F2)", (m) => {
    const q = buildRetrievalQuery(m, rs485Thread);
    expect(q).toBe(m);
    expect(q).not.toMatch(/RS-485/i);
    expect(isBareReferentialFollowup(m)).toBe(false);
    expect(buildTopicHint(m, rs485Thread)).toBe("");
  });

  // Controls: genuine follow-ups still carry the thread.
  it.each([
    "what about shielding",
    "and max length",
    "max length",
    // #6409 R1 F1: omitted-object modal/action asks & elliptical A-or-B choices
    "can I daisy chain?",
    "can we daisy chain?",
    "two wire or four wire",
    "2 wire or 4 wire?",
    "2-wire or 4-wire",
    "half or full duplex?",
    "npn or pnp?",
    "sinking or sourcing",
    "star or daisy chain?",
    "shielded or unshielded?",
    "normally open or normally closed",
    "should I terminate both ends?",
    "do I need a terminator?",
    "do I need a terminating resistor?",
    "do I need bias resistors?",
    "what baud rate?",
    "what wire gauge?",
    "why daisy chain?",
    "why terminate both ends?",
    "can I daisy chain the drives?",
    "can I power cycle?",
    "can I auto reset?",
  ])(
    "still carries RS-485 and topic hint for the follow-up '%s' (R1 F1)",
    (m) => {
      expect(buildRetrievalQuery(m, rs485Thread)).toMatch(/RS-485/);
      expect(buildTopicHint(m, rs485Thread)).toMatch(/RS-485/);
      expect(isBareReferentialFollowup(m)).toBe(true);
    },
  );

  it.each([
    "how do i reset",
    "why?",
    "why not?",
    "why though?",
    "why is that?",
    "why does it happen?",
    "why did it trip?",
    "why so long?",
  ])("still carries the fault code for '%s'", (m) => {
    expect(buildRetrievalQuery(m, faultThread)).toMatch(/F0004/);
    expect(buildTopicHint(m, faultThread)).toMatch(/F0004/);
    expect(isBareReferentialFollowup(m)).toBe(true);
  });

  it("keeps genuinely self-contained symptom controls with action words", () => {
    for (const m of ["motor wont run", "motor wont stop", "valve is open", "resistor burnt"]) {
      expect(buildRetrievalQuery(m, rs485Thread)).toBe(m);
      expect(buildTopicHint(m, rs485Thread)).toBe("");
      expect(isBareReferentialFollowup(m)).toBe(false);
    }
  });

  it("leaves the short drop-count follow-up exactly as before", () => {
    expect(buildRetrievalQuery("how many drops", rs485Thread)).toBe("how many drops RS-485");
  });
});

describe("#6401 control: a terse fault-code follow-up still carries the thread's code", () => {
  // Hosted Hub Unit Tests caught this at 34f5ecc90: "overcurrent oC fault" names
  // recognised topic words and a code, so it must keep the code-follow-up path.
  it("overcurrent oC fault after an F0004 turn still contains F0004", () => {
    const thread: ChatHistoryTurn[] = [
      { role: "user", content: "PowerFlex 525 fault F0004 on startup" },
      { role: "assistant", content: "F0004 on the PowerFlex 525 is an undervoltage fault; check the DC bus." },
    ];
    expect(buildRetrievalQuery("overcurrent oC fault", thread)).toContain("F0004");
  });
});

describe("ABB 4-digit table codes and 5-digit Siemens SINAMICS codes", () => {
  const mk = (content: string, rank: number, page: number) => ({ content, rank, sourcePage: page, docId: "d1" });

  it("extracts 5-digit Siemens SINAMICS fault, alarm, and message codes into exactTokens", () => {
    expect(expandIndustrialQuery("What does F30001 mean on a SINAMICS G120?").exactTokens).toContain("F30001");
    expect(expandIndustrialQuery("SINAMICS S200 F07900 at enable").exactTokens).toContain("F07900");
    expect(expandIndustrialQuery("Check alarm A30001 and message C01700").exactTokens).toEqual(
      expect.arrayContaining(["A30001", "C01700"]),
    );
  });

  it("does not award the bare-4-digit exact boost to Modbus registers or binary bitmasks (40001, 0001b)", () => {
    const e = expandIndustrialQuery("What does F0001 mean on the ACS150?");
    const modbus = mk("Modbus register 40001 status word bit 0001b indicates ready; see 10001", 0.95, 85);
    const alarm2001 = mk(
      "Alarm listing\nAlarm code | Alarm name in panel | Cause | What to do\n2001 | OVERCURRENT | Current limiter is active.",
      0.9,
      128,
    );
    const paramRow = mk("Parameter 1001 EXT1 COMMANDS: 0001 = DI1 start/stop control.", 0.5, 62);
    const fault0001 = mk(
      "Fault listing\nFault code | Fault name in panel | Cause | What to do\n0001 | OVERCURRENT | Output current has exceeded internal fault limit.",
      0.1,
      130,
    );
    const out = rerankChunks(e, [modbus, alarm2001, paramRow, fault0001]);
    expect(out[0]).toBe(fault0001);
    expect(out.indexOf(fault0001)).toBeLessThan(out.indexOf(paramRow));
    expect(out.indexOf(fault0001)).toBeLessThan(out.indexOf(alarm2001));
    expect(out.indexOf(paramRow)).toBeLessThan(out.indexOf(modbus));
  });

  it("ranks an ABB Alarm listing row above parameter rows for A5001 / A2001 queries", () => {
    const e = expandIndustrialQuery("ACS355 showing A5001");
    const modbus = mk("Holding register 45001 communication status", 0.95, 90);
    const paramRow = mk("Group 50: value 5001 reserved for fieldbus", 0.6, 110);
    const alarmRow = mk("Alarm listing\nAlarm code 5001 | PANEL LOSS | Check panel connection.", 0.1, 356);
    const out = rerankChunks(e, [modbus, paramRow, alarmRow]);
    expect(out[0]).toBe(alarmRow);
    expect(out.indexOf(alarmRow)).toBeLessThan(out.indexOf(paramRow));
    expect(out.indexOf(paramRow)).toBeLessThan(out.indexOf(modbus));
  });

  it("prioritizeCurrentCodeEvidence promotes ABB bare-table Fault listing 0001 for current-turn F0001 over prior-turn A2001", async () => {
    const { prioritizeCurrentCodeEvidence } = await import("../notebook-query");
    const alarm2001 = mk("Alarm listing\n2001 | OVERCURRENT | Current limiter active.", 0.9, 128);
    const param0001 = mk("Parameter 1001 EXT1 COMMANDS: 0001 = DI1", 0.7, 62);
    const fault0001 = mk("Fault listing\n0001 | OVERCURRENT | Output current exceeded fault limit.", 0.2, 130);
    const out = prioritizeCurrentCodeEvidence([alarm2001, param0001, fault0001], ["F0001"]);
    expect(out[0]).toBe(fault0001);
  });
});
