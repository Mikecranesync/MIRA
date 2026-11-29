import type { Page, Request, Route } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { admitPaidTurn, reconcilePaidTurn, recoverSetupTenant, requireDeployedPricing, settlementOf, withReadOnlyChatReload } from "./journey-guard";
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

describe("requireDeployedPricing", () => {
  // The shape accounting.test.ts uses for a fingerprint booked at or above every lane's price.
  const fp = { hash: "a".repeat(16), summary: {
    canonicalSeam: true, maxOutputTokens: 4000,
    providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }, { name: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct", pricePerMtok: { input: 0.2, output: 0.52 } }],
    optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: false } },
  } };
  const prices = pricesFromEnv({});
  it("refuses a paid run when staging serves no fingerprint", () => {
    expect(() => requireDeployedPricing(undefined, prices)).toThrow(/serves none.*refusing to spend/);
    expect(() => requireDeployedPricing(null, prices)).toThrow(/serves none.*refusing to spend/);
  });
  it("control: a fingerprint booked at or above every lane's price passes, and its hash is returned", () => {
    expect(requireDeployedPricing(fp, prices)).toBe("a".repeat(16));
  });
});
