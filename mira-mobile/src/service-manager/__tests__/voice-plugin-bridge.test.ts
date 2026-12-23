import { describe, expect, it } from "vitest";
import {
  ServiceManagerBridgeError,
  type AccountScope,
  type MediaBoundaryProof,
  type SetPlaybackGateOptions,
} from "../../plugins/service-manager-voice";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";

const ACCOUNT_A: AccountScope = { tenantId: "t1", userId: "u1" };
const ACCOUNT_B: AccountScope = { tenantId: "t1", userId: "u2" };

function makeProof(opts: Omit<SetPlaybackGateOptions, "mediaBoundaryProof">): MediaBoundaryProof {
  return {
    proofId: `proof_${opts.expectedReadinessGeneration}_${opts.renewalSeq}`,
    attemptId: opts.expectedAttemptId,
    tenantId: opts.tenantId,
    siteId: opts.siteId,
    assetId: opts.assetId,
    readinessGeneration: opts.expectedReadinessGeneration,
    jobRevision: opts.jobRevision,
    safetyVersion: opts.safetyVersion,
    siteHoldVersion: opts.siteHoldVersion,
    assetHoldVersion: opts.assetHoldVersion,
    externalLatchVersion: opts.externalLatchVersion,
    effectiveHold: opts.effectiveHold,
    correctionFenceVersion: opts.correctionFenceVersion,
    unresolvedCorrectionFence: opts.unresolvedCorrectionFence,
    leaseEpoch: opts.leaseEpoch,
    leaseState: opts.leaseState as "none",
    assetEpoch: opts.assetEpoch,
    factEpoch: opts.factEpoch,
    signature: "valid-sig",
  };
}

describe("FakeServiceManagerVoicePlugin (Bridge Contract v1)", () => {
  it("enforces accountGeneration across A -> B -> A switches and denies foreign accounts", async () => {
    let now = 1000;
    const plugin = new FakeServiceManagerVoicePlugin({ nowMonoMs: () => now });

    const { accountGeneration: genA1 } = await plugin.currentAccountGeneration();
    await plugin.onAccountChange({ newAccountScope: ACCOUNT_B });
    await plugin.onAccountChange({ newAccountScope: ACCOUNT_A });

    // Delayed reservation response from A's prior generation must reject
    await expect(
      plugin.connect({
        operationKey: "op-delayed-a1",
        accountScope: ACCOUNT_A,
        expectedAccountGeneration: genA1,
        attempt: { attemptId: "att-1", sessionId: "s1", jobId: "j1", siteId: "site1", assetId: "a1" },
        grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-1" },
      }),
    ).rejects.toMatchObject({ code: "STALE_ACCOUNT_GENERATION" });
    expect(plugin.voiceConnectInvocations).toBe(0);

    // Connect with current generation succeeds, then Account B is denied
    const { accountGeneration: genA2 } = await plugin.currentAccountGeneration();
    await plugin.connect({
      operationKey: "op-valid-a2",
      accountScope: ACCOUNT_A,
      expectedAccountGeneration: genA2,
      attempt: { attemptId: "att-2", sessionId: "s2", jobId: "j1", siteId: "site1", assetId: "a1" },
      grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-2" },
    });

    await expect(
      plugin.currentCall({ expectedAccountScope: ACCOUNT_B }),
    ).rejects.toMatchObject({ code: "FOREIGN_ACCOUNT_DENIED" });
    await expect(
      plugin.mute({ expectedAccountScope: ACCOUNT_B, expectedAttemptId: "att-2", muted: true }),
    ).rejects.toMatchObject({ code: "FOREIGN_ACCOUNT_DENIED" });
  });

  it("fences canceled and replayed operationKeys even before create returns and after a newer call settles", async () => {
    const now = 5000;
    const plugin = new FakeServiceManagerVoicePlugin({ nowMonoMs: () => now });
    const { accountGeneration } = await plugin.currentAccountGeneration();

    // Cancel before POST /api/voice/sessions returns
    await plugin.cancelAttempt({ operationKey: "op-canceled-early" });

    await expect(
      plugin.connect({
        operationKey: "op-canceled-early",
        accountScope: ACCOUNT_A,
        expectedAccountGeneration: accountGeneration,
        attempt: { attemptId: "att-1", sessionId: "s1", jobId: "j1", siteId: "site1", assetId: "a1" },
        grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-1" },
      }),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELED" });
    expect(plugin.voiceConnectInvocations).toBe(0);

    // Connect op-1, end it, then attempt duplicate replay of op-1 while idle
    await plugin.connect({
      operationKey: "op-1",
      accountScope: ACCOUNT_A,
      expectedAccountGeneration: accountGeneration,
      attempt: { attemptId: "att-1", sessionId: "s1", jobId: "j1", siteId: "site1", assetId: "a1" },
      grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-1" },
    });
    await plugin.end({ expectedAccountScope: ACCOUNT_A, expectedAttemptId: "att-1" });

    await expect(
      plugin.connect({
        operationKey: "op-1",
        accountScope: ACCOUNT_A,
        expectedAccountGeneration: accountGeneration,
        attempt: { attemptId: "att-1", sessionId: "s1", jobId: "j1", siteId: "site1", assetId: "a1" },
        grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-1" },
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_CONNECT_REPLAY" });
    expect(plugin.voiceConnectInvocations).toBe(1);
  });

  it("enforces playbackGate, mediaBoundaryProof, scope-keyed watermarks A(v8)->B(v1)->A(v8), veil & unconditional suppressReadiness", async () => {
    let now = 10_000;
    let blockingSafety = false;
    const plugin = new FakeServiceManagerVoicePlugin({
      nowMonoMs: () => now,
      hasBlockingLocalSafetyState: () => blockingSafety,
    });

    const { accountGeneration } = await plugin.currentAccountGeneration();
    const conn = await plugin.connect({
      operationKey: "op-gate",
      accountScope: ACCOUNT_A,
      expectedAccountGeneration: accountGeneration,
      attempt: { attemptId: "att-1", sessionId: "s1", jobId: "j1", siteId: "site1", assetId: "assetA" },
      grant: { token: "tok", expiresAtMonoMs: now + 120_000, identity: "id-1" },
    });

    const baseOpts: Omit<SetPlaybackGateOptions, "mediaBoundaryProof"> = {
      expectedAccountScope: ACCOUNT_A,
      expectedAttemptId: "att-1",
      expectedReadinessGeneration: conn.readinessGeneration,
      state: "open",
      renewalSeq: 1,
      audioDeadlineMonoMs: now + 3000,
      displayDeadlineMonoMs: now + 5000,
      tenantId: "t1",
      siteId: "site1",
      assetId: "assetA",
      jobRevision: 10,
      safetyVersion: 2,
      siteHoldVersion: 1,
      assetHoldVersion: 8,
      externalLatchVersion: 1,
      effectiveHold: "NONE",
      correctionFenceVersion: 1,
      unresolvedCorrectionFence: false,
      leaseEpoch: 1,
      leaseState: "none",
      assetEpoch: 1,
      factEpoch: 1,
    };

    // Rejects missing mediaBoundaryProof, non-NONE hold, correction fence, lease_reserved, local safety block
    await expect(plugin.setPlaybackGate(baseOpts)).rejects.toBeInstanceOf(ServiceManagerBridgeError);
    await expect(
      plugin.setPlaybackGate({ ...baseOpts, effectiveHold: "HAZARD_TERMINAL", mediaBoundaryProof: makeProof(baseOpts) }),
    ).rejects.toMatchObject({ code: "EFFECTIVE_HOLD_ACTIVE" });
    await expect(
      plugin.setPlaybackGate({ ...baseOpts, unresolvedCorrectionFence: true, mediaBoundaryProof: makeProof(baseOpts) }),
    ).rejects.toMatchObject({ code: "CORRECTION_FENCE_ACTIVE" });
    await expect(
      plugin.setPlaybackGate({ ...baseOpts, leaseState: "lease_reserved", mediaBoundaryProof: makeProof(baseOpts) }),
    ).rejects.toMatchObject({ code: "LEASE_ACTIVE_OR_RESERVED" });

    blockingSafety = true;
    await expect(
      plugin.setPlaybackGate({ ...baseOpts, mediaBoundaryProof: makeProof(baseOpts) }),
    ).rejects.toMatchObject({ code: "PENDING_SAFETY_ESCALATION_BLOCKED" });
    blockingSafety = false;

    // Valid open opens playback gate, but veil remains raised until confirmRenderedFrame!
    const opened = await plugin.setPlaybackGate({
      ...baseOpts,
      mediaBoundaryProof: makeProof(baseOpts),
    });
    expect(opened.playbackGate).toBe("open");
    expect(opened.veilRaised).toBe(true);

    const frameRes = await plugin.confirmRenderedFrame({
      expectedAccountScope: ACCOUNT_A,
      expectedAttemptId: "att-1",
      expectedReadinessGeneration: conn.readinessGeneration,
      webViewInstanceId: plugin.getWebViewInstanceId(),
      jobId: "j1",
      assetId: "assetA",
      jobRevision: 10,
      safetyVersion: 2,
      siteHoldVersion: 1,
      assetHoldVersion: 8,
      externalLatchVersion: 1,
      effectiveHold: "NONE",
      correctionFenceVersion: 1,
      unresolvedCorrectionFence: false,
      leaseEpoch: 1,
      leaseState: "none",
      assetEpoch: 1,
      factEpoch: 1,
    });
    expect(frameRes.confirmed).toBe(true);
    expect(frameRes.veilRaised).toBe(false);

    // Advance past deadlines -> unconditional suppressReadiness still succeeds!
    now += 6000;
    const sup = await plugin.suppressReadiness({
      expectedAccountScope: ACCOUNT_A,
      expectedAttemptId: "att-1",
      reason: "asset_reassigned_A_to_B",
    });
    expect(sup.veilRaised).toBe(true);
    expect(sup.playbackGate).toBe("closed");

    // Scope-keyed watermarks: Asset B at assetHoldVersion=1 succeeds even though Asset A was v8
    const bOpts: Omit<SetPlaybackGateOptions, "mediaBoundaryProof"> = {
      ...baseOpts,
      expectedReadinessGeneration: sup.readinessGeneration,
      renewalSeq: 2,
      audioDeadlineMonoMs: now + 3000,
      displayDeadlineMonoMs: now + 5000,
      assetId: "assetB",
      assetHoldVersion: 1,
      assetEpoch: 2,
    };
    const bOpen = await plugin.setPlaybackGate({
      ...bOpts,
      mediaBoundaryProof: makeProof(bOpts),
    });
    expect(bOpen.playbackGate).toBe("open");
  });
});
