import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { test, identity, reserveWalkSpend, launch, assertOpenRouterCeiling, pricedTurnUsd } = vi.hoisted(() => ({
  test: Object.assign(vi.fn(), { setTimeout: vi.fn() }),
  identity: vi.fn(),
  reserveWalkSpend: vi.fn(),
  launch: vi.fn(),
  assertOpenRouterCeiling: vi.fn(),
  pricedTurnUsd: vi.fn<() => number | undefined>(),
}));

vi.mock("@playwright/test", () => ({ test, chromium: { launch } }));
vi.mock("./staging", async (importOriginal) => {
  const staging = await importOriginal<typeof import("./staging")>();
  return {
    ...staging, identity, assertOpenRouterCeiling, pricesFromEnv: () => staging.pricesFromEnv({}),
    cv101WorstCaseTurnUsd: (prices: Parameters<typeof staging.cv101WorstCaseTurnUsd>[0]) =>
      pricedTurnUsd() ?? staging.cv101WorstCaseTurnUsd(prices),
  };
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
    pricedTurnUsd.mockReset();
    out = mkdtempSync(path.join(tmpdir(), "cv101-budget-"));
    vi.stubEnv("CV_OUT", out);
    vi.stubEnv("CV_TARGET", "desktop");
    vi.stubEnv("CV_RUN_ID", undefined);
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", undefined);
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

  it.each([["0.50", 0.5], ["1.00", 1]])("uses %s for both reservation and meter when all eight sends fit", async (raw, expected) => {
    pricedTurnUsd.mockReturnValue(0.0625);
    await expect(runJourney(raw)).rejects.toThrow(/unit test stop/);
    expect(reserveWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usd: expected }));
    const receipt = JSON.parse(readFileSync(path.join(out, "run.json"), "utf8"));
    expect(receipt.budgetUsd).toBe(expected);
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({ runBudgetUsd: expected, requiredPaidQuestions: 8, minimumBudgetUsd: 0.5, fits: true });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([undefined, "", " "])("refuses to infer authority from a missing budget (%s)", async (raw) => {
    pricedTurnUsd.mockReturnValue(0.0625);
    await expect(runJourney(raw)).rejects.toThrow(/explicit STRANGER_WALK_BUDGET_USD/);
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([null, "", " "])("refuses to pay when staging reports no deployment generation (%s)", async (generation) => {
    pricedTurnUsd.mockReturnValue(0.0625);
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: generation, inferenceFingerprint: pricing,
    });
    await expect(runJourney("0.50")).rejects.toThrow(/staging deployment generation is missing/);
    expect(assertOpenRouterCeiling).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("uses the approved $1.15 amount and one fixed reservation ID for the pinned tablet generation", async () => {
    vi.stubEnv("CV_TARGET", "tablet");
    vi.stubEnv("CV_RUN_ID", "grant-7258172175");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", "test-gen");
    await expect(runJourney("1.15")).rejects.toThrow(/unit test stop/);
    expect(reserveWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      entryId: "cv101-grant-7258172175", usd: 1.15,
    }));
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({ runBudgetUsd: 1.15, requiredPaidQuestions: 8, fits: true });
  });

  it.each([undefined, "", "other-gen"])("refuses the one-run grant without the exact frozen generation (%s)", async (generation) => {
    vi.stubEnv("CV_TARGET", "tablet");
    vi.stubEnv("CV_RUN_ID", "grant-7258172175");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", generation);
    await expect(runJourney("1.15")).rejects.toThrow(/approved tablet deployment generation/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses the approved run key on a non-tablet target", async () => {
    vi.stubEnv("CV_RUN_ID", "grant-7258172175");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", "test-gen");
    await expect(runJourney("1.15")).rejects.toThrow(/approved tablet deployment generation/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
  });

  it("refuses more than $1.15 even on the approved run key", async () => {
    vi.stubEnv("CV_TARGET", "tablet");
    vi.stubEnv("CV_RUN_ID", "grant-7258172175");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", "test-gen");
    await expect(runJourney("1.150001")).rejects.toThrow(/outside the \$0–\$1\.15 budget/);
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
  });

  it("does not increase the maximum for other run IDs", async () => {
    vi.stubEnv("CV_TARGET", "tablet");
    vi.stubEnv("CV_RUN_ID", "another-run");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", "test-gen");
    await expect(runJourney("1.15")).rejects.toThrow(/outside the \$0–\$1 budget/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
  });

  it("refuses a paid walk whose current booking cannot cover all eight sends", async () => {
    await expect(runJourney("0.50")).rejects.toThrow(/all 8 paid questions.*refusing to spend/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(assertOpenRouterCeiling).not.toHaveBeenCalled();
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({
      runBudgetUsd: 0.5, requiredPaidQuestions: 8, minimumBudgetUsd: 1.131037, fits: false,
    });
  });

  it("rounds the minimum up in ledger units before booking anything", async () => {
    pricedTurnUsd.mockReturnValue(0.0625000001);
    await expect(runJourney("0.50")).rejects.toThrow(/\$0\.500001.*all 8 paid questions/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("does not treat a $0 paid request as a qualification walk", async () => {
    await expect(runJourney("0")).rejects.toThrow(/all 8 paid questions.*refusing to spend/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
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
    await expect(runJourney("0.50")).rejects.toThrow(/all 8 paid questions.*refusing to spend/);
    const receipt = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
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
