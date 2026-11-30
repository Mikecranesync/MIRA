import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { test, identity, reserveWalkSpend, settleWalkSpend, launch, connectOverCDP, androidPreflight, assertOpenRouterCeiling, pricedTurnUsd } = vi.hoisted(() => ({
  test: Object.assign(vi.fn(), { setTimeout: vi.fn() }),
  identity: vi.fn(),
  reserveWalkSpend: vi.fn(),
  settleWalkSpend: vi.fn().mockResolvedValue("fixture settlement"),
  launch: vi.fn(),
  connectOverCDP: vi.fn(),
  androidPreflight: vi.fn(() => "3021"),
  assertOpenRouterCeiling: vi.fn(),
  pricedTurnUsd: vi.fn<() => number | undefined>(),
}));

vi.mock("@playwright/test", () => ({ test, chromium: { launch, connectOverCDP } }));
vi.mock("./android-chrome-restart", () => ({ androidChromeRestart: () => ({ preflight: androidPreflight }) }));
vi.mock("./staging", async (importOriginal) => {
  const staging = await importOriginal<typeof import("./staging")>();
  return {
    ...staging, identity, assertOpenRouterCeiling, pricesFromEnv: () => staging.pricesFromEnv({ OPENAI_PRICE_PER_MTOK_IN: process.env.OPENAI_PRICE_PER_MTOK_IN }),
    cv101WorstCaseTurnUsd: (prices: Parameters<typeof staging.cv101WorstCaseTurnUsd>[0]) =>
      pricedTurnUsd() ?? staging.cv101WorstCaseTurnUsd(prices),
  };
});
vi.mock("./required-fixes", () => ({ githubToken: () => "test-token" }));
vi.mock("./spend-ledger", async (importOriginal) => ({
  ...await importOriginal<typeof import("./spend-ledger")>(),
  reserveWalkSpend,
  settleWalkSpend,
}));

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

const deployedSpend = {
  runId: "grant-7258172175", fundedChat: true, signedReservation: true, turns: 8, paidTurns: 6, limitMicros: 1_150_000, microsPerTurn: 191_666,
  zeroCostSteps: ["S5b-caution", "S12-recall"],
};

describe("CV-101 journey budget", () => {
  let out: string;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    pricedTurnUsd.mockReset();
    out = mkdtempSync(path.join(tmpdir(), "cv101-budget-"));
    vi.stubEnv("CV_OUT", out);
    vi.stubEnv("OPENAI_PRICE_PER_MTOK_IN", undefined);
    vi.stubEnv("CV_TARGET", "desktop");
    vi.stubEnv("CV_RUN_ID", undefined);
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", undefined);
    vi.stubEnv("CV_PAID", "1");
    vi.stubEnv("GITHUB_REPOSITORY", undefined);
    vi.stubEnv("STRANGER_WALK_BASE", undefined);
    pinTabletGrant(deployedSpend);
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

  function pinTabletGrant(frozenSpend?: Omit<typeof deployedSpend, "signedReservation"> & { signedReservation?: boolean }, availableTurns: number | null = 8) {
    vi.stubEnv("CV_TARGET", "tablet");
    vi.stubEnv("CV_RUN_ID", "grant-7258172175");
    vi.stubEnv("CV_APPROVED_DEPLOYMENT_GENERATION", "test-gen");
    vi.stubEnv("MIRA_CV101_SPEND_PROOF_KEY", "ab".repeat(32));
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      inferenceFingerprint: { ...pricing, summary: { ...pricing.summary, cv101FrozenSpend: frozenSpend } },
      cv101AvailableTurns: availableTurns, cv101BookedMicros: 0, cv101NoCallViolations: 0,
    });
  }

  it("refuses a funded launch with a mirror repository before booking or opening the tablet", async () => {
    pinTabletGrant(deployedSpend);
    vi.stubEnv("GITHUB_REPOSITORY", "mirror/MIRA");
    await expect(runJourney("1.15")).rejects.toThrow(/canonical CV-101 campaign repository/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("refuses an unapproved CV-101 paid run even if an ordinary chat would fit the budget", async () => {
    pinTabletGrant(deployedSpend);
    vi.stubEnv("CV_RUN_ID", "another-run");
    pricedTurnUsd.mockReturnValue(0.0625);
    await expect(runJourney("0.50")).rejects.toThrow(/approved signed CV-101 grant/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("requires deployed attempt limits for the grant before any reservation", async () => {
    pinTabletGrant();
    await expect(runJourney("1.15")).rejects.toThrow(/enforced CV-101 spend profile/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses an older funded route that has no signed-reservation requirement", async () => {
    pinTabletGrant({ ...deployedSpend, signedReservation: undefined });
    await expect(runJourney("1.15")).rejects.toThrow(/enforced CV-101 spend profile/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it.each([null, 7])("refuses a correctly priced profile that cannot allocate all eight turns (%s)", async (available) => {
    pinTabletGrant(deployedSpend, available);
    await expect(runJourney("1.15")).rejects.toThrow(/all eight turns available/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses before booking when the deployed worst case is higher than the approved launch amount", async () => {
    pinTabletGrant(deployedSpend);
    await expect(runJourney("1.10")).rejects.toThrow(/needs at least \$1\.149996/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["0.75", "1.25"])("prices the full four-provider fallback before booking at an OpenAI input rate of %s", async (input) => {
    pinTabletGrant(deployedSpend);
    vi.stubEnv("OPENAI_PRICE_PER_MTOK_IN", input);
    const providers = [
      { ...pricing.summary.providers[0], pricePerMtok: { input: Number(input), output: 4.5 } },
      { name: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct", pricePerMtok: { input: 0.2, output: 0.52 } },
      { name: "Groq", model: "openai/gpt-oss-120b", pricePerMtok: { input: 0.15, output: 0.75 } },
      { name: "Together", model: "meta-llama/Llama-3.3-70B-Instruct-Turbo", pricePerMtok: { input: 1.04, output: 1.04 } },
    ];
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      cv101AvailableTurns: 8, cv101BookedMicros: 0, cv101NoCallViolations: 0,
      inferenceFingerprint: {
        ...pricing,
        summary: {
          ...pricing.summary, providers, cv101FrozenSpend: deployedSpend,
          optionalMetered: { ...pricing.summary.optionalMetered, safetyJudge: { enabled: true, maxOutputTokens: 200, providers } },
        },
      },
    });
    const fits = input === "0.75";
    await expect(runJourney("1.15")).rejects.toThrow(fits ? /unit test stop/ : /fallback stress case/);
    expect(reserveWalkSpend).toHaveBeenCalledTimes(fits ? 1 : 0);
    expect(launch).not.toHaveBeenCalled();
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({
      bookedPerTurnUsd: 0.191666, meteredQuestions: 6, noCallSteps: deployedSpend.zeroCostSteps, fits,
    });
    expect(preflight.stressPerTurnUsd * 8).toBeGreaterThan(1.15);
  });

  it("refuses the pinned tablet run before booking if CDP belongs to another device", async () => {
    pinTabletGrant(deployedSpend);
    androidPreflight.mockImplementationOnce(() => { throw new Error("wrong device forward"); });
    await expect(runJourney("1.15")).rejects.toThrow(/wrong device forward/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("fails before writing a campaign reservation if the trusted runner lacks its signing key", async () => {
    pinTabletGrant(deployedSpend);
    vi.stubEnv("MIRA_CV101_SPEND_PROOF_KEY", undefined);
    await expect(runJourney("1.15")).rejects.toThrow(/spend proof signing key/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("uses the approved $1.15 amount and one fixed reservation ID for the pinned tablet generation", async () => {
    pinTabletGrant(deployedSpend);
    vi.stubEnv("GITHUB_REPOSITORY", "mikecranesync/mira");
    await expect(runJourney("1.15")).rejects.toThrow(/unit test stop/);
    expect(reserveWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repo: "Mikecranesync/MIRA", entryId: "cv101-grant-7258172175", usd: 1.15,
    }));
    const run = JSON.parse(readFileSync(path.join(out, "run.json"), "utf8"));
    expect(run.budgetUsd).toBe(1.15);
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({ runBudgetUsd: 1.15, requiredPaidQuestions: 8, minimumBudgetUsd: 1.149996, fits: true });
  });

  it.each([false, true])("signs only after a newly won canonical reservation (%s)", async (won) => {
    pinTabletGrant(deployedSpend);
    const spend = await import("../../src/capabilities/cv101-frozen-spend");
    const sign = vi.spyOn(spend, "signCv101GrantProof");
    try {
      reserveWalkSpend.mockImplementationOnce(async () => {
        expect(sign).not.toHaveBeenCalled();
        return won
          ? { ok: true, entryId: "cv101-grant-7258172175", reservedUsd: 1.15, commentId: 123 }
          : { ok: false, reason: "entry already in the ledger" };
      });
      if (won) {
        connectOverCDP.mockImplementationOnce(async () => {
          expect(sign).toHaveBeenCalledExactlyOnceWith(Buffer.from("ab".repeat(32), "hex"), "test-gen", 123);
          throw new Error("stop before opening browser");
        });
      }
      await expect(runJourney("1.15")).rejects.toThrow(won ? /stop before opening browser/ : /entry already in the ledger/);
      if (won) {
        expect(settleWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          repo: "Mikecranesync/MIRA", entryId: "cv101-grant-7258172175",
        }));
      } else {
        expect(sign).not.toHaveBeenCalled();
        expect(connectOverCDP).not.toHaveBeenCalled();
        expect(settleWalkSpend).not.toHaveBeenCalled();
      }
    } finally {
      sign.mockRestore();
    }
  });

  it.each([
    { seam: "0", groq: "fixture-key" },
    { seam: "1" },
    { seam: "1", cerebras: "fixture-key" },
  ])("refuses a real Hub profile when there is no metered usage contract (%j)", async ({ seam, groq, cerebras }) => {
    pinTabletGrant();
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment.name=staging");
    vi.stubEnv("MIRA_CV101_SPEND_GRANT", deployedSpend.runId);
    vi.stubEnv("NOTEBOOK_LIVING_SHEET", "1");
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "1");
    vi.stubEnv("MIRA_CANONICAL_SEAM", seam);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("OPENROUTER_API_KEY", undefined);
    vi.stubEnv("GROQ_API_KEY", groq);
    vi.stubEnv("CEREBRAS_API_KEY", cerebras);
    vi.stubEnv("TOGETHERAI_API_KEY", undefined);
    const { inferenceFingerprint } = await import("../../src/lib/inference/runtime-identity");
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      inferenceFingerprint: inferenceFingerprint(), cv101AvailableTurns: 8,
      cv101BookedMicros: 0, cv101NoCallViolations: 0,
    });
    await expect(runJourney("1.15")).rejects.toThrow(/enforced CV-101 spend profile/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("admits the exact profile produced by the Hub fingerprint and keeps the release frozen", async () => {
    pinTabletGrant();
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment.name=staging");
    vi.stubEnv("MIRA_CV101_SPEND_GRANT", deployedSpend.runId);
    vi.stubEnv("NOTEBOOK_LIVING_SHEET", "1");
    vi.stubEnv("NOTEBOOK_ENERGIZED_HARD_STOP", "1");
    vi.stubEnv("MIRA_CANONICAL_SEAM", "1");
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    const { inferenceFingerprint } = await import("../../src/lib/inference/runtime-identity");
    const { cv101AvailableTurns } = await import("../../src/capabilities/cv101-frozen-spend");
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      inferenceFingerprint: inferenceFingerprint(), cv101AvailableTurns: cv101AvailableTurns(),
      cv101BookedMicros: 0, cv101NoCallViolations: 0,
    });
    await expect(runJourney("1.15")).rejects.toThrow(/unit test stop/);
    expect(reserveWalkSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usd: 1.15 }));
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
    vi.stubEnv("CV_TARGET", "desktop");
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

  it("refuses to infer paid authority from a missing run ID", async () => {
    vi.stubEnv("CV_RUN_ID", undefined);
    await expect(runJourney("1.15")).rejects.toThrow(/approved signed CV-101 grant/);
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
  });

  it("refuses a paid walk whose current booking cannot cover all eight sends", async () => {
    await expect(runJourney("0.50")).rejects.toThrow(/all 8 questions.*refusing to spend/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(assertOpenRouterCeiling).not.toHaveBeenCalled();
    const preflight = JSON.parse(readFileSync(path.join(out, "spend-preflight.json"), "utf8"));
    expect(preflight).toMatchObject({
      runBudgetUsd: 0.5, requiredPaidQuestions: 8, minimumBudgetUsd: 1.149996, fits: false,
    });
  });

  it("refuses a budget one microdollar below the server-enforced bound", async () => {
    await expect(runJourney("1.149995")).rejects.toThrow(/\$1\.149996.*all 8 questions/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("does not treat a $0 paid request as a qualification walk", async () => {
    await expect(runJourney("0")).rejects.toThrow(/all 8 questions.*refusing to spend/);
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("refuses the stage contract that omits the safety judge before reserving or launching", async () => {
    const optionalMetered = { ...pricing.summary.optionalMetered, safetyJudge: undefined };
    identity.mockResolvedValue({
      gitSha: "test-build", builtAt: "test-time", deploymentGeneration: "test-gen",
      inferenceFingerprint: { ...pricing, summary: { ...pricing.summary, cv101FrozenSpend: deployedSpend, optionalMetered } },
      cv101AvailableTurns: 8, cv101BookedMicros: 0, cv101NoCallViolations: 0,
    });
    await expect(runJourney("1.15")).rejects.toThrow(/safety judge.*refusing to spend/);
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
    await expect(runJourney("0.50")).rejects.toThrow(/all 8 questions.*refusing to spend/);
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

  it.each(["1.16", "2", "5", "abc", "-0.01", "Infinity"])("rejects %s before preflight or paid work", async (raw) => {
    await expect(runJourney(raw)).rejects.toThrow(/outside the \$0–\$1\.15 budget/);
    expect(test).toHaveBeenCalledOnce();
    expect(identity).not.toHaveBeenCalled();
    expect(reserveWalkSpend).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
});
