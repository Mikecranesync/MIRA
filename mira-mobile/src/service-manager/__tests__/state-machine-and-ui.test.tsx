// @vitest-environment jsdom
import { describe, expect, it, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CallServiceManagerButton } from "../CallServiceManagerButton";
import { ServiceManagerWorkspace } from "../ServiceManagerWorkspace";
import {
  createInitialServiceManagerState,
  serviceManagerReducer,
  type FieldSnapshotFrame,
} from "../state-machine";
import { FakeServiceManagerVoicePlugin } from "../../plugins/service-manager-voice-fake";

afterEach(cleanup);

const SCOPE = { tenantId: "t1", userId: "u1" };

describe("One-Touch Service Manager state machine & UI", () => {
  it("renders persistent RED Call Service Manager button with active pulse and hold semantics", () => {
    const { rerender } = render(
      <CallServiceManagerButton callPhase="idle" effectiveHold="NONE" onPress={() => {}} />,
    );
    const btn = screen.getByTestId("osm-call-service-manager-btn");
    expect(btn.className).toContain("osm-call-btn");
    expect(btn.textContent).toContain("Call Service Manager");

    rerender(
      <CallServiceManagerButton callPhase="connected" effectiveHold="NONE" onPress={() => {}} />,
    );
    expect(screen.getByRole("status", { name: "Active call indicator" })).toBeTruthy();

    rerender(
      <CallServiceManagerButton
        callPhase="connected"
        effectiveHold="HAZARD_TERMINAL"
        onPress={() => {}}
      />,
    );
    expect(btn.className).toContain("osm-call-btn--hold");
    expect(btn.textContent).toContain("Safety Hold");
  });

  it("prevents double-tap via preallocated operationKey and supports cancel + 15s recovery", () => {
    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, { type: "TAP_CALL", operationKey: "op-123" });
    expect(st.screen).toBe("connecting");
    expect(st.activeOperationKey).toBe("op-123");

    // Second tap returns to existing attempt without replacing operationKey
    st = serviceManagerReducer(st, { type: "TAP_CALL", operationKey: "op-999" });
    expect(st.activeOperationKey).toBe("op-123");

    // 15s recovery appears at 15 seconds
    st = serviceManagerReducer(st, { type: "CONNECTING_TICK", elapsedSec: 15 });
    expect(st.show15sRecoveryOptions).toBe(true);

    // Cancel clears attempt
    st = serviceManagerReducer(st, { type: "CANCEL_ATTEMPT" });
    expect(st.screen).toBe("home");
    expect(st.activeOperationKey).toBeNull();
  });

  it("fails closed on malformed snapshot omitting lease_state and enforces Safety Hold preemption", () => {
    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "camera" });

    // Malformed frame omitting lease_state fails closed
    const badFrame: FieldSnapshotFrame = {
      v: 1,
      type: "snapshot",
      tenant: "t1",
      site: "site1",
      session: "s1",
      job: "j1",
      seq: 1,
      job_revision: 1,
      safety_version: 1,
      site_hold_version: 1,
      asset_hold_version: 1,
      external_latch_version: 1,
      correction_fence_version: 1,
      open_correction_candidate_ids: [],
      lease_epoch: 1,
      lease_state: undefined,
      unresolved_correction_fence: false,
      job_hold: "NONE",
      latched_external_hold: "NONE",
      effective_hold: "NONE",
      asset_id: "a1",
      asset_epoch: 1,
      fact_epoch: 1,
    };
    st = serviceManagerReducer(st, { type: "APPLY_FIELD_FRAME", frame: badFrame });
    expect(st.proceduralVeilRaised).toBe(true);
    expect(st.unresolvedCorrectionFence).toBe(true);

    // Local offline safety hold preempts camera & shows unnotified-peer warning
    st = serviceManagerReducer(st, { type: "TRIGGER_LOCAL_SAFETY_HOLD", offline: true });
    expect(st.screen).toBe("safety_hold");
    expect(st.effectiveHold).toBe("HAZARD_TERMINAL");
    expect(st.unnotifiedPeerWarning).toContain("cannot be notified while offline");

    // Trying to navigate back to manual or camera stays preempted on safety_hold
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "manual" });
    expect(st.screen).toBe("safety_hold");
  });

  it("keeps procedural content concealed behind the opaque veil on isolated reconciliation & correction surfaces", () => {
    const initial = serviceManagerReducer(
      createInitialServiceManagerState(),
      { type: "ENTER_RECONCILIATION", reason: "missing_clean_shutdown_receipt" },
    );

    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        initialState={initial}
        onClose={() => {}}
      />,
    );

    expect(screen.getByTestId("osm-procedural-veil")).toBeTruthy();
    expect(screen.getByTestId("osm-isolated-reconciliation")).toBeTruthy();
    expect(screen.getByTestId("osm-non-procedural-surface")).toBeTruthy();
    expect(screen.queryByTestId("osm-screen-manual")).toBeNull();
    expect(screen.queryByTestId("osm-screen-field-sheet")).toBeNull();
  });

  it("validates E.164 in Settings and runs non-billable preflight check", async () => {
    const initial = serviceManagerReducer(
      createInitialServiceManagerState(),
      { type: "NAVIGATE", screen: "settings" },
    );
    render(
      <ServiceManagerWorkspace
        accountScope={SCOPE}
        voicePlugin={new FakeServiceManagerVoicePlugin()}
        initialState={initial}
        onClose={() => {}}
      />,
    );

    const phoneInput = screen.getByPlaceholderText("+1 555 010 1234");
    fireEvent.change(phoneInput, { target: { value: "tel:+15551234567" } });
    expect(screen.getByTestId("osm-primary-phone-status").textContent).toContain("Remove URI schemes");

    fireEvent.change(phoneInput, { target: { value: "+1 (555) 010-4321" } });
    expect(screen.getByTestId("osm-primary-phone-status").textContent).toContain("+15550104321");

    fireEvent.click(screen.getByTestId("osm-preflight-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-preflight-report")).toBeTruthy();
    });
    expect(screen.getByTestId("osm-preflight-report").textContent).toContain("Non-Billable");
  });

  it("supports independent Shift vs Management report controls and revokes Shift without affecting Management", () => {
    let st = createInitialServiceManagerState();
    st = serviceManagerReducer(st, { type: "NAVIGATE", screen: "review" });

    // Preview, confirm, release both audiences independently
    st = serviceManagerReducer(st, {
      type: "SET_REPORT_PREVIEW",
      audience: "shift",
      previewId: "p-shift-1",
      previewDigest: "d-shift-1",
      renderedBytes: "Shift passdown",
      revision: 3,
    });
    st = serviceManagerReducer(st, { type: "CONFIRM_REPORT_CONTENT", audience: "shift" });
    st = serviceManagerReducer(st, {
      type: "RELEASE_REPORT",
      audience: "shift",
      previewId: "p-shift-1",
      grantGeneration: 1,
    });

    st = serviceManagerReducer(st, {
      type: "SET_REPORT_PREVIEW",
      audience: "management",
      previewId: "p-mgmt-1",
      previewDigest: "d-mgmt-1",
      renderedBytes: "Management report",
      revision: 3,
    });
    st = serviceManagerReducer(st, { type: "CONFIRM_REPORT_CONTENT", audience: "management" });
    st = serviceManagerReducer(st, {
      type: "RELEASE_REPORT",
      audience: "management",
      previewId: "p-mgmt-1",
      grantGeneration: 1,
    });

    expect(st.shiftReport.released).toBe(true);
    expect(st.managementReport.released).toBe(true);

    // Revoke Shift -> Shift grantGeneration bumps & released=false; Management stays released!
    st = serviceManagerReducer(st, {
      type: "REVOKE_REPORT",
      audience: "shift",
      revokedAtIso: "2026-12-20T15:00:00Z",
    });
    expect(st.shiftReport.released).toBe(false);
    expect(st.shiftReport.grantGeneration).toBe(2);
    expect(st.managementReport.released).toBe(true);

    // Stale pre-revocation release attempt is rejected
    st = serviceManagerReducer(st, {
      type: "RELEASE_REPORT",
      audience: "shift",
      previewId: "p-shift-1",
      grantGeneration: 1,
    });
    expect(st.shiftReport.released).toBe(false);
  });
});
