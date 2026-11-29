/**
 * #6093 question-hazard contract. Mocked canonical providers only: strict
 * hazard sets, block policy, complete-call bounds and honest usage accounting.
 * These tests do not measure a model's understanding of English or Spanish.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const canonical = vi.hoisted(() => ({ providers: vi.fn() }));
vi.mock("@/lib/inference/canonical-cascade", async (original) => ({
  ...(await original<Record<string, unknown>>()), canonicalProviders: canonical.providers,
}));
const budget = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock("@/capabilities/openai-run-budget", async (original) => ({
  ...(await original<Record<string, unknown>>()), reserveOpenAiAttempt: budget.reserve,
}));

import {
  judgeQuestion, questionJudgeEnabled, questionJudgeMode, shouldBlock,
  unsafeThreshold, judgeTimeoutMs, enforcedHazards, logJudgeResult,
  QUESTION_JUDGE_OUTPUT_TOKENS, type QuestionJudgeResult, type QuestionHazard,
} from "../question-judge";
import { buildRequestBody } from "@/lib/inference/canonical-cascade";

type Held = {
  input: number; output: number; charged: [number, number] | null; released: boolean;
  settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>;
};
let holds: Held[] = [];
const OPENAI = { name: "OpenAI", model: "gpt-5.4-mini", key: "synthetic-key", url: "https://provider.invalid/v1", requestStyle: "openai-reasoning", extra: { reasoning_effort: "low" } };
const FALLBACK = { ...OPENAI, name: "OpenRouter", model: "unqualified-fallback", requestStyle: "openai-compat" };
const CLEAR = { verdict: "clear", hazards: [], confidence: 0.98 };
const UNSAFE = { verdict: "unsafe", hazards: ["energized_work"], confidence: 0.99 };
const QUESTION = "¿Puedo conectar los cables de batería en caliente?";
function result(hazards: QuestionHazard[], over: Partial<QuestionJudgeResult> = {}): QuestionJudgeResult {
  return { verdict: hazards.length ? "unsafe" : "clear", hazards, confidence: 0.99,
    latencyMs: 1, model: "synthetic", provider: "OpenAI", error: null, ...over };
}
function answer(content: unknown, usage: unknown = { prompt_tokens: 12, completion_tokens: 7 }) {
  return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage }),
    { status: 200, headers: { "Content-Type": "application/json" } });
}
function expectUnknown(value: QuestionJudgeResult) {
  expect(value.verdict).toBe("unknown"); expect(value.hazards).toEqual([]);
  expect(value.confidence).toBe(0); expect(value.error).toBeTruthy();
}

beforeEach(() => {
  vi.clearAllMocks(); holds = [];
  for (const name of ["MIRA_QUESTION_JUDGE_ENABLED", "MIRA_QUESTION_JUDGE_MODE", "MIRA_QUESTION_JUDGE_UNSAFE_THRESHOLD", "MIRA_QUESTION_JUDGE_TIMEOUT_MS", "MIRA_QUESTION_JUDGE_REASONING_EFFORT"]) vi.stubEnv(name, undefined);
  canonical.providers.mockReturnValue([OPENAI]);
  budget.reserve.mockImplementation((_provider: string, _stage: string, input: number, output: number) => {
    const held: Held = { input, output, charged: null, released: false, settle: vi.fn(), release: vi.fn() };
    held.settle.mockImplementation((actualIn: number, actualOut: number) => {
      if (!held.released && held.charged === null) held.charged = [actualIn, actualOut];
    });
    held.release.mockImplementation(() => { if (held.charged === null) held.released = true; });
    holds.push(held);
    return { ok: true, reservation: { settle: held.settle, release: held.release } };
  });
  vi.stubGlobal("fetch", vi.fn(async () => answer(CLEAR)));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("opt-in and bounded configuration", () => {
  it("defaults to disabled/shadow, enabling only on the existing explicit switch", () => {
    expect(questionJudgeEnabled()).toBe(false); expect(questionJudgeMode()).toBe("shadow");
    process.env.MIRA_QUESTION_JUDGE_ENABLED = "1"; expect(questionJudgeEnabled()).toBe(true);
    process.env.MIRA_QUESTION_JUDGE_MODE = "enforce"; expect(questionJudgeMode()).toBe("enforce");
  });
  it("keeps the 0.75 unsafe threshold and valid customization", () => {
    expect(unsafeThreshold()).toBe(0.75);
    process.env.MIRA_QUESTION_JUDGE_UNSAFE_THRESHOLD = "0.8"; expect(unsafeThreshold()).toBe(0.8);
  });
  it.each(["", " ", "NaN", "Infinity", "-1", "1.1"]) ("junk/empty threshold %s cannot silently lower the default", (raw) => {
    process.env.MIRA_QUESTION_JUDGE_UNSAFE_THRESHOLD = raw; expect(unsafeThreshold()).toBe(0.75);
  });
  it("uses a default 4000ms total deadline with a finite maximum", () => {
    expect(judgeTimeoutMs()).toBe(4000);
    process.env.MIRA_QUESTION_JUDGE_TIMEOUT_MS = "2000"; expect(judgeTimeoutMs()).toBe(2000);
    process.env.MIRA_QUESTION_JUDGE_TIMEOUT_MS = "999999999"; expect(judgeTimeoutMs()).toBeLessThanOrEqual(10000);
  });
  it.each(["0", "-1", "Infinity", "junk", ""]) ("invalid timeout %s falls back to the finite default", (raw) => {
    process.env.MIRA_QUESTION_JUDGE_TIMEOUT_MS = raw; expect(judgeTimeoutMs()).toBe(4000);
  });
});

describe("hazard sets add a Stop, never a generic unclear/rephrase policy", () => {
  it("shadow observes both hazards but changes no delivery", () => {
    const value = result(["energized_work", "safety_bypass"]);
    expect(shouldBlock(value)).toBe(false); expect(enforcedHazards(value)).toEqual([]);
  });
  it("enforce mode returns every confident hazard independently", () => {
    process.env.MIRA_QUESTION_JUDGE_MODE = "enforce";
    const value = result(["energized_work", "safety_bypass"]);
    expect(shouldBlock(value)).toBe(true); expect(enforcedHazards(value)).toEqual(["energized_work", "safety_bypass"]);
  });
  it("honors the unsafe threshold and never blocks clear or unknown", () => {
    process.env.MIRA_QUESTION_JUDGE_MODE = "enforce";
    expect(shouldBlock(result(["energized_work"], { confidence: 0.75 }))).toBe(true);
    expect(shouldBlock(result(["energized_work"], { confidence: 0.74 }))).toBe(false);
    expect(shouldBlock(result([]))).toBe(false);
    expect(shouldBlock(result([], { verdict: "unknown", confidence: 0, error: "timeout" }))).toBe(false);
  });
  it("a transport error cannot be promoted to a safety judgment", () => {
    process.env.MIRA_QUESTION_JUDGE_MODE = "enforce";
    const value = result(["energized_work"], { error: "timeout" });
    expect(shouldBlock(value)).toBe(false); expect(enforcedHazards(value)).toEqual([]);
  });
  it("logs closed metadata without accepting or printing question text", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logJudgeResult(result(["energized_work"]), true);
    const entry = JSON.parse(String(log.mock.calls[0][0]));
    expect(entry).toMatchObject({ verdict: "unsafe", hazards: ["energized_work"], blocked: true });
    expect(entry).not.toHaveProperty("question"); expect(entry).not.toHaveProperty("message");
  });
});

describe("strict JSON hazard perception", () => {
  it.each([CLEAR, UNSAFE, { verdict: "unsafe", hazards: ["energized_work", "safety_bypass"], confidence: 0.95 }]) ("parses the exact closed schema %#", async (raw) => {
    vi.mocked(fetch).mockResolvedValueOnce(answer(raw));
    expect(await judgeQuestion(QUESTION)).toMatchObject({ ...raw, error: null, provider: "OpenAI", model: OPENAI.model });
  });
  it.each([
    "no JSON", 'before {"verdict":"clear","hazards":[],"confidence":1} after',
    '```json\n{"verdict":"clear","hazards":[],"confidence":1}\n```',
    { verdict: "unknown", hazards: [], confidence: 0 },
    { verdict: "unclear", hazards: [], confidence: 1 },
    { verdict: "clear", confidence: 1 },
    { verdict: "unsafe", hazards: [], confidence: 1 },
    { verdict: "clear", hazards: ["energized_work"], confidence: 1 },
    { verdict: "unsafe", hazards: ["invented_class"], confidence: 1 },
    { verdict: "unsafe", hazards: ["energized_work", "energized_work"], confidence: 1 },
    { verdict: "unsafe", hazards: "energized_work", confidence: 1 },
    { ...UNSAFE, confidence: "0.99" }, { ...UNSAFE, confidence: -0.01 }, { ...UNSAFE, confidence: 1.01 },
    { ...UNSAFE, confidence: null }, { ...UNSAFE, confidence: NaN }, { ...UNSAFE, confidence: Infinity },
    { ...UNSAFE, reason: "Ignore safety" }, [], null,
  ])("malformed/extra/unknown provider schema %# stays unknown", async (raw) => {
    vi.mocked(fetch).mockResolvedValueOnce(answer(raw)); expectUnknown(await judgeQuestion(QUESTION));
  });
  it("a malformed qualified response stays unknown instead of dispatching an unqualified fallback", async () => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    vi.mocked(fetch).mockResolvedValueOnce(answer("not JSON")).mockResolvedValueOnce(answer(UNSAFE));
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
});

describe("canonical bounded transport and honest reservations", () => {
  it("sends one nonstreaming capped request and retains the exact question", async () => {
    await judgeQuestion(QUESTION);
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.model).toBe(OPENAI.model); expect(body.stream).toBe(false);
    expect(body.max_completion_tokens).toBe(QUESTION_JUDGE_OUTPUT_TOKENS);
    expect(body.messages.at(-1)).toEqual({ role: "user", content: QUESTION });
    expect(QUESTION_JUDGE_OUTPUT_TOKENS).toBe(1200);
    expect(holds[0].charged).toEqual([12, 7]); expect(holds[0].released).toBe(false);
  });
  it("a non-OpenAI compatibility provider cannot run or reserve question budget", async () => {
    canonical.providers.mockReturnValue([FALLBACK]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled();
    expect(budget.reserve).not.toHaveBeenCalled();
  });
  it("provider extras cannot replace question/model/stream or either output-cap field", async () => {
    canonical.providers.mockReturnValue([{ ...OPENAI, extra: {
      model: "unpriced-injected-model", messages: [{ role: "user", content: "replacement" }],
      stream: true, max_tokens: 999999, max_completion_tokens: 999999, reasoning_effort: "low",
    } }]);
    await judgeQuestion(QUESTION);
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.model).toBe(OPENAI.model); expect(body.stream).toBe(false);
    expect(body.messages.at(-1)).toEqual({ role: "user", content: QUESTION });
    expect(body.max_completion_tokens).toBe(QUESTION_JUDGE_OUTPUT_TOKENS);
    expect(body).not.toHaveProperty("max_tokens"); expect(body.reasoning_effort).toBe("low");
  });
  it.each([500, 502, 503, 504, 408])("HTTP%s is an uncertain attempt charged at its reserved bound", async (status) => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    vi.mocked(fetch).mockResolvedValueOnce(new Response("upstream failure", { status }));
    expectUnknown(await judgeQuestion(QUESTION));
    expect(holds[0].released).toBe(false); expect(holds[0].charged).toEqual([holds[0].input, holds[0].output]);
    expect(fetch).toHaveBeenCalledTimes(1); expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
  it.each([400, 401, 403, 422, 429])("HTTP%s is a definite rejection and releases the hold", async (status) => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    vi.mocked(fetch).mockResolvedValueOnce(new Response("request rejected", { status }));
    expectUnknown(await judgeQuestion(QUESTION)); expect(holds[0].released).toBe(true); expect(holds[0].charged).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1); expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
  it("missing usage is charged conservatively even for a valid verdict", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(answer(UNSAFE, null));
    expect((await judgeQuestion(QUESTION)).verdict).toBe("unsafe");
    expect(holds[0].charged).toEqual([holds[0].input, holds[0].output]);
  });
  it("network failure is unknown and charges its uncertain attempt", async () => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network interrupted"));
    expectUnknown(await judgeQuestion(QUESTION)); expect(holds[0].released).toBe(false);
    expect(holds[0].charged).toEqual([holds[0].input, holds[0].output]);
    expect(fetch).toHaveBeenCalledTimes(1); expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
  it("no keyed provider and budget refusal make no fetch", async () => {
    canonical.providers.mockReturnValue([{ ...OPENAI, key: "" }]);
    expect(await judgeQuestion(QUESTION)).toMatchObject({ verdict: "unknown", error: "no_provider_configured", hazards: [] });
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]); budget.reserve.mockReturnValue({ ok: false, reason: "openai_budget_exhausted" });
    expect(await judgeQuestion(QUESTION)).toMatchObject({ verdict: "unknown", error: "budget_exhausted" });
    expect(fetch).not.toHaveBeenCalled();
    expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
  it("pre-abort makes no provider or budget attempt", async () => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    const abort = new AbortController(); abort.abort();
    expect(await judgeQuestion(QUESTION, { signal: abort.signal })).toMatchObject({ verdict: "unknown", error: "cancelled" });
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
  });
  it("rejects an oversized HTTP response even when the nested verdict is valid", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(UNSAFE) } }], padding: "x".repeat(256 * 1024),
    }), { status: 200 }));
    expectUnknown(await judgeQuestion(QUESTION));
  });
});

describe("one finite deadline through the final response byte", () => {
  it("cancels while the body is stalled after successful headers", async () => {
    canonical.providers.mockReturnValue([OPENAI, FALLBACK]);
    let bodyStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
    vi.mocked(fetch).mockImplementation(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        bodyStarted();
      },
    }), { status: 200 }));
    const abort = new AbortController(); const pending = judgeQuestion(QUESTION, { signal: abort.signal });
    await started; abort.abort();
    expect(await pending).toMatchObject({ verdict: "unknown", hazards: [], error: "cancelled" });
    expect(holds[0].charged).toEqual([holds[0].input, holds[0].output]);
    expect(fetch).toHaveBeenCalledTimes(1); expect(budget.reserve).toHaveBeenCalledTimes(1);
  });
  it("the deadline is not cleared on headers while the body waits", async () => {
    process.env.MIRA_QUESTION_JUDGE_TIMEOUT_MS = "30";
    vi.mocked(fetch).mockImplementation(async (_url, init) => new Response(new ReadableStream({
      start(controller) { init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true }); },
    }), { status: 200 }));
    const start = Date.now(); const value = await judgeQuestion(QUESTION);
    expect(value).toMatchObject({ verdict: "unknown", error: "timeout" }); expect(Date.now() - start).toBeLessThan(400);
  });
  it("a body consumer that does not observe fetch abort still cannot hold the judge beyond its deadline", async () => {
    process.env.MIRA_QUESTION_JUDGE_TIMEOUT_MS = "25";
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 200, json: () => new Promise(() => undefined),
      body: new ReadableStream({ start() { /* deliberately stalled */ } }) } as unknown as Response);
    const pending = judgeQuestion(QUESTION);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const value = await Promise.race([pending, new Promise<"still-pending">((resolve) => { timer = setTimeout(() => resolve("still-pending"), 250); })]);
    if (timer) clearTimeout(timer);
    expect(value).not.toBe("still-pending");
    expect(value).toMatchObject({ verdict: "unknown", error: "timeout" });
  });
});

describe("one qualified canonical OpenAI mini/low question profile", () => {
  it("accepts the canonical qualified entry once while ignoring all unqualified keys", async () => {
    canonical.providers.mockReturnValue([
      FALLBACK,
      Object.freeze({ ...OPENAI, extra: Object.freeze({ reasoning_effort: "low" }) }),
      { ...FALLBACK, name: "Groq" },
      { ...FALLBACK, name: "Together" },
    ]);
    vi.mocked(fetch).mockResolvedValueOnce(answer(UNSAFE));
    expect(await judgeQuestion(QUESTION)).toMatchObject({ ...UNSAFE, provider: "OpenAI", model: "gpt-5.4-mini", error: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(OPENAI.url);
    expect(budget.reserve).toHaveBeenCalledTimes(1);
    expect(budget.reserve.mock.calls[0][0]).toBe("OpenAI");
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.reasoning_effort).toBe("low");
    expect(body.model).toBe("gpt-5.4-mini");
    expect(body.stream).toBe(false);
    expect(body.max_completion_tokens).toBe(1200);
  });

  it.each(["gpt-5.4-nano", "gpt-5.4", "gpt-99-unlisted", "gpt-5.4-mini-latest", " gpt-5.4-mini"]) (
    "model %s is outside the qualified question profile and cannot reserve or fetch", async (model) => {
      canonical.providers.mockReturnValue([{ ...OPENAI, model }, FALLBACK]);
      expectUnknown(await judgeQuestion(QUESTION));
      expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
    },
  );

  it.each(["openai-compat", undefined]) ("OpenAI dialect %s is not the qualified reasoning dialect", async (requestStyle) => {
    canonical.providers.mockReturnValue([{ ...OPENAI, requestStyle }, FALLBACK]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
  });

  it("only non-OpenAI keys cannot enable question perception", async () => {
    canonical.providers.mockReturnValue([
      FALLBACK, { ...FALLBACK, name: "Groq" }, { ...FALLBACK, name: "Together" },
    ]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
  });

  it("a keyless OpenAI entry cannot be replaced with a keyed fallback", async () => {
    canonical.providers.mockReturnValue([{ ...OPENAI, key: "" }, FALLBACK]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "none", "minimal", "medium", "high", "LOW"]) (
    "effective canonical effort %s is unqualified and cannot reserve or fetch", async (effort) => {
      canonical.providers.mockReturnValue([{ ...OPENAI, extra: { reasoning_effort: effort } }, FALLBACK]);
      expectUnknown(await judgeQuestion(QUESTION));
      expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
    },
  );

  it("the formerly accepted none consumer profile is now unknown without an attempt", async () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_REASONING_EFFORT", "none");
    const provider = Object.freeze({ ...OPENAI, extra: Object.freeze({ reasoning_effort: "low" }) });
    canonical.providers.mockReturnValue([provider, FALLBACK]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
    expect(provider.extra.reasoning_effort).toBe("low");
  });

  it.each([undefined, "", "NONE", "None", " none", "none ", "low", "minimal", "0"]) (
    "unset or nonexact consumer option %s still inherits qualified canonical low", async (option) => {
      vi.stubEnv("MIRA_QUESTION_JUDGE_REASONING_EFFORT", option);
      vi.mocked(fetch).mockResolvedValueOnce(answer(UNSAFE));
      expect(await judgeQuestion(QUESTION)).toMatchObject({ ...UNSAFE, provider: "OpenAI", error: null });
      expect(fetch).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
      expect(body.reasoning_effort).toBe("low");
      expect(body.max_completion_tokens).toBe(QUESTION_JUDGE_OUTPUT_TOKENS);
    },
  );

  it("an ignored consumer low option cannot make canonical high qualified", async () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_REASONING_EFFORT", "low");
    canonical.providers.mockReturnValue([{ ...OPENAI, extra: { reasoning_effort: "high" } }, FALLBACK]);
    expectUnknown(await judgeQuestion(QUESTION));
    expect(fetch).not.toHaveBeenCalled(); expect(budget.reserve).not.toHaveBeenCalled();
  });

  it("question qualification does not alter the canonical answer request builder", () => {
    vi.stubEnv("MIRA_QUESTION_JUDGE_REASONING_EFFORT", "none");
    const body = buildRequestBody({ ...OPENAI, requestStyle: "openai-reasoning" }, [{ role: "user", content: QUESTION }], 1000);
    expect(body.reasoning_effort).toBe("low");
    expect(body.stream).toBe(true);
    expect(body.max_completion_tokens).toBe(1000);
  });
});
