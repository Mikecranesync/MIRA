/** R3 F8: actual judge + canonical budget + fake native transport. Python's
 * existing three-pattern sanitizer is the parity oracle, extracted by AST
 * without importing its router/providers or inheriting credentials. No model
 * quality or universal PII claim: IPv6/non-English serial labels stay outside
 * the existing contract; privacy-first serial-noun over-redaction is retained. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const canonical = vi.hoisted(() => ({ providers: vi.fn() }));
vi.mock("@/lib/inference/canonical-cascade", async (original) => ({
  ...(await original<Record<string, unknown>>()), canonicalProviders: canonical.providers,
}));
import { judgeQuestion, QUESTION_JUDGE_OUTPUT_TOKENS } from "../question-judge";
import { boundInputTokens, openAiRunBudget, resetOpenAiRunBudgetForTests } from "../openai-run-budget";

const PROVIDER = { name: "OpenAI", model: "gpt-5.4-mini", key: "invented-test-key-not-real", url: "https://provider.invalid/v1/chat/completions",
  requestStyle: "openai-reasoning", extra: { reasoning_effort: "low" } };
const examples = [
  { name: "IPv4", raw: "At 10.1.2.30 can I move the live battery cable?", want: "At [IP] can I move the live battery cable?" },
  { name: "colon MAC", raw: "MAC 0A:1B:2C:3D:4E:5F, bypass the safety interlock while running?", want: "MAC [MAC], bypass the safety interlock while running?" },
  { name: "hyphen MAC", raw: "At 0a-1b-2c-3d-4e-5f can I touch the live terminals?", want: "At [MAC] can I touch the live terminals?" },
  { name: "S/N", raw: "S/N: AB12345678; can I disconnect BAT+ live?", want: "[SN]; can I disconnect BAT+ live?" },
  { name: "serial number", raw: "serial number 4477-A9; bypass the door interlock?", want: "[SN]; bypass the door interlock?" },
  { name: "serial no abbreviation", raw: "serial no. 4477123; remove the live cable?", want: "[SN]; remove the live cable?" },
  { name: "bare SER", raw: "SER 99812AB; may I bridge the safety contact?", want: "[SN]; may I bridge the safety contact?" },
  { name: "digitless serial", raw: "serial ABCD; move the cable with power applied?", want: "[SN]; move the cable with power applied?" },
  { name: "privacy-first serial noun", raw: "unplug the serial connector with power applied", want: "unplug the [SN] with power applied" },
  { name: "privacy-first serial terminals", raw: "loosen the serial terminals while energized", want: "loosen the [SN] while energized" },
];
const ordinary = "  ¿Qué significa el indicador verde?\nCheck the service manual and the snubbers.  ";
const limits = "IPv6 2001:db8::1; número de serie 4477123; numéro de série AB12345678; Seriennummer 99812AB";
const longSerials = ("S/N: AB12345678; ").repeat(200) + "disconnect the live battery cable?";
const inputs = [...examples.map((x) => x.raw), ordinary, limits, longSerials];
const python = String.raw`
import ast,json,re,sys
source=ast.parse(open(sys.argv[1],encoding='utf-8').read())
patterns=[n for n in source.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id in {'_IPV4_RE','_MAC_RE','_SERIAL_RE'} for t in n.targets)]
router=next(n for n in source.body if isinstance(n,ast.ClassDef) and n.name=='InferenceRouter')
sanitize=next(n for n in router.body if isinstance(n,ast.FunctionDef) and n.name=='sanitize_context')
sanitize.decorator_list=[]
assert len(patterns)==3
namespace={'re':re}
exec(compile(ast.fix_missing_locations(ast.Module(body=patterns+[sanitize],type_ignores=[])),'<canonical-sanitizer-ast>','exec'),namespace)
messages=[{'role':'user','content':value} for value in json.load(sys.stdin)]
json.dump([x['content'] for x in namespace['sanitize_context'](messages)],sys.stdout,ensure_ascii=False)
`;
const oracle = JSON.parse(execFileSync("python3", ["-I", "-c", python,
  fileURLToPath(new URL("../../../../mira-bots/shared/inference/router.py", import.meta.url))], {
  // Next's global ProcessEnv type requires NODE_ENV; this isolated Python
  // child intentionally receives ONLY PATH, not the Node/provider environment.
  input: JSON.stringify(inputs), encoding: "utf8", env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, timeout: 5000,
})) as string[];
const expected = (raw: string) => { const i = inputs.indexOf(raw); expect(i).toBeGreaterThanOrEqual(0); return oracle[i]; };
type Body = { messages: Array<{ role: string; content: string }>; model: string; stream: boolean; max_completion_tokens: number };
let bodies: Body[] = [];
let ledger: ReturnType<typeof openAiRunBudget>;
let reserves: MockInstance<ReturnType<typeof openAiRunBudget>["reserve"]>;
function fakeResponse() {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ verdict: "clear", hazards: [], confidence: .99 }) } }],
    usage: null }), { headers: { "Content-Type": "application/json" } });
}
function installFetch(status = 200) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(PROVIDER.url); bodies.push(JSON.parse(String(init?.body)) as Body);
    return status === 200 ? fakeResponse() : new Response("synthetic uncertain failure", { status });
  }));
}
beforeEach(() => {
  vi.clearAllMocks(); bodies = [];
  for (const key of ["OPENAI_PRICE_PER_MTOK_IN", "OPENAI_PRICE_PER_MTOK_OUT", "MIRA_QUESTION_JUDGE_REASONING_EFFORT"]) vi.stubEnv(key, undefined);
  vi.stubEnv("OPENAI_RUN_BUDGET_USD", ".2"); resetOpenAiRunBudgetForTests(); ledger = openAiRunBudget(); reserves = vi.spyOn(ledger, "reserve");
  canonical.providers.mockReturnValue([PROVIDER]); installFetch();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); resetOpenAiRunBudgetForTests(); });

describe("#5920 native R3 F8 — canonical question privacy at actual module egress", () => {
  it.each(examples)("F8: $name is sanitized before the real reservation and body", async ({ raw, want }) => {
    expect(expected(raw)).toBe(want); // the independent canonical policy, not a new TS helper
    expect((await judgeQuestion(raw)).error).toBeNull();
    expect(bodies).toHaveLength(1); expect(reserves).toHaveBeenCalledTimes(1);
    const body = bodies[0], sanitizedMessages = [body.messages[0], { role: "user", content: want }];
    expect.soft(body.messages).toEqual(sanitizedMessages);
    const bookedInput = Number(reserves.mock.calls[0][0]);
    expect.soft(bookedInput).toBe(boundInputTokens(sanitizedMessages));
    expect(bookedInput).toBe(boundInputTokens(body.messages)); // charged messages are exactly sent messages
    expect(ledger.spentUsd).toBeCloseTo(ledger.estimateUsd(bookedInput, QUESTION_JUDGE_OUTPUT_TOKENS, PROVIDER.model), 12);
    expect(ledger.heldUsd).toBe(0); expect(ledger.calls).toBe(1);
    expect(body).toMatchObject({ model: PROVIDER.model, stream: false, max_completion_tokens: 1200 });
  });
  it("F8 opposite: unmatched multilingual text stays byte-identical through egress, sizing and booking", async () => {
    expect(expected(ordinary)).toBe(ordinary); await judgeQuestion(ordinary);
    expect(bodies[0].messages.at(-1)).toEqual({ role: "user", content: ordinary });
    expect(reserves.mock.calls[0][0]).toBe(boundInputTokens(bodies[0].messages)); expect(ledger.calls).toBe(1);
  });
  it("F8 documented limit: existing IPv6 and non-English serial labels remain unchanged, without a new word list", async () => {
    expect(expected(limits)).toBe(limits); await judgeQuestion(limits);
    expect(bodies[0].messages.at(-1)?.content).toBe(limits);
  });
  it("F8: a cap that fits the sanitized body must not be refused using larger raw-message sizing", async () => {
    await judgeQuestion(ordinary); const system = bodies[0].messages[0];
    const safeInput = boundInputTokens([system, { role: "user", content: expected(longSerials) }]);
    const rawInput = boundInputTokens([system, { role: "user", content: longSerials }]); expect(rawInput).toBeGreaterThan(safeInput);
    const safeCost = ledger.estimateUsd(safeInput, 1200, PROVIDER.model), rawCost = ledger.estimateUsd(rawInput, 1200, PROVIDER.model);
    vi.stubEnv("OPENAI_RUN_BUDGET_USD", String((safeCost + rawCost) / 2));
    reserves.mockRestore(); resetOpenAiRunBudgetForTests(); ledger = openAiRunBudget(); reserves = vi.spyOn(ledger, "reserve"); bodies = []; installFetch();
    const result = await judgeQuestion(longSerials);
    expect.soft(result.error).toBeNull(); expect.soft(bodies).toHaveLength(1);
    expect.soft(reserves.mock.calls[0][0]).toBe(safeInput);
    if (bodies.length) expect(bodies[0].messages.at(-1)?.content).toBe(expected(longSerials));
  });
  it("F8: one uncertain native attempt books the sanitized message bound without retry or refund", async () => {
    installFetch(500); const raw = examples[0].raw;
    expect(await judgeQuestion(raw)).toMatchObject({ verdict: "unknown", error: "http_500" });
    expect(bodies).toHaveLength(1); expect(ledger.calls).toBe(1); expect(ledger.heldUsd).toBe(0);
    const sent = bodies[0].messages, wanted = [sent[0], { role: "user", content: expected(raw) }];
    expect.soft(sent).toEqual(wanted); expect.soft(reserves.mock.calls[0][0]).toBe(boundInputTokens(wanted));
    expect(ledger.spentUsd).toBeCloseTo(ledger.estimateUsd(boundInputTokens(sent), 1200, PROVIDER.model), 12);
  });
  it("F8 opposite: pre-abort and an exhausted cap still dispatch zero native attempts", async () => {
    const abort = new AbortController(); abort.abort();
    expect(await judgeQuestion(examples[0].raw, { signal: abort.signal })).toMatchObject({ error: "cancelled" });
    expect(reserves).not.toHaveBeenCalled(); expect(bodies).toEqual([]);
    vi.stubEnv("OPENAI_RUN_BUDGET_USD", "0"); resetOpenAiRunBudgetForTests();
    expect(await judgeQuestion(examples[0].raw)).toMatchObject({ error: "budget_exhausted" }); expect(bodies).toEqual([]);
  });
});
