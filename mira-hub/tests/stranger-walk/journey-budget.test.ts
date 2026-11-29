import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { test, identity, reserveWalkSpend, launch } = vi.hoisted(() => ({
  test: Object.assign(vi.fn(), { setTimeout: vi.fn() }),
  identity: vi.fn(),
  reserveWalkSpend: vi.fn(),
  launch: vi.fn(),
}));

vi.mock("@playwright/test", () => ({ test, chromium: { launch } }));
vi.mock("./staging", async (importOriginal) => {
  const staging = await importOriginal<typeof import("./staging")>();
  return { ...staging, identity, assertOpenRouterCeiling: vi.fn(), pricesFromEnv: () => staging.pricesFromEnv({}) };
});
vi.mock("./required-fixes", () => ({ githubToken: () => "test-token" }));
vi.mock("./spend-ledger", () => ({ reserveWalkSpend }));

const pricing = {
  hash: "a".repeat(16),
  summary: {
    canonicalSeam: true,
    maxOutputTokens: 4000,
    notebookMaxOutputTokens: 1400,
    providers: [{ name: "OpenAI", model: "gpt-5.4-mini", pricePerMtok: { input: 0.75, output: 4.5 } }],
    optionalMetered: { jevShadow: true, jevDecision: true, queryRewrite: { enabled: false }, safetyJudge: { enabled: false } },
  },
};

describe("CV-101 journey budget", () => {
  let out: string;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    out = mkdtempSync(path.join(tmpdir(), "cv101-budget-"));
    vi.stubEnv("CV_OUT", out);
    vi.stubEnv("CV_TARGET", "desktop");
    vi.stubEnv("CV_PAID", "1");
    vi.stubEnv("STRANGER_WALK_BASE", undefined);
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen", inferenceFingerprint: pricing,
    });
    // Observe the actual reservation request, then stop the run before any browser or account is started.
    reserveWalkSpend.mockResolvedValue({ ok: false, reason: "unit test stop" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(out, { recursive: true, force: true });
  });

  async function runJourney(rawBudget: string | undefined) {
    vi.stubEnv("STRANGER_WALK_BUDGET_USD", rawBudget);
    await import("./cv101-journey.spec");
    expect(test).toHaveBeenCalledOnce();
    await test.mock.calls[0][1]();
  }

  it.each([["0.50", 0.5], [undefined, 1], ["1.00", 1], ["0", 0]])("uses %s for both reservation and meter", async (raw, expected) => {
    await expect(runJourney(raw)).rejects.toThrow(/unit test stop/);
    expect(reserveWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usd: expected }));
    const receipt = JSON.parse(readFileSync(path.join(out, "run.json"), "utf8"));
    expect(receipt.budgetUsd).toBe(expected);
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses the stage contract that omits the safety judge before reserving or launching", async () => {
    const optionalMetered = { ...pricing.summary.optionalMetered, safetyJudge: undefined };
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      inferenceFingerprint: { ...pricing, summary: { ...pricing.summary, optionalMetered } },
    });
    await expect(runJourney("0.50")).rejects.toThrow(/safety judge.*refusing to spend/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("rejects a budget which the reservation ledger cannot represent", async () => {
    await expect(runJourney("0.5000004")).rejects.toThrow(/six decimal places/);
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
  });

  it("books both answers and both judges on the real journey entry point", async () => {
    const { worstCaseTurnUsd, BudgetMeter } = await import("./staging");
    await expect(runJourney("0.50")).rejects.toThrow(/unit test stop/);
    const receipt = JSON.parse(readFileSync(path.join(out, "run-end.json"), "utf8"));
    const room = 0.11;
    expect(new BudgetMeter(room, worstCaseTurnUsd()).canAfford()).toBe(true);
    expect(receipt.bookedPerTurnUsd).toBeGreaterThan(room);
    const meter = new BudgetMeter(room, receipt.bookedPerTurnUsd);
    const { admitPaidTurn } = await import("./journey-guard");
    const runtime = { gitSha: "build", builtAt: "time", deploymentGeneration: "gen", fingerprintHash: "fp" };
    const send = vi.fn();
    expect(() => {
      admitPaidTurn(meter, runtime, runtime, "redraft-eligible");
      send();
    }).toThrow(/budget stop/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["1.01", "2", "5", "abc", "-0.01", "Infinity"])("rejects %s before preflight or paid work", async (raw) => {
    await expect(runJourney(raw)).rejects.toThrow(/outside the \$0–\$1 budget/);
    expect(test).toHaveBeenCalledOnce();
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
});
