import { describe, expect, it } from "vitest";
import {
  InMemoryStorageBackend,
  ServiceManagerLocalStore,
  deriveCanonicalHmacKey,
} from "../local-storage";

describe("ServiceManagerLocalStore fail-closed storage & HMAC isolation", () => {
  it("prevents tuple concatenation collisions with canonical length-prefixed HMAC keys", () => {
    const k1 = deriveCanonicalHmacKey("pepper", "unresolved_correction_marker:v1", ["ab", "c", "12"]);
    const k2 = deriveCanonicalHmacKey("pepper", "unresolved_correction_marker:v1", ["a", "bc", "12"]);
    expect(k1).not.toBe(k2);
  });

  it("separates active_session_sentinel from unresolved_device_tenant_fences and survives Tenant B clean session", () => {
    const backend = new InMemoryStorageBackend();
    const acctA1 = { tenantId: "tenantA", userId: "userA1" };
    const acctA2 = { tenantId: "tenantA", userId: "userA2" };
    const acctB = { tenantId: "tenantB", userId: "userB1" };

    // Process 1: Account A1 verified first boot -> healthy in-session disclosure NOT blocked by sentinel
    const proc1 = new ServiceManagerLocalStore(backend, "pepper", "proc-1");
    const boot1 = proc1.beginAuthenticatedSession({
      scope: acctA1,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });
    expect(boot1.allowedToWork).toBe(true);
    expect(proc1.isDisclosureLocallyBlocked(acctA1, "j1").blocked).toBe(false);

    // Abrupt crash (no gracefulShutdownOrLogout) -> Process 2 boots under Tenant B cleanly
    const proc2 = new ServiceManagerLocalStore(backend, "pepper", "proc-2");
    const bootB = proc2.beginAuthenticatedSession({
      scope: acctB,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });
    expect(bootB.allowedToWork).toBe(true);
    const exitB = proc2.gracefulShutdownOrLogout(acctB, 2, { isLogout: true });
    expect(exitB.cleanReceiptWritten).toBe(true);

    // Process 3: Another Tenant A technician (userA2) logs in -> STILL blocked by tenantA's crash fence!
    const proc3 = new ServiceManagerLocalStore(backend, "pepper", "proc-3");
    const bootA2 = proc3.beginAuthenticatedSession({
      scope: acctA2,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });
    expect(bootA2.allowedToWork).toBe(false);
    expect(bootA2.tenantFenceBlocked).toBe(true);
    expect(bootA2.reconciliationRequired).toBe(true);
    expect(proc3.isDisclosureLocallyBlocked(acctA2, "j2").blocked).toBe(true);
  });

  it("separates authoritative correction markers from ordinary private notes across logout", () => {
    const backend = new InMemoryStorageBackend();
    const acctA = { tenantId: "t1", userId: "u1" };
    const store = new ServiceManagerLocalStore(backend, "pepper", "proc-1");

    store.beginAuthenticatedSession({
      scope: acctA,
      expectedServerBootEpoch: 1,
      firstBootVerified: true,
    });

    // Save ordinary private note on Job A + arm authoritative correction on Job B & Job C
    expect(
      store.savePrivateNote(acctA, {
        operationId: "note-1",
        jobId: "jobA",
        text: "Checked cabinet dust filter",
        createdAtMs: 1000,
        saveStatus: "pending",
      }),
    ).toBe(true);
    expect(store.armAuthoritativeCorrection(acctA, "jobB", 5, 2).ok).toBe(true);
    expect(store.armAuthoritativeCorrection(acctA, "jobC", 7, 3).ok).toBe(true);

    // Logout erases private notes cleanly, converts correction markers to opaque, blocks clean receipt
    const logout = store.gracefulShutdownOrLogout(acctA, 2, {
      isLogout: true,
      jobIdsForAccount: ["jobA", "jobB", "jobC"],
    });
    expect(logout.cleanReceiptWritten).toBe(false);
    expect(logout.blockedReason).toBe("unresolved_correction_flags");
    expect(store.listPrivateNotes(acctA)).toHaveLength(0);
    expect(store.getUnresolvedCorrectionSlot(acctA, "jobA")).toBeNull();
    expect(store.getUnresolvedCorrectionSlot(acctA, "jobB")?.status).toBe(
      "unresolved_offline_correction",
    );

    // Resolving Job B alone keeps Job C independently blocked
    store.resolveAuthoritativeCorrection(acctA, "jobB");
    expect(store.getUnresolvedCorrectionSlot(acctA, "jobB")).toBeNull();
    expect(store.getUnresolvedCorrectionSlot(acctA, "jobC")).not.toBeNull();
  });

  it("tracks pending_safety_escalation by escalation_seq, blocks confirmed_clean, enforces localSafetyEventSeq fence, and blocks same-tenant Account B", () => {
    const backend = new InMemoryStorageBackend();
    const acctA = { tenantId: "t1", userId: "u1" };
    const acctB = { tenantId: "t1", userId: "u2" };
    const store = new ServiceManagerLocalStore(backend, "pepper", "proc-1");

    // Report #1 on Asset A, Report #2 on Asset B
    const esc1 = store.recordLocalSafetyEscalation(acctA, "job1", {
      reportedSiteId: "site1",
      reportedAssetId: "assetA",
      reportedAssetEpoch: 1,
    });
    const esc2 = store.recordLocalSafetyEscalation(acctA, "job1", {
      reportedSiteId: "site1",
      reportedAssetId: "assetB",
      reportedAssetEpoch: 2,
    });
    expect(esc2.escalationSeq).toBeGreaterThan(esc1.escalationSeq);

    // Same-tenant Account B on same device is blocked on Asset A via opaque device scope index
    expect(store.hasOpaqueDeviceScopeHold("t1", "site1", "assetA")).toBe(true);
    expect(store.isDisclosureLocallyBlocked(acctB, "job99", "site1", "assetA").blocked).toBe(true);

    // confirmed_clean is strictly prohibited while pending escalations exist
    const validation = store.validateReconciliationSubmission(
      {
        tenantId: "t1",
        userId: "u1",
        priorBootEpoch: 1,
        recoveryGeneration: 1,
        confirmedClean: true,
        reportedHazards: [],
        reportedCorrections: [],
        submittedSafetyEventSeq: store.getLocalSafetyEventSeq(),
      },
      store.listPendingSafetyEscalations(acctA, "job1"),
    );
    expect(validation.valid).toBe(false);
    expect(validation.error).toBe("CONFIRMED_CLEAN_PROHIBITED_WITH_PENDING_ESCALATIONS");

    // Acknowledge #1 -> #2 remains intact
    store.acknowledgeSafetyEscalation(acctA, "job1", esc1.escalationSeq);
    const remaining = store.listPendingSafetyEscalations(acctA, "job1");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].escalationSeq).toBe(esc2.escalationSeq);

    // Same-generation localSafetyEventSeq fence: simulate full-disk write failure while reconciliation in flight
    const seqBeforeSubmit = store.getLocalSafetyEventSeq();
    backend.simulateWriteFailure = true;
    const failedEsc = store.recordLocalSafetyEscalation(acctA, "job1", {
      reportedSiteId: "site1",
      reportedAssetId: "assetB",
      reportedAssetEpoch: 2,
    });
    expect(failedEsc.persisted).toBe(false);
    expect(store.isUnverifiedSafetyWriteOccurred()).toBe(true);
    backend.simulateWriteFailure = false;

    const ackResult = store.applyReconciliationAcknowledgement({
      tenantId: "t1",
      submittedSafetyEventSeq: seqBeforeSubmit,
    });
    expect(ackResult.cleared).toBe(false);
    expect(store.isReconciliationRequired()).toBe(true);
  });
});
