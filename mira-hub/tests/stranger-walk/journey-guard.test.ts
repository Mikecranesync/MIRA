import type { BrowserContext, Page, Request, Route } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { admitPaidTurn, chatDispatchGuard, cv101SpendProofProblem, reconcilePaidTurn, recoverSetupTenant, requireDeployedPricing, settlementOf, withReadOnlyChatReload } from "./journey-guard";
import fx from "./fixtures-accounting.json";
import { BudgetMeter, pricesFromEnv, type RuntimeIdentity } from "./staging";

const SERVED_SSE = fx.served.sse;
const servedLedger = (traceId: string) => ({
  traceId, rows: [], verdict: { ok: true, kind: "served", answerUsd: 0.01, jevInputTokens: 0 } as const,
});
const start: RuntimeIdentity = { gitSha: "a6e27e244", builtAt: "2026-11-22T13:01:24Z", deploymentGeneration: "gen-1", fingerprintHash: "fp-1" };

describe("withReadOnlyChatReload", () => {
  const registration = {
    dispose: vi.fn().mockResolvedValue(undefined),
    [Symbol.asyncDispose]: vi.fn().mockResolvedValue(undefined),
  };

  it("allows saved-answer reads and fails if the page tries to resend a question", async () => {
    const page = {
      route: vi.fn<Page["route"]>().mockResolvedValue(registration),
      unroute: vi.fn<Page["unroute"]>().mockResolvedValue(undefined),
    };
    const abort = vi.fn().mockResolvedValue(undefined);
    const fallback = vi.fn().mockResolvedValue(undefined);
    await expect(withReadOnlyChatReload(page, async () => {
      const [matches, handle] = page.route.mock.calls[0];
      expect(matches).toEqual(expect.any(Function));
      if (typeof matches !== "function") throw new Error("expected a URL predicate");
      expect(matches(new URL("https://staging.example/api/equipment-notebooks/test/chat/?thread=1"))).toBe(true);
      expect(matches(new URL("https://staging.example/api/namespace/files/test/"))).toBe(false);
      for (const method of ["GET", "POST"]) {
        const request = { method: () => method } as Request;
        await handle({ request: () => request, abort, fallback } as unknown as Route, request);
      }
      return "viewer rendered";
    })).rejects.toThrow("Reload attempted to resend a saved question");

    expect(fallback).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(page.unroute).toHaveBeenCalledWith(...page.route.mock.calls[0].slice(0, 2));
  });

  it("returns reload evidence and clears its interceptor on success or capture failure", async () => {
    const page = {
      route: vi.fn<Page["route"]>().mockResolvedValue(registration),
      unroute: vi.fn<Page["unroute"]>().mockResolvedValue(undefined),
    };
    await expect(withReadOnlyChatReload(page, async () => "same saved answer")).resolves.toBe("same saved answer");
    await expect(withReadOnlyChatReload(page, async () => {
      throw new Error("saved answer missing");
    })).rejects.toThrow("saved answer missing");
    expect(page.unroute).toHaveBeenCalledTimes(2);
  });
});

describe("admitPaidTurn", () => {
  it("books a turn when staging is unchanged and the budget allows it", () => {
    const m = new BudgetMeter(1, 0.1);
    admitPaidTurn(m, start, { ...start }, "S5");
    expect(m.turns).toBe(1);
    expect(m.booked).toBeCloseTo(0.1);
  });

  it("refuses, books nothing and halts later turns when staging redeployed", () => {
    const m = new BudgetMeter(1, 0.1);
    expect(() => admitPaidTurn(m, start, { ...start, gitSha: "bce2d3548" }, "S5b")).toThrow(/refused before dispatch: .*gitSha/);
    expect(m.turns).toBe(0);
    // the control: an unchanged identity on the next turn is still refused, because the run is halted
    expect(() => admitPaidTurn(m, start, { ...start }, "S6")).toThrow(/budget stop: S5b/);
    expect(m.turns).toBe(0);
  });

  it("refuses when staging's identity cannot be read", () => {
    const m = new BudgetMeter(1, 0.1);
    expect(() => admitPaidTurn(m, start, null, "S5")).toThrow(/refused before dispatch: runtime identity unreadable/);
    expect(m.turns).toBe(0);
  });

  it("refuses a turn whose worst case would cross the cap", () => {
    const m = new BudgetMeter(0.5, 0.2);
    admitPaidTurn(m, start, start, "S5");
    reconcilePaidTurn(m, "S5", SERVED_SSE, servedLedger("S5-trace"));
    admitPaidTurn(m, start, start, "S5b");
    reconcilePaidTurn(m, "S5b", SERVED_SSE, servedLedger("S5b-trace"));
    expect(() => admitPaidTurn(m, start, start, "S6")).toThrow(/next turn's worst case would cross the run cap/);
    expect(m.turns).toBe(2);
    expect(m.booked).toBeCloseTo(0.4);
  });
});

describe("settlementOf", () => {
  it.each(["changed gitSha", "changed deploymentGeneration", "end identity unreadable"])(
    "keeps the full reservation after an otherwise reconciled run when the final identity reports %s",
    (drift) => {
      const meter = new BudgetMeter(0.5, 0.1);
      meter.book();
      expect(settlementOf(meter, 0.5)).toMatchObject({ settle: true });
      expect(settlementOf(meter, 0.5, drift)).toEqual({ settle: false, note: expect.stringContaining(drift) });
      expect(settlementOf(meter, 0.5, drift).note).toContain("$0.50");
    },
  );
  it("settles a bounded run at what it booked", () => {
    const m = new BudgetMeter(1, 0.1);
    admitPaidTurn(m, start, start, "S5");
    reconcilePaidTurn(m, "S5", SERVED_SSE, servedLedger("S5-trace"));
    expect(settlementOf(m, 1)).toMatchObject({ settle: true });
  });
  it("keeps the whole reservation once the meter lost its bound", () => {
    const m = new BudgetMeter(1, 0.1);
    admitPaidTurn(m, start, start, "S5");
    reconcilePaidTurn(m, "S5", SERVED_SSE, servedLedger("S5-trace"));
    m.halt("S5", "served turn with tokens above the booked bound");
    const s = settlementOf(m, 1);
    expect(s.settle).toBe(false);
    expect(s.note).toMatch(/full \$1\.00 reservation stays counted/);
  });
});

describe("recoverSetupTenant", () => {
  it("returns the tenant the token's own receipt names", async () => {
    expect(await recoverSetupTenant(async () => "t-1")).toEqual({ tenantId: "t-1", error: null });
  });
  it("reports no tenant, without error, when the token created none", async () => {
    expect(await recoverSetupTenant(async () => null)).toEqual({ tenantId: null, error: null });
  });
  it("retries a failed read before giving up", async () => {
    let n = 0;
    expect(await recoverSetupTenant(async () => { if (++n < 3) throw new Error("conn reset"); return "t-2"; })).toEqual({ tenantId: "t-2", error: null });
  });
  it("never reads an unreadable receipt as 'no account'", async () => {
    const r = await recoverSetupTenant(async () => { throw new Error("db down"); });
    expect(r.tenantId).toBeNull();
    expect(r.error).toMatch(/unreadable after 3 attempts \(db down\); token kept/);
  });
});

describe("unreconciled paid turn", () => {
  it("a turn sent but never reconciled (cancelled, or its step threw) blocks later turns and keeps the reservation", () => {
    const m = new BudgetMeter(1, 0.1);
    admitPaidTurn(m, start, start, "S5");
    expect(() => admitPaidTurn(m, start, start, "S5b")).toThrow(/paid turn S5 was never reconciled/);
    expect(m.turns).toBe(1);
    const s = settlementOf(m, 1);
    expect(s.settle).toBe(false);
    expect(s.note).toMatch(/paid turn S5 was sent but never reconciled/);
  });
  it("control: once reconciled, the next turn is admitted and the run settles", () => {
    const m = new BudgetMeter(1, 0.1);
    admitPaidTurn(m, start, start, "S5");
    reconcilePaidTurn(m, "S5", SERVED_SSE, servedLedger("S5-trace"));
    admitPaidTurn(m, start, start, "S5b");
    reconcilePaidTurn(m, "S5b", SERVED_SSE, servedLedger("S5b-trace"));
    expect(settlementOf(m, 1)).toMatchObject({ settle: true });
  });
});

describe("frozen CV-101 usage reconciliation", () => {
  it.each([[1450, true], [4001, false], [null, false]])(
    "accounts for aggregate draft and redraft output %s", (tokens, admitted) => {
      const meter = new BudgetMeter(1.15, 0.191666, 4000);
      const usage = SERVED_SSE.replace('"outputTokens":155', `"outputTokens":${tokens}`);
      admitPaidTurn(meter, start, start, "S5");
      reconcilePaidTurn(meter, "S5", usage, servedLedger("redraft-trace"));
      if (admitted) {
        expect(() => admitPaidTurn(meter, start, start, "S9")).not.toThrow();
      } else {
        expect(() => admitPaidTurn(meter, start, start, "S9")).toThrow(/budget stop/);
      }
    },
  );
});

describe("requireDeployedPricing", () => {
  // The shape accounting.test.ts uses for a fingerprint booked at or above every lane's price.
  const fp = { hash: "a".repeat(16), summary: {
    canonicalSeam: true, maxOutputTokens: 4000, notebookMaxOutputTokens: 1400,
    providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }, { name: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct", pricePerMtok: { input: 0.2, output: 0.52 } }],
    optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: false }, safetyJudge: { enabled: true, maxOutputTokens: 200, providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }] } },
  } };
  const prices = pricesFromEnv({});
  it("refuses a paid run when staging serves no fingerprint", () => {
    expect(() => requireDeployedPricing(undefined, prices)).toThrow(/serves none.*refusing to spend/);
    expect(() => requireDeployedPricing(null, prices)).toThrow(/serves none.*refusing to spend/);
  });
  it.each([undefined, 0, -5, 1.5, 1401])("refuses notebook output ceiling %s before spend", (cap) => {
    expect(() => requireDeployedPricing({ ...fp, summary: { ...fp.summary, notebookMaxOutputTokens: cap } }, prices)).toThrow(/notebook answer cap.*refusing to spend/);
  });

  it("refuses an unreported safety judge lane", () => {
    const optionalMetered = { ...fp.summary.optionalMetered, safetyJudge: undefined };
    expect(() => requireDeployedPricing({ ...fp, summary: { ...fp.summary, optionalMetered } }, prices)).toThrow(/safety judge.*refusing to spend/);
  });

  it("refuses an enabled and unbooked question-judge lane", () => {
    const optionalMetered = { ...fp.summary.optionalMetered, questionJudge: { enabled: true, maxOutputTokens: 64 } };
    expect(() => requireDeployedPricing({ ...fp, summary: { ...fp.summary, optionalMetered } }, prices)).toThrow(/questionJudge.*refusing to spend/);
  });

  it("accepts explicitly disabled safety and question judges without requiring their prices", () => {
    const optionalMetered = { ...fp.summary.optionalMetered, safetyJudge: { enabled: false }, questionJudge: { enabled: false } };
    expect(requireDeployedPricing({ ...fp, summary: { ...fp.summary, optionalMetered } }, prices)).toBe(fp.hash);
  });

  it.each(["jevShadow", "jevDecision"] as const)("refuses an unreported %s flag", (flag) => {
    const optionalMetered = { ...fp.summary.optionalMetered, [flag]: undefined };
    expect(() => requireDeployedPricing({ ...fp, summary: { ...fp.summary, optionalMetered } }, prices)).toThrow(new RegExp(flag + ".*refusing to spend"));
  });

  it("control: a fingerprint booked at or above every lane's price passes, and its hash is returned", () => {
    expect(requireDeployedPricing(fp, prices)).toBe("a".repeat(16));
  });
});

describe("CV-101 frozen spend closeout", () => {
  const browserMeter = { turns: 3, booked: 0.2875, reconciledAnswerUsd: 0, jevInputTokens: 0 };
  it("accepts an in-bounds booking on the same frozen Hub", () => {
    expect(cv101SpendProofProblem({ cv101AvailableTurns: 5, cv101BookedMicros: 280_001, cv101NoCallViolations: 0 }, browserMeter)).toBeNull();
  });
  it("keeps the reservation when a billed run reports zero Hub bookings", () => {
    const meter = { turns: 8, booked: 1.149996, reconciledAnswerUsd: 0.03, jevInputTokens: 0 };
    const end = { cv101AvailableTurns: 0, cv101BookedMicros: 0, cv101NoCallViolations: 0 };
    expect(cv101SpendProofProblem(end, meter)).toMatch(/below reconciled provider usage/);
    expect(cv101SpendProofProblem({ ...end, cv101BookedMicros: 100_000 }, meter)).toBeNull();
  });

  it("requires the booked ceiling to cover reconciled answer and Jev usage", () => {
    const meter = { turns: 8, booked: 1.149996, reconciledAnswerUsd: 0.02, jevInputTokens: 1_000 };
    const end = { cv101AvailableTurns: 0, cv101BookedMicros: 1, cv101NoCallViolations: 0 };
    expect(cv101SpendProofProblem(end, meter)).toMatch(/below reconciled/);
    expect(cv101SpendProofProblem({ ...end, cv101BookedMicros: 20_041 }, meter)).toMatch(/below reconciled/);
    expect(cv101SpendProofProblem({ ...end, cv101BookedMicros: 20_042 }, meter)).toBeNull();
  });

  it("requires all eight Hub admissions when the browser reports all eight questions", () => {
    const meter = { ...browserMeter, turns: 8, booked: 1.149996 };
    const end = { cv101AvailableTurns: 0, cv101BookedMicros: 1_149_996, cv101NoCallViolations: 0 };
    expect(cv101SpendProofProblem(end, meter)).toBeNull();
    expect(cv101SpendProofProblem({ ...end, cv101AvailableTurns: 1 }, meter)).toMatch(/all eight notebook requests/);
    expect(cv101SpendProofProblem({ ...end, cv101BookedMicros: 1_149_997 }, meter)).toMatch(/exceed the browser booking/);
  });

  it.each([
    { cv101AvailableTurns: 5, cv101NoCallViolations: 0 },
    { cv101AvailableTurns: 5, cv101BookedMicros: -1, cv101NoCallViolations: 0 },
    { cv101AvailableTurns: 5, cv101BookedMicros: 287_501, cv101NoCallViolations: 0 },
    { cv101AvailableTurns: 4, cv101BookedMicros: 200_000, cv101NoCallViolations: 0 },
    { cv101AvailableTurns: 5, cv101BookedMicros: 280_001, cv101NoCallViolations: 1 },
  ])("keeps the campaign booking if the Hub receipt cannot back it (%j)", (end) => {
    expect(cv101SpendProofProblem(end, browserMeter)).toMatch(/frozen CV-101 spend/);
  });
});

describe("CV-101 browser chat dispatch", () => {
  const base = "https://staging.example";
  const target = base + "/api/equipment-notebooks/fixture/chat/";
  const page = {} as Page;
  const otherPage = {} as Page;
  const question = "Confirm this fixture question.";

  async function setup(paid = true) {
    const meter = new BudgetMeter(0.50, 0.06);
    const guard = chatDispatchGuard(meter, base, paid);
    const routeContext = { route: vi.fn<BrowserContext["route"]>() };
    await guard.install(routeContext);
    const [matches, handler] = routeContext.route.mock.calls[0];
    expect(typeof matches === "function" && matches(new URL(target))).toBe(true);
    const attempt = async ({ url = target, from = page, method = "POST", message = question } = {}) => {
      const abort = vi.fn().mockResolvedValue(undefined);
      const fallback = vi.fn().mockResolvedValue(undefined);
      const request = { url: () => url, method: () => method, frame: () => ({ page: () => from }), postDataJSON: () => ({ message }) } as Request;
      await handler({ request: () => request, abort, fallback } as unknown as Route, request);
      return { passed: fallback.mock.calls.length === 1, blocked: abort.mock.calls.length === 1 };
    };
    return { meter, guard, attempt };
  }

  it("allows exactly one matching POST for a booking and blocks a duplicate", async () => {
    const { meter, guard, attempt } = await setup();
    admitPaidTurn(meter, start, start, "S5");
    guard.arm("S5", page, question);
    expect(await attempt({ method: "GET" })).toEqual({ passed: true, blocked: false });
    expect(await attempt()).toEqual({ passed: true, blocked: false });
    expect(await attempt()).toEqual({ passed: false, blocked: true });
    expect(guard.blocked).toBe(1);
    expect(meter.turns).toBe(1);
    expect(settlementOf(meter, 0.50).settle).toBe(false);
  });

  it("sends the frozen generation and its proof with only the booked POST and preserves its other headers", async () => {
    const meter = new BudgetMeter(1.15, 0.14375);
    const guard = chatDispatchGuard(meter, base, true, { generation: "frozen-stage", proof: "fixture-proof" });
    const ctx = { route: vi.fn<BrowserContext["route"]>() };
    await guard.install(ctx);
    admitPaidTurn(meter, start, start, "S5");
    guard.arm("S5", page, question);
    const request = {
      url: () => target, method: () => "POST", frame: () => ({ page: () => page }),
      postDataJSON: () => ({ message: question }),
      allHeaders: async () => ({ "content-type": "application/json", "x-client-request-id": "fixture-request" }),
    } as unknown as Request;
    const fallback = vi.fn().mockResolvedValue(undefined);
    const abort = vi.fn().mockResolvedValue(undefined);
    await ctx.route.mock.calls[0][1]({ request: () => request, fallback, abort } as unknown as Route, request);
    expect(abort).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledExactlyOnceWith({
      url: `${base}/api/equipment-notebooks/fixture/cv101-funded/chat/`,
      headers: { "content-type": "application/json", "x-client-request-id": "fixture-request", "x-mira-cv101-generation": "frozen-stage", "x-mira-cv101-spend-proof": "fixture-proof" },
    });
  });

  it.each([false, true])("uses only the funded route after admission when rollback=%s", async (rolledBack) => {
    const meter = new BudgetMeter(1.15, 0.191666);
    const guard = chatDispatchGuard(meter, base, true, { generation: start.deploymentGeneration!, proof: "fixture-proof" });
    const ctx = { route: vi.fn<BrowserContext["route"]>() };
    await guard.install(ctx);
    admitPaidTurn(meter, start, start, "S5");
    guard.arm("S5", page, question);

    const unmeteredProvider = vi.fn();
    const meteredProvider = vi.fn();
    const request = {
      url: () => target, method: () => "POST", frame: () => ({ page: () => page }),
      postDataJSON: () => ({ message: question }), allHeaders: async () => ({}),
    } as unknown as Request;
    const fallback: Route["fallback"] = async (options) => {
      const path = new URL(options?.url ?? request.url()).pathname;
      if (rolledBack && path === "/api/equipment-notebooks/fixture/chat/") unmeteredProvider();
      if (!rolledBack && path === "/api/equipment-notebooks/fixture/cv101-funded/chat/" &&
        options?.headers?.["x-mira-cv101-generation"] === start.deploymentGeneration) meteredProvider();
    };
    const abort = vi.fn().mockResolvedValue(undefined);
    await ctx.route.mock.calls[0][1]({ request: () => request, fallback, abort } as unknown as Route, request);
    expect(abort).not.toHaveBeenCalled();
    expect(unmeteredProvider).not.toHaveBeenCalled();
    expect(meteredProvider).toHaveBeenCalledTimes(rolledBack ? 0 : 1);
  });

  it("allows the same question on a second, independently booked step", async () => {
    const { meter, guard, attempt } = await setup();
    for (const stepId of ["S5", "S9"]) {
      admitPaidTurn(meter, start, start, stepId);
      guard.arm(stepId, page, question);
      expect(await attempt()).toEqual({ passed: true, blocked: false });
      reconcilePaidTurn(meter, stepId, SERVED_SSE, servedLedger(stepId));
    }
    expect(meter.turns).toBe(2);
    expect(guard.blocked).toBe(0);
  });

  it("refuses an unbooked dispatch and will not arm without an open booking", async () => {
    const { meter, guard, attempt } = await setup();
    expect(() => guard.arm("S5", page, question)).toThrow(/booking/);
    expect(await attempt()).toEqual({ passed: false, blocked: true });
    expect(meter.turns).toBe(0);
    expect(() => admitPaidTurn(meter, start, start, "S5")).toThrow(/budget stop/);
  });

  it.each([
    ["different origin", { url: "https://different.example/api/equipment-notebooks/fixture/chat/" }],
    ["different route", { url: base + "/api/legacy/chat/" }],
    ["different tab", { from: otherPage }],
    ["different question", { message: "Unexpected retry" }],
  ])("blocks a POST from a %s while one booking is armed", async (_label, adjustment) => {
    const { meter, guard, attempt } = await setup();
    admitPaidTurn(meter, start, start, "S5");
    guard.arm("S5", page, question);
    expect(await attempt(adjustment)).toEqual({ passed: false, blocked: true });
    expect(await attempt()).toEqual({ passed: false, blocked: true });
    expect(guard.blocked).toBe(2);
  });

  it("continues protecting the context created by S11 and blocks every chat POST in dry mode", async () => {
    const { guard, attempt } = await setup(false);
    expect(await attempt()).toEqual({ passed: false, blocked: true });
    expect(await attempt({ method: "GET" })).toEqual({ passed: true, blocked: false });
    const restarted = { route: vi.fn<BrowserContext["route"]>() };
    await guard.install(restarted);
    expect(restarted.route).toHaveBeenCalledOnce();
  });
});
