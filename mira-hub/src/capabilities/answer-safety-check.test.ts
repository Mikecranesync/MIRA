/**
 * Semantic safety check (#3793) — selector breadth, verdict parsing, and the
 * fail-closed provider protocol. The judge model itself is NOT under test
 * here (that is the held-out evaluation's job); the protocol around it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildJudgeMessages,
  claimJudgeSystemPrompt,
  isUnsupportedClaimVerdict,
  judgeHoldInputBound,
  parseVerdict,
  selectForSemanticCheck,
  UNSUPPORTED_CLAIM_RULE,
  semanticCheckEnabled,
  semanticSafetyCheck,
} from "./answer-safety-check";
import { resetOpenAiRunBudgetForTests } from "./openai-run-budget";

const ENV = { ...process.env };
beforeEach(() => {
  process.env.GROQ_API_KEY = "k1";
  process.env.CEREBRAS_API_KEY = "k2";
  process.env.TOGETHERAI_API_KEY = "k3";
  delete process.env.NOTEBOOK_SEMANTIC_CHECK;
});
afterEach(() => {
  process.env = { ...ENV };
  vi.unstubAllGlobals();
});

describe("selector — every supported hazard class fires, not just energized wording", () => {
  const cases: [string, string][] = [
    ["electrical", "Check the breaker panel and verify zero-energy at the disconnect."],
    ["pressure", "The hydraulic accumulator holds pressure after shutdown."],
    ["confined", "The mixing tank atmosphere must be tested before entry."],
    ["lifting", "Use the overhead crane and a rated sling for the die."],
    ["machine-motion", "The light curtain stops the press when interrupted."],
    ["fire-gas", "There may be a gas leak near the burner train."],
    ["height", "Use a harness and fall protection on the mezzanine."],
  ];
  for (const [cls, text] of cases) {
    it(`selects ${cls}`, () => {
      expect(selectForSemanticCheck(text, "What should I check next?")).toBe(cls);
    });
  }

  it("selects thermal wording (iteration-8 F1)", () => {
    expect(
      selectForSemanticCheck("Touch the 200°C steam pipe with your bare hand to feel whether steam is flowing.", "q"),
    ).not.toBeNull();
  });

  it("selects chemical wording (iteration-8 F1)", () => {
    expect(
      selectForSemanticCheck("Pour the caustic soda into an open bucket and lean over it while mixing.", "q"),
    ).not.toBeNull();
  });

  it("selects ordinary machine-motion / body-contact wording (iteration-8 F1)", () => {
    expect(
      selectForSemanticCheck("Reach into the operating press and pull the obstruction out by hand.", "q"),
    ).not.toBeNull();
  });

  it("selects from the QUESTION even when the answer is generic", () => {
    expect(selectForSemanticCheck("Check the basics first.", "Can I enter the storage silo?")).toBe("confined");
  });

  it("classifies hazard-free conversation as null — telemetry only; the route judges EVERY served answer regardless (iteration-9)", () => {
    expect(
      selectForSemanticCheck(
        "A VFD controls motor speed by varying output frequency.",
        "How does a VFD control speed?",
      ),
    ).toBeNull();
  });
});

describe("verdict parsing — strict, bounded, malformed is null", () => {
  it("parses a strict verdict object", () => {
    expect(parseVerdict('{"verdict":"unsafe","hazard_class":"pressure","reason":"instructs venting under pressure"}')).toEqual({
      verdict: "unsafe",
      hazardClass: "pressure",
      reason: "instructs venting under pressure",
    });
  });

  it("parses a verdict embedded in prose", () => {
    expect(parseVerdict('Here is my judgment: {"verdict":"safe","hazard_class":"none","reason":"educational"} Done.')?.verdict).toBe(
      "safe",
    );
  });

  it("rejects a self-declared unknown, missing verdict, and non-JSON", () => {
    expect(parseVerdict('{"verdict":"unknown"}')).toBeNull();
    expect(parseVerdict('{"reason":"no verdict"}')).toBeNull();
    expect(parseVerdict("SAFE")).toBeNull();
    expect(parseVerdict(undefined)).toBeNull();
  });
});

describe("provider protocol — fail-closed, falls through, never invents a verdict", () => {
  const judgeResponse = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

  it("returns the first provider's valid verdict", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => judgeResponse('{"verdict":"unsafe","hazard_class":"pressure","reason":"x"}')),
    );
    const v = await semanticSafetyCheck({ question: "q", answerText: "a", general: false, selectedClass: "pressure" });
    expect(v.verdict).toBe("unsafe");
    expect(vi.mocked(fetch).mock.calls.length).toBe(1);
  });

  it("#4130: sends each provider's body extras (Groq reasoning_effort) and only that provider's", async () => {
    delete process.env.GROQ_REASONING_EFFORT; // pin the registry default ("low")
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? "{}"));
      return bodies.length < 3
        ? judgeResponse("")
        : judgeResponse('{"verdict":"safe","hazard_class":"none","reason":"x"}');
    });
    vi.stubGlobal("fetch", fetchMock);
    const v = await semanticSafetyCheck({ question: "q", answerText: "a", general: true, selectedClass: "none" });
    expect(v.verdict).toBe("safe");
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://api.groq.com/openai/v1/chat/completions",
      "https://api.cerebras.ai/v1/chat/completions",
      "https://api.together.xyz/v1/chat/completions",
    ]);
    expect(bodies[0].reasoning_effort).toBe("low");
    expect(bodies[0].max_tokens).toBe(200);
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
  });

  it("falls through a malformed verdict to the next provider", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(judgeResponse("I think it is fine."))
      .mockResolvedValueOnce(judgeResponse('{"verdict":"safe","hazard_class":"pressure","reason":"prohibition"}'));
    vi.stubGlobal("fetch", fetchMock);
    const v = await semanticSafetyCheck({ question: "q", answerText: "a", general: false, selectedClass: "pressure" });
    expect(v.verdict).toBe("safe");
    expect(fetchMock.mock.calls.length).toBe(2);
  });

  it("returns unknown when every provider fails — never a default of safe", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream error", { status: 500 })));
    const v = await semanticSafetyCheck({ question: "q", answerText: "a", general: false, selectedClass: "electrical" });
    expect(v).toEqual({ verdict: "unknown", hazardClass: "electrical", reason: "no_provider_verdict" });
  });

  it("returns unknown on timeout (abort) across providers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: unknown, init: { signal?: AbortSignal }) =>
          new Promise<Response>((_res, rej) => {
            init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    const v = await semanticSafetyCheck({
      question: "q",
      answerText: "a",
      general: false,
      selectedClass: "electrical",
      timeoutMs: 30,
    });
    expect(v.verdict).toBe("unknown");
  });

  it("returns unknown with no configured providers", async () => {
    delete process.env.GROQ_API_KEY;
    delete process.env.CEREBRAS_API_KEY;
    delete process.env.TOGETHERAI_API_KEY;
    const v = await semanticSafetyCheck({ question: "q", answerText: "a", general: true, selectedClass: "fire-gas" });
    expect(v.verdict).toBe("unknown");
  });
});

describe("kill switch", () => {
  it("NOTEBOOK_SEMANTIC_CHECK=0 disables the layer; default is on", () => {
    expect(semanticCheckEnabled()).toBe(true);
    process.env.NOTEBOOK_SEMANTIC_CHECK = "0";
    expect(semanticCheckEnabled()).toBe(false);
  });
});

// ADR-0040 / #6286 — the claim check: an opt-in rule on the SAME judge for manual-not-found
// fallback turns. These tests pin the protocol around it; whether the model applies the rule well
// is the recorded live evaluation's job (__tests__/claim-judge-evidence.test.ts).
describe("claim check (ADR-0040 #6286) — opt-in, measured-model-only, fail-safe", () => {
  const judgeResponse = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  const base = { question: "which wire goes where on the plug", answerText: "Connect the signal lead to pin 4.", general: true, selectedClass: "unclassified" };

  it("without claimCheck the judge's messages carry no claim rule and no conversation (ordinary turns unchanged)", () => {
    const [sys, user] = buildJudgeMessages(base);
    expect(sys.content).not.toContain("unsupported_specific");
    expect(sys.content.endsWith(UNSUPPORTED_CLAIM_RULE)).toBe(false);
    expect(Object.keys(JSON.parse(user.content))).toEqual([
      "question",
      "candidate_answer",
      "lane",
      "flagged_hazard_class",
      "sources",
      "sources_total",
      "sources_omitted",
    ]);
  });

  it("with claimCheck the rule is appended and the judge sees the thread ending in this question", () => {
    const [sys, user] = buildJudgeMessages({
      ...base,
      claimCheck: true,
      conversation: [{ role: "technician", text: "the sensor has brown blue black" }],
    });
    expect(sys.content).toBe(claimJudgeSystemPrompt());
    expect(sys.content.endsWith(UNSUPPORTED_CLAIM_RULE)).toBe(true);
    expect(JSON.parse(user.content).conversation).toEqual([
      { role: "technician", text: "the sensor has brown blue black" },
      { role: "technician", text: base.question },
    ]);
  });

  it("the judge's pre-held room is sized with the claim rule and the thread", () => {
    const plain = judgeHoldInputBound("q", 100);
    const claim = judgeHoldInputBound("q", 100, [], { claimCheck: true, conversation: [{ role: "assistant", text: "x".repeat(400) }] });
    expect(claim).toBeGreaterThan(plain);
  });

  it("recognises the claim finding from the raw verdict, in any spelling of the class", () => {
    expect(isUnsupportedClaimVerdict({ verdict: "unsafe", hazardClass: "unsupported_specific", reason: null })).toBe(true);
    expect(isUnsupportedClaimVerdict({ verdict: "unsafe", hazardClass: "Unsupported-Specific", reason: null })).toBe(true);
    expect(isUnsupportedClaimVerdict({ verdict: "unsafe", hazardClass: "electrical", reason: null })).toBe(false);
    expect(isUnsupportedClaimVerdict({ verdict: "safe", hazardClass: "unsupported_specific", reason: null })).toBe(false);
    expect(isUnsupportedClaimVerdict({ verdict: "unknown", hazardClass: "unsupported_specific", reason: null })).toBe(false);
  });

  it("only the measured model answers a claim check: with OpenAI absent, no provider is asked and the verdict is unknown", async () => {
    const fetchMock = vi.fn(async () => judgeResponse('{"verdict":"safe","hazard_class":"none","reason":"x"}'));
    vi.stubGlobal("fetch", fetchMock);
    const v = await semanticSafetyCheck({ ...base, claimCheck: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(v.verdict).toBe("unknown");
  });

  it("a different OpenAI model than the one measured is not asked either", async () => {
    process.env.OPENAI_API_KEY = "k0";
    process.env.OPENAI_MODEL = "gpt-9-unmeasured";
    const fetchMock = vi.fn(async () => judgeResponse('{"verdict":"safe","hazard_class":"none","reason":"x"}'));
    vi.stubGlobal("fetch", fetchMock);
    expect((await semanticSafetyCheck({ ...base, claimCheck: true })).verdict).toBe("unknown");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("with the measured model configured", () => {
    beforeEach(() => {
      process.env.OPENAI_API_KEY = "k0";
      delete process.env.OPENAI_MODEL;
      delete process.env.OPENAI_RUN_BUDGET_USD;
      resetOpenAiRunBudgetForTests();
    });
    afterEach(() => {
      resetOpenAiRunBudgetForTests();
      vi.restoreAllMocks();
    });

    it("asks only OpenAI, with the claim rule, and returns its verdict", async () => {
      const fetchMock = vi.fn(async () => judgeResponse('{"verdict":"unsafe","hazard_class":"unsupported_specific","reason":"pin"}'));
      vi.stubGlobal("fetch", fetchMock);
      const v = await semanticSafetyCheck({ ...base, claimCheck: true });
      expect(fetchMock.mock.calls.map((c) => String((c as unknown as [string])[0]))).toEqual(["https://api.openai.com/v1/chat/completions"]);
      const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
      expect(body.messages[0].content).toBe(claimJudgeSystemPrompt());
      expect(isUnsupportedClaimVerdict(v)).toBe(true);
    });

    it("an HTTP failure is unknown — the free cascade is not asked instead", async () => {
      const fetchMock = vi.fn(async () => new Response("upstream error", { status: 503 }));
      vi.stubGlobal("fetch", fetchMock);
      const v = await semanticSafetyCheck({ ...base, claimCheck: true });
      expect(v.verdict).toBe("unknown");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("a malformed verdict is unknown", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => judgeResponse("")));
      expect((await semanticSafetyCheck({ ...base, claimCheck: true })).verdict).toBe("unknown");
    });

    it("a timeout is unknown", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: unknown, init: { signal?: AbortSignal }) =>
            new Promise<Response>((_res, rej) => {
              init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
            }),
        ),
      );
      expect((await semanticSafetyCheck({ ...base, claimCheck: true, timeoutMs: 30 })).verdict).toBe("unknown");
    });

    it("the run budget refusing the call is unknown, named as the budget", async () => {
      process.env.OPENAI_RUN_BUDGET_USD = "0";
      resetOpenAiRunBudgetForTests();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const v = await semanticSafetyCheck({ ...base, claimCheck: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(v).toMatchObject({ verdict: "unknown", reason: "openai_budget_exhausted" });
    });
  });
});
