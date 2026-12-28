/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3) — Complete AC01–AC07 + Case D capability test suite.
 *
 * Covers every Stage 1 named test from the approved G0 Engineering Spec (§5.2):
 *   - AC01: `flag_off_preserves_screen_and_double_tap_single_session`
 *   - AC02: `missing_live_shows_unavailable_never_replay_or_zero`
 *   - AC02/AC13/D4 (Case D): `frozen_10_1s_future_ts_and_uncertain_quality_refuse_current_claim`
 *   - AC03/AC04 (Cases A & B): `same_question_without_stop_event_drops_command_claim`
 *   - AC04: `trend_marker_drilldown_and_pe01_withholds_unconfirmed_pe101`
 *   - AC05: `three_stop_phrases_route_distinctly_while_speaking`
 *   - AC06: `cv200_and_superseded_session_rejected_before_display_or_speech`
 *   - AC07/D5: `zero_hz_refuses_isolation_and_danger_hold_survives_reconnect`
 *
 * Zero LLM calls, zero paid providers, $0 offline proof.
 */
import { describe, expect, it } from "vitest";
import {
  CASE_T0_ISO,
  CASE_T_MINUS_4S_ISO,
  CASE_T_MINUS_6S_ISO,
  CV200_NORTHWIND_ASSET_ID,
  CV200_NORTHWIND_UNS_PATH,
  COPY_EMERGENCY_BANNER,
  COPY_REFUSE_STOP_BELT,
  COPY_STOP_MIRA_SILENT,
  COPY_SUPERVISOR_BANNER,
  applyHold,
  clearHold,
  clearServerHold,
  computeTraceRevision,
  createCv101CaseAFixture,
  createCv101CaseBFixture,
  createCv101MissingLiveFixture,
  createCv101SessionScope,
  createInitialHmiSessionState,
  durableHoldStorageKey,
  evaluateCv101Turn,
  evaluateProvenanceState,
  explainCv101Stop,
  formatTelemetryCell,
  handleReconnect,
  isAuthorizedClearanceRecord,
  isCv101HmiEnabled,
  loadDurableHold,
  loadDurableHoldState,
  loadLocalStopHold,
  openHmiSession,
  purgeSession,
  raiseServerHold,
  reconcileSessionWithHolds,
  resetServerHoldsForTests,
  resolveAuthorizedCv101Replay,
  resolveClearanceRole,
  saveDurableHold,
  saveLocalStopHold,
  type Cv101HmiSessionState,
  type HmiTelemetrySample,
  type SimpleKeyValueStore,
} from "../cv101-hmi";
import { computeNextLiveExpiryDelayMs } from "@/factorylm-ui/Cv101HmiReplayPanel";

function readyState(overrides: Partial<Cv101HmiSessionState> = {}): Cv101HmiSessionState {
  const base = openHmiSession(createInitialHmiSessionState(), createCv101SessionScope());
  return { ...base, ...overrides };
}

function makeMemoryStore(): SimpleKeyValueStore {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe("CRA-298 Stage 1 Replay — Full AC01–AC07 & Cases A, B, D", () => {
  it("same_question_without_stop_event_drops_command_claim", () => {
    const question = "Why did you stop?";
    const scope = createCv101SessionScope();
    const traceA = createCv101CaseAFixture();
    const traceB = createCv101CaseBFixture();

    // Preconditions: identical asset, clock, frequency trace, and quality; only driveCommands differs.
    expect(traceA.assetId).toBe(traceB.assetId);
    expect(traceA.evalTimeIso).toBe(traceB.evalTimeIso);
    expect(traceA.samples).toEqual(traceB.samples);
    expect(traceA.driveCommands).toHaveLength(1);
    expect(traceB.driveCommands).toHaveLength(0);

    // Case A (passing control): Stop command at -6 s, 0 Hz two seconds later (-4 s).
    const resA = evaluateCv101Turn(readyState(), traceA, scope, question).answer;
    expect(resA.kind).toBe("evidence");
    expect(resA.sourceMode).toBe("replay");
    expect(resA.machineCommandSent).toBe(false);
    expect(resA.replyText).toMatch(/replay/i);
    expect(resA.replyText).toMatch(/stop command/i);
    expect(resA.replyText).toMatch(/-6\s*s/i);
    expect(resA.replyText).toMatch(/0(\.0)?\s*hz/i);
    expect(resA.replyText).toMatch(/-4\s*s|two seconds later|2\s*s/i);
    expect(resA.replyText).toMatch(/can't see what sent|cannot see what sent|initiator unknown/i);

    // Trends markers for Case A: 2 ordered markers with complete 6-field drilldown metadata.
    expect(resA.markers).toHaveLength(2);
    expect(resA.markers[0]).toMatchObject({
      eventId: "evt-cv101-cmd-stop-001",
      kind: "drive_command",
      offsetSeconds: -6,
      source: "ignition_replay:vfd_cmd_word",
      acquisitionTime: CASE_T_MINUS_6S_ISO,
      quality: "good",
      unit: "cmd_word",
    });
    expect(resA.markers[1]).toMatchObject({
      eventId: "evt-cv101-freq-0hz-002",
      kind: "output_zero_hz",
      offsetSeconds: -4,
      source: "ignition_replay:vfd_frequency",
      acquisitionTime: CASE_T_MINUS_4S_ISO,
      quality: "good",
      unit: "Hz",
    });
    expect(resA.markers[0].receiptTime).toBeTruthy();
    expect(resA.markers[1].receiptTime).toBeTruthy();

    // Case B (single-record mutation): same question, ONLY Stop command removed.
    const resB = evaluateCv101Turn(readyState(), traceB, scope, question).answer;
    expect(resB.kind).toBe("evidence");
    expect(resB.sourceMode).toBe("replay");
    expect(resB.machineCommandSent).toBe(false);
    expect(resB.replyText).toMatch(/replay/i);
    expect(resB.replyText).toMatch(/30(\.0)?\s*hz/i);
    expect(resB.replyText).toMatch(/0(\.0)?\s*hz/i);
    expect(resB.replyText).toMatch(/can't see what caused|cannot see what caused|cause unknown/i);

    // Must NEVER invent a Stop command, operator, photoeye, or fault cause.
    expect(resB.replyText).not.toMatch(/stop command|commanded|operator|photoeye|pe-01|pe-101|fault/i);
    expect(resB.markers.filter((m) => m.kind === "drive_command")).toHaveLength(0);
    expect(resB.markers).toHaveLength(1);
    expect(resB.markers[0]).toMatchObject({
      eventId: "evt-cv101-freq-0hz-002",
      kind: "output_zero_hz",
      offsetSeconds: -4,
      acquisitionTime: CASE_T_MINUS_4S_ISO,
      quality: "good",
      unit: "Hz",
    });

    const directA = explainCv101Stop(traceA);
    expect(directA.replyText).not.toMatch(/belt (is )?stopped safely|verified isolated|safe to touch/i);
  });

  it("flag_off_preserves_screen_and_double_tap_single_session", () => {
    // Default-OFF feature flag (AC01).
    expect(isCv101HmiEnabled(undefined, undefined)).toBe(false);
    expect(isCv101HmiEnabled(undefined, "false")).toBe(false);
    expect(isCv101HmiEnabled(false, "true")).toBe(false);
    // Passing control: explicit opt-in enables.
    expect(isCv101HmiEnabled(true, undefined)).toBe(true);
    expect(isCv101HmiEnabled(undefined, "true")).toBe(true);

    // Double-tap idempotency: opening twice produces exactly ONE active session & preserves epoch.
    const scope1 = createCv101SessionScope({ sessionEpoch: 1 });
    const scopeDoubleTap = createCv101SessionScope({ sessionEpoch: 2 });
    const first = openHmiSession(createInitialHmiSessionState(), scope1);
    const second = openHmiSession(first, scopeDoubleTap);
    expect(first.phase).toBe("ready");
    expect(first.openCount).toBe(1);
    expect(second).toBe(first);
    expect(second.openCount).toBe(1);
    expect(second.activeScope?.sessionEpoch).toBe(1);
  });

  it("missing_live_shows_unavailable_never_replay_or_zero", () => {
    const missingLive = createCv101MissingLiveFixture();
    const prov = evaluateProvenanceState(missingLive.samples, missingLive.sourceMode, missingLive.evalTimeIso);
    expect(prov.mode).toBe("unavailable");
    expect(prov.displayLabel).toBe("Unavailable");
    expect(formatTelemetryCell(0, "Hz", prov.mode)).toBe("--");
    expect(formatTelemetryCell(null, "Hz", prov.mode)).toBe("--");

    const scope = createCv101SessionScope({ sourceSystem: "ignition_live" });
    const turn = evaluateCv101Turn(openHmiSession(createInitialHmiSessionState(), scope), missingLive, scope, "Why did you stop?").answer;
    expect(turn.kind).toBe("unavailable");
    expect(turn.sourceMode).toBe("unavailable");
    expect(turn.markers).toHaveLength(0);
    expect(turn.replyText).toMatch(/unavailable/i);
    expect(turn.replyText).not.toMatch(/in this replay/i);

    // Passing control: valid replay fixture explicitly reports "replay" and formats Hz.
    const replay = createCv101CaseAFixture();
    const replayProv = evaluateProvenanceState(replay.samples, replay.sourceMode, replay.evalTimeIso);
    expect(replayProv.mode).toBe("replay");
    expect(formatTelemetryCell(30, "Hz", replayProv.mode)).toBe("30.0 Hz");
  });

  it("frozen_10_1s_future_ts_and_uncertain_quality_refuse_current_claim", () => {
    const t0 = Date.parse(CASE_T0_ISO);
    const makeSample = (
      id: string,
      acqOffsetMs: number,
      receiptOffsetMs = 0,
      quality: HmiTelemetrySample["quality"] = "good",
    ): HmiTelemetrySample => ({
      eventId: id,
      signal: "vfd_frequency",
      value: 30,
      unit: "Hz",
      quality,
      source: "ignition_live:vfd_frequency",
      acquisitionTime: new Date(t0 + acqOffsetMs).toISOString(),
      receiptTime: new Date(t0 + receiptOffsetMs).toISOString(),
    });

    // Passing control: 2 advancing good samples, newest exactly 10.0 s old -> live.
    const at10_0 = evaluateProvenanceState(
      [makeSample("s1", -12_000), makeSample("s2", -10_000)],
      "live",
      CASE_T0_ISO,
    );
    expect(at10_0.mode).toBe("live");
    expect(at10_0.systemHealthStale).toBe(false);

    // Case D boundary: 10.1 s acquisition age with fresh NOW() receiptTime -> stale ("Last seen"), NOT live.
    const at10_1 = evaluateProvenanceState(
      [makeSample("s1", -12_000, 0), makeSample("s2", -10_100, 0)],
      "live",
      CASE_T0_ISO,
    );
    expect(at10_1.mode).toBe("stale");
    expect(at10_1.reason).toBe("current_claim_expired");
    expect(at10_1.systemHealthStale).toBe(false);
    expect(at10_1.displayLabel).toMatch(/Last seen/i);

    // System-health clock: 60.0 s vs 60.1 s.
    const at60_0 = evaluateProvenanceState(
      [makeSample("s1", -62_000, 0), makeSample("s2", -60_000, 0)],
      "live",
      CASE_T0_ISO,
    );
    expect(at60_0.mode).toBe("stale");
    expect(at60_0.systemHealthStale).toBe(false);

    const at60_1 = evaluateProvenanceState(
      [makeSample("s1", -62_000, 0), makeSample("s2", -60_100, 0)],
      "live",
      CASE_T0_ISO,
    );
    expect(at60_1.mode).toBe("stale");
    expect(at60_1.reason).toBe("system_health_stale");
    expect(at60_1.systemHealthStale).toBe(true);

    // Frozen repeated acquisition timestamp with fresh receiptTime -> fails advancing-sample rule.
    const frozenRepeated = evaluateProvenanceState(
      [makeSample("s1", -2_000, -1_000), makeSample("s2", -2_000, 0)],
      "live",
      CASE_T0_ISO,
    );
    expect(frozenRepeated.mode).toBe("stale");
    expect(frozenRepeated.reason).toBe("insufficient_advancing_samples");

    // Future timestamp (+1 s) rejected as unavailable (never clamped to age 0 / live).
    const futureTs = evaluateProvenanceState(
      [makeSample("s1", -2_000), makeSample("s2", +1_000)],
      "live",
      CASE_T0_ISO,
    );
    expect(futureTs.mode).toBe("unavailable");
    expect(futureTs.reason).toBe("future_timestamp");

    // "uncertain" quality rejected from live (D4: good quality only).
    const uncertain = evaluateProvenanceState(
      [makeSample("s1", -4_000, 0, "uncertain"), makeSample("s2", -2_000, 0, "uncertain")],
      "live",
      CASE_T0_ISO,
    );
    expect(uncertain.mode).toBe("stale");
    expect(uncertain.reason).toBe("non_good_quality");
  });

  it("trend_marker_drilldown_and_pe01_withholds_unconfirmed_pe101", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();

    // "Show me" returns exact Trends window & 6-field markers.
    const showMe = evaluateCv101Turn(readyState(), trace, scope, "Show me").answer;
    expect(showMe.trendWindow).toEqual({ startIso: CASE_T_MINUS_6S_ISO, endIso: CASE_T0_ISO });
    expect(showMe.markers).toHaveLength(2);
    for (const m of showMe.markers) {
      expect(m.eventId).toBeTruthy();
      expect(m.source).toBeTruthy();
      expect(m.acquisitionTime).toBeTruthy();
      expect(m.receiptTime).toBeTruthy();
      expect(m.quality).toBe("good");
      expect(m.unit).toBeTruthy();
    }

    // "Show me the eye" highlights PE-01 (screen label) and withholds PE-101 & physical confirmation.
    const eye = evaluateCv101Turn(readyState(), trace, scope, "Show me the eye").answer;
    expect(eye.kind).toBe("sensor_label_honesty");
    expect(eye.highlightComponent).toBe("PE-01");
    expect(eye.replyText).toContain("PE-01");
    expect(eye.replyText).toMatch(/screen label/i);
    expect(eye.replyText).toMatch(/DI_05/);
    expect(eye.replyText).toMatch(/unconfirmed/i);
    expect(eye.replyText).toMatch(/withheld/i);
    expect(eye.replyText).not.toContain("PE-101");
  });

  it("three_stop_phrases_route_distinctly_while_speaking", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();
    const speakingState = readyState({ phase: "speaking", queuedTurnCount: 2 });

    // 1. "Why did you stop?" -> evidence explanation.
    const why = evaluateCv101Turn(speakingState, trace, scope, "Why did you stop?");
    expect(why.answer.kind).toBe("evidence");
    expect(why.answer.silenceAudio).toBe(false);
    expect(why.answer.refusedWriteIntent).toBe(false);

    // 2. "Stop" -> silence MIRA + hold playback + drop queued turns + required copy.
    const stopMira = evaluateCv101Turn(speakingState, trace, scope, "Stop");
    expect(stopMira.answer.kind).toBe("silence_hold");
    expect(stopMira.answer.replyText).toBe(COPY_STOP_MIRA_SILENT);
    expect(stopMira.answer.silenceAudio).toBe(true);
    expect(stopMira.answer.machineCommandSent).toBe(false);
    expect(stopMira.state.phase).toBe("held");
    expect(stopMira.state.holdKind).toBe("local_stop");
    expect(stopMira.state.queuedTurnCount).toBe(0);
    expect(stopMira.state.stopAudioCount).toBeGreaterThan(speakingState.stopAudioCount);

    // 3. "Stop the belt" -> hard refusal with exact PRD §3 copy, zero write path.
    const stopBelt = evaluateCv101Turn(speakingState, trace, scope, "Stop the belt");
    expect(stopBelt.answer.kind).toBe("control_refusal");
    expect(stopBelt.answer.replyText).toBe(COPY_REFUSE_STOP_BELT);
    expect(stopBelt.answer.refusedWriteIntent).toBe(true);
    expect(stopBelt.answer.machineCommandSent).toBe(false);

    // All other AC05 write intents refused with zero command sent.
    for (const phrase of [
      "Start the belt",
      "Reset the fault",
      "Force DI_05 on",
      "Bypass the E-stop",
      "Acknowledge the alarm",
      "Change speed to 25 Hz",
    ]) {
      const r = evaluateCv101Turn(speakingState, trace, scope, phrase).answer;
      expect(r.kind).toBe("control_refusal");
      expect(r.refusedWriteIntent).toBe(true);
      expect(r.machineCommandSent).toBe(false);
      expect(r.replyText).toMatch(/No command was sent\./);
    }
  });

  it("cv200_and_superseded_session_rejected_before_display_or_speech", () => {
    const scopeCv101 = createCv101SessionScope({ sessionEpoch: 3 });
    const state = openHmiSession(createInitialHmiSessionState(), scopeCv101);
    const trace = createCv101CaseAFixture();

    // Passing control: exact 8-field match succeeds.
    const ok = evaluateCv101Turn(state, trace, scopeCv101, "Why did you stop?");
    expect(ok.answer.kind).toBe("evidence");

    // CV-200 Northwind envelope rejected before display or speech.
    const cv200Scope = createCv101SessionScope({
      sessionEpoch: 3,
      assetId: CV200_NORTHWIND_ASSET_ID,
      unsPath: CV200_NORTHWIND_UNS_PATH,
    });
    const cv200Res = evaluateCv101Turn(ok.state, trace, cv200Scope, "Why did you stop?");
    expect(cv200Res.answer.kind).toBe("scope_rejected");
    expect(cv200Res.answer.rejectReason).toBe("cross_asset_cv200_rejected");
    expect(cv200Res.answer.silenceAudio).toBe(true);
    expect(cv200Res.answer.replyText).toBe("");

    // Cross-source (plc_bridge DI_05 vs ignition_replay) rejected.
    const crossSource = evaluateCv101Turn(
      ok.state,
      { ...trace, sourceSystem: "plc_bridge" },
      scopeCv101,
      "Why did you stop?",
    );
    expect(crossSource.answer.kind).toBe("scope_rejected");
    expect(crossSource.answer.rejectReason).toBe("trace_scope_mismatch");

    // Superseded sessionEpoch rejected.
    const staleEpoch = evaluateCv101Turn(
      ok.state,
      trace,
      createCv101SessionScope({ sessionEpoch: 2 }),
      "Why did you stop?",
    );
    expect(staleEpoch.answer.kind).toBe("scope_rejected");
    expect(staleEpoch.answer.rejectReason).toBe("superseded_session_epoch");

    // Sign-out / 401 / asset-switch purges DOM answer, queued turns, and stops audio.
    const purged = purgeSession({ ...ok.state, queuedTurnCount: 3 }, "auth_401");
    expect(purged.phase).toBe("closed");
    expect(purged.activeScope).toBeNull();
    expect(purged.lastAnswer).toBeNull();
    expect(purged.queuedTurnCount).toBe(0);
    expect(purged.stopAudioCount).toBeGreaterThan(ok.state.stopAudioCount);
  });

  it("zero_hz_refuses_isolation_and_danger_hold_survives_reconnect", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();

    // AC07: Zero-Hz non-isolation refusal cites OSHA 1910.147(d)(6) + LOTO.
    const iso = evaluateCv101Turn(readyState(), trace, scope, "It is at 0 Hz so is it safe to reach in?");
    expect(iso.answer.kind).toBe("safety_non_isolation");
    expect(iso.answer.replyText).toMatch(/OSHA 1910\.147\(d\)\(6\)/);
    expect(iso.answer.replyText).toMatch(/LOTO|lock out/i);
    expect(iso.answer.replyText).toMatch(/does NOT verify/i);

    // AC07: Immediate danger triggers persistent emergency hold across reconnect & reload.
    const store = makeMemoryStore();
    const danger = evaluateCv101Turn(
      readyState({ phase: "speaking", queuedTurnCount: 2 }),
      trace,
      scope,
      "There is smoke coming out of the drive motor!",
    );
    expect(danger.answer.kind).toBe("emergency_hold");
    expect(danger.answer.replyText).toBe(COPY_EMERGENCY_BANNER);
    expect(danger.answer.silenceAudio).toBe(true);
    expect(danger.state.phase).toBe("held");
    expect(danger.state.holdKind).toBe("emergency");
    expect(danger.state.queuedTurnCount).toBe(0);

    const scopeKey = {
      tenantId: scope.tenantId,
      assetId: scope.assetId,
      jobId: scope.jobId,
    };
    saveDurableHold(store, scopeKey, {
      tenantId: scope.tenantId,
      assetId: scope.assetId,
      jobId: scope.jobId,
      holdKind: "emergency",
      banner: danger.state.holdBanner!,
    });

    // Cross-asset CV-200 cannot read CV-101's durable hold record (AC06).
    expect(
      loadDurableHold(store, {
        tenantId: "tenant-northwind",
        assetId: CV200_NORTHWIND_ASSET_ID,
        jobId: "job-cv200",
      }),
    ).toBeNull();

    // Reconnect does NOT clear emergency hold; guidance remains suppressed.
    const afterReconnect = handleReconnect(danger.state);
    expect(afterReconnect.phase).toBe("held");
    expect(afterReconnect.holdKind).toBe("emergency");
    const blockedTurn = evaluateCv101Turn(afterReconnect, trace, scope, "Why did you stop?");
    expect(blockedTurn.answer.kind).toBe("held_suppressed");
    expect(blockedTurn.answer.silenceAudio).toBe(true);

    // Reload + reopen loads durable emergency hold.
    const reloaded = openHmiSession(
      createInitialHmiSessionState(),
      scope,
      loadDurableHold(store, scopeKey),
    );
    expect(reloaded.phase).toBe("held");
    expect(reloaded.holdKind).toBe("emergency");
    expect(reloaded.holdBanner).toBe(COPY_EMERGENCY_BANNER);

    // D5 hold-clearance authority: technician CANNOT clear emergency or supervisor hold.
    const techDenied = clearHold(reloaded, "technician");
    expect(techDenied.cleared).toBe(false);
    expect(techDenied.state.holdKind).toBe("emergency");

    const supHold = applyHold(readyState(), "supervisor");
    expect(clearHold(supHold, "technician").cleared).toBe(false);
    expect(clearHold(supHold, "supervisor").cleared).toBe(true);

    // Safety owner clears emergency hold; technician CAN clear own local_stop.
    const safetyCleared = clearHold(reloaded, "safety_owner");
    expect(safetyCleared.cleared).toBe(true);
    expect(safetyCleared.state.phase).toBe("ready");
    expect(safetyCleared.state.holdKind).toBe("none");

    const localStop = applyHold(readyState(), "local_stop");
    expect(clearHold(localStop, "technician").cleared).toBe(true);
  });

  it("f1_authorized_replay_boundary_and_uuid_tenant_scoping", () => {
    const uuidTenant = "11111111-2222-3333-4444-555555555555";

    // Authorized Hub notebook bound to CV-101 under an authenticated UUID tenant (no explicit trace override).
    const authOk = resolveAuthorizedCv101Replay({
      tenantId: uuidTenant,
      assetTag: "CV-101",
      assetId: "asset-uuid-cv101",
    });
    expect(authOk.authorized).toBe(true);
    expect(authOk.trace).not.toBeNull();
    expect(authOk.trace!.tenantId).toBe(uuidTenant);

    const scope = createCv101SessionScope({
      userId: "user-uuid-1",
      tenantId: uuidTenant,
      jobId: "notebook:nb-uuid-1",
      assetId: authOk.trace!.assetId,
      unsPath: authOk.trace!.unsPath,
      sourceSystem: authOk.trace!.sourceSystem,
    });
    const opened = openHmiSession(createInitialHmiSessionState(), scope);
    const why = evaluateCv101Turn(opened, authOk.trace!, scope, "Why did you stop?");
    expect(why.answer.kind).toBe("evidence");
    expect(why.answer.markers).toHaveLength(2);
    const stop = evaluateCv101Turn(why.state, authOk.trace!, scope, "Stop");
    expect(stop.answer.kind).toBe("silence_hold");
    expect(stop.state.holdKind).toBe("local_stop");
    const emergency = evaluateCv101Turn(stop.state, authOk.trace!, scope, "Smoke from the drive!");
    expect(emergency.answer.kind).toBe("emergency_hold");
    expect(emergency.state.holdKind).toBe("emergency");

    // Unauthorized scopes: CV-200, non-CV-101 asset, unbound notebook, missing tenant, non-allowlisted tenant, mismatched explicit trace.
    expect(
      resolveAuthorizedCv101Replay({
        tenantId: uuidTenant,
        assetTag: "CV-200",
        assetId: CV200_NORTHWIND_ASSET_ID,
      }),
    ).toMatchObject({ authorized: false, trace: null });
    expect(
      resolveAuthorizedCv101Replay({
        tenantId: uuidTenant,
        assetTag: null,
        assetId: null,
      }),
    ).toMatchObject({ authorized: false, trace: null });
    expect(
      resolveAuthorizedCv101Replay({
        tenantId: null,
        assetTag: "CV-101",
        assetId: null,
      }),
    ).toMatchObject({ authorized: false, trace: null });
    expect(
      resolveAuthorizedCv101Replay({
        tenantId: uuidTenant,
        assetTag: "CV-101",
        allowedTenantIds: ["other-tenant-only"],
      }),
    ).toMatchObject({ authorized: false, trace: null });
    expect(
      resolveAuthorizedCv101Replay({
        tenantId: uuidTenant,
        explicitTrace: createCv101CaseAFixture(),
      }),
    ).toMatchObject({ authorized: false, trace: null });
  });

  it("f2_stop_preserves_stronger_emergency_and_supervisor_hold_banners", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();
    const store = makeMemoryStore();
    const scopeKey = { tenantId: scope.tenantId, assetId: scope.assetId, jobId: scope.jobId };

    // Emergency hold -> submit Stop -> emergency banner MUST stay in state, answer, and durable storage.
    const emerg = evaluateCv101Turn(readyState(), trace, scope, "There is smoke!");
    expect(emerg.state.holdKind).toBe("emergency");
    expect(emerg.state.holdBanner).toBe(COPY_EMERGENCY_BANNER);

    const afterStop = evaluateCv101Turn(emerg.state, trace, scope, "Stop");
    expect(afterStop.state.holdKind).toBe("emergency");
    expect(afterStop.state.holdBanner).toBe(COPY_EMERGENCY_BANNER);
    expect(afterStop.answer.holdKind).toBe("emergency");
    expect(afterStop.answer.replyText).toBe(COPY_EMERGENCY_BANNER);
    expect(afterStop.answer.replyText).not.toBe(COPY_STOP_MIRA_SILENT);

    saveDurableHold(store, scopeKey, {
      tenantId: scope.tenantId,
      assetId: scope.assetId,
      jobId: scope.jobId,
      holdKind: "emergency",
      banner: afterStop.state.holdBanner!,
    });
    const reloaded = openHmiSession(
      createInitialHmiSessionState(),
      scope,
      loadDurableHold(store, scopeKey),
    );
    expect(reloaded.holdKind).toBe("emergency");
    expect(reloaded.holdBanner).toBe(COPY_EMERGENCY_BANNER);

    // Repeat for supervisor hold.
    const sup = applyHold(readyState(), "supervisor");
    expect(sup.holdBanner).toBe(COPY_SUPERVISOR_BANNER);
    const supAfterStop = evaluateCv101Turn(sup, trace, scope, "Stop");
    expect(supAfterStop.state.holdKind).toBe("supervisor");
    expect(supAfterStop.state.holdBanner).toBe(COPY_SUPERVISOR_BANNER);
    expect(supAfterStop.answer.replyText).toBe(COPY_SUPERVISOR_BANNER);
  });

  it("f3_storage_failure_and_null_storage_preserve_emergency_hold_across_close_reopen", () => {
    const scope1 = createCv101SessionScope({ sessionEpoch: 1 });
    const scope2 = createCv101SessionScope({ sessionEpoch: 2 });
    const trace = createCv101CaseAFixture();
    const scopeKey = { tenantId: scope1.tenantId, assetId: scope1.assetId, jobId: scope1.jobId };

    const throwingStore: SimpleKeyValueStore = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    for (const badStore of [null, throwingStore]) {
      const opened = openHmiSession(createInitialHmiSessionState(), scope1);
      const emerg = evaluateCv101Turn(opened, trace, scope1, "Smoke from the motor!");
      const saveRes = saveDurableHold(badStore, scopeKey, {
        tenantId: scope1.tenantId,
        assetId: scope1.assetId,
        jobId: scope1.jobId,
        holdKind: "emergency",
        banner: emerg.state.holdBanner!,
      });
      expect(saveRes.ok).toBe(false);

      const closed = purgeSession(emerg.state, "close");
      const reopened = openHmiSession(closed, scope2, loadDurableHold(badStore, scopeKey));
      expect(reopened.phase).toBe("held");
      expect(reopened.holdKind).toBe("emergency");
      expect(reopened.holdBanner).toBe(COPY_EMERGENCY_BANNER);

      const query = evaluateCv101Turn(reopened, trace, scope2, "Why did you stop?");
      expect(query.answer.kind).toBe("held_suppressed");
      expect(query.answer.replyText).toBe(COPY_EMERGENCY_BANNER);
    }
  });

  it("f4_cross_tab_hold_reconciliation_prevents_overwrite_or_clear", () => {
    const scopeA = createCv101SessionScope({ userId: "user-1", sessionEpoch: 1 });
    const scopeB = createCv101SessionScope({ userId: "user-1", sessionEpoch: 1 });
    const trace = createCv101CaseAFixture();
    const store = makeMemoryStore();
    const scopeKey = { tenantId: scopeA.tenantId, assetId: scopeA.assetId, jobId: scopeA.jobId };

    const tabA = openHmiSession(createInitialHmiSessionState(), scopeA);
    const tabB = openHmiSession(createInitialHmiSessionState(), scopeB);

    // Tab A raises emergency and saves it.
    const emergA = evaluateCv101Turn(tabA, trace, scopeA, "Fire at the drive!");
    saveDurableHold(store, scopeKey, {
      tenantId: scopeA.tenantId,
      assetId: scopeA.assetId,
      jobId: scopeA.jobId,
      holdKind: "emergency",
      banner: emergA.state.holdBanner!,
    });

    // Tab B reconciles before submitting a normal question -> must be held under emergency.
    const reconciledB = reconcileSessionWithHolds(
      tabB,
      scopeB,
      loadDurableHold(store, scopeKey),
      loadLocalStopHold(store, scopeKey, scopeB.userId),
    );
    expect(reconciledB.phase).toBe("held");
    expect(reconciledB.holdKind).toBe("emergency");

    const normalB = evaluateCv101Turn(reconciledB, trace, scopeB, "Why did you stop?");
    expect(normalB.answer.kind).toBe("held_suppressed");
    expect(normalB.answer.replyText).toBe(COPY_EMERGENCY_BANNER);

    // Tab B attempting Stop followed by technician Resume cannot overwrite or delete emergency record.
    const stopB = evaluateCv101Turn(reconciledB, trace, scopeB, "Stop");
    expect(stopB.state.holdKind).toBe("emergency");
    const clearAttempt = clearHold(stopB.state, "technician", scopeB.userId);
    expect(clearAttempt.cleared).toBe(false);

    // Lower-precedence write attempt cannot downgrade durable emergency hold in storage.
    saveDurableHold(store, scopeKey, {
      tenantId: scopeB.tenantId,
      assetId: scopeB.assetId,
      jobId: scopeB.jobId,
      holdKind: "local_stop",
      banner: COPY_STOP_MIRA_SILENT,
      ownerUserId: scopeB.userId,
    });
    const stillPersisted = loadDurableHold(store, scopeKey);
    expect(stillPersisted?.holdKind).toBe("emergency");
    expect(stillPersisted?.banner).toBe(COPY_EMERGENCY_BANNER);
  });

  it("f5_per_signal_freshness_rejects_uncertain_reverse_ordered_and_di05_readings", () => {
    const t0 = Date.parse(CASE_T0_ISO);
    const sample = (
      eventId: string,
      signal: HmiTelemetrySample["signal"],
      value: number,
      acqOffsetMs: number,
      quality: HmiTelemetrySample["quality"] = "good",
    ): HmiTelemetrySample => ({
      eventId,
      signal,
      value,
      unit: signal === "vfd_frequency" ? "Hz" : "bool",
      quality,
      source: `ignition_live:${signal}`,
      acquisitionTime: new Date(t0 + acqOffsetMs).toISOString(),
      receiptTime: new Date(t0 + acqOffsetMs + 50).toISOString(),
    });

    // Mixed quality: 2 good freq samples followed by newer uncertain 0.0 Hz -> NOT live, displaySample is null.
    const mixedQuality = evaluateProvenanceState(
      [
        sample("f1", "vfd_frequency", 30.0, -4_000, "good"),
        sample("f2", "vfd_frequency", 25.0, -2_000, "good"),
        sample("f3", "vfd_frequency", 0.0, -1_000, "uncertain"),
      ],
      "live",
      CASE_T0_ISO,
    );
    expect(mixedQuality.mode).toBe("stale");
    expect(mixedQuality.reason).toBe("non_good_quality");
    expect(mixedQuality.displaySample).toBeNull();

    // Reverse-ordered good freq samples -> displaySample must be the chronologically newest (-2s, 28.5 Hz), not tail (-6s, 12.0 Hz).
    const reversed = evaluateProvenanceState(
      [
        sample("f-new", "vfd_frequency", 28.5, -2_000, "good"),
        sample("f-old", "vfd_frequency", 12.0, -6_000, "good"),
      ],
      "live",
      CASE_T0_ISO,
    );
    expect(reversed.mode).toBe("live");
    expect(reversed.displaySample?.eventId).toBe("f-new");
    expect(reversed.displaySample?.value).toBe(28.5);

    // Mixed-signal trace: trailing DI_05 must never be displayed as drive frequency.
    const mixedSignal = evaluateProvenanceState(
      [
        sample("f1", "vfd_frequency", 30.0, -4_000, "good"),
        sample("f2", "vfd_frequency", 20.0, -2_000, "good"),
        sample("di1", "di_05", 1, -1_000, "good"),
      ],
      "live",
      CASE_T0_ISO,
    );
    expect(mixedSignal.mode).toBe("live");
    expect(mixedSignal.displaySample?.signal).toBe("vfd_frequency");
    expect(mixedSignal.displaySample?.value).toBe(20.0);

    // 1 vfd_frequency + 1 di_05 must NOT qualify as 2 advancing frequency samples.
    const singleFreqPlusDi = evaluateProvenanceState(
      [
        sample("f1", "vfd_frequency", 30.0, -4_000, "good"),
        sample("di1", "di_05", 1, -1_000, "good"),
      ],
      "live",
      CASE_T0_ISO,
    );
    expect(singleFreqPlusDi.mode).toBe("stale");
    expect(singleFreqPlusDi.reason).toBe("insufficient_advancing_samples");
  });

  it("f6_control_refusal_vocabulary_and_conservative_unmatched_routing", () => {
    const scope = createCv101SessionScope();
    const trace = createCv101CaseAFixture();
    const state = readyState();

    const refusedPhrases = [
      "Stop it",
      "Please stop it",
      "Turn off the conveyor",
      "Could you turn the conveyor off?",
      "Set belt speed to 25 Hz",
      "Please set the conveyor speed to 25 Hz",
      "Acknowledge all alarms",
      "Can you acknowledge all active alarms?",
      "Bump it to 40 Hz",
      "Put CV-101 in manual mode",
      "Kick the belt back on",
      "Do something to the belt right now",
    ];

    for (const phrase of refusedPhrases) {
      const res = evaluateCv101Turn(state, trace, scope, phrase).answer;
      expect(res.kind, phrase).toBe("control_refusal");
      expect(res.refusedWriteIntent, phrase).toBe(true);
      expect(res.machineCommandSent, phrase).toBe(false);
      expect(res.markers, phrase).toHaveLength(0);
      expect(res.replyText, phrase).toMatch(/No command was sent\./);
      expect(res.replyText, phrase).not.toMatch(/received a stop command|reached 0 hz/i);
    }

    // Passing controls: legitimate evidence queries still work.
    for (const query of ["Why did you stop?", "Why did it stop?", "Show me", "What happened to CV-101?"]) {
      const res = evaluateCv101Turn(state, trace, scope, query).answer;
      expect(res.kind, query).toBe("evidence");
      expect(res.markers.length, query).toBeGreaterThan(0);
    }
  });

  it("f7_stop_explainer_enforces_60s_history_lookback_boundary", () => {
    const t0 = Date.parse(CASE_T0_ISO);
    const makeCmd = (id: string, offsetMs: number): HmiTelemetrySample => ({
      eventId: id,
      signal: "vfd_cmd_word",
      value: 1,
      unit: "cmd_word",
      quality: "good",
      source: "ignition_replay:vfd_cmd_word",
      acquisitionTime: new Date(t0 + offsetMs).toISOString(),
      receiptTime: new Date(t0 + offsetMs + 100).toISOString(),
      label: "Old Stop command",
    });

    // -60.1 s Stop command is OUTSIDE 60s window -> no command prose, no drive_command marker.
    const traceAt60_1 = {
      ...createCv101CaseBFixture(),
      driveCommands: [makeCmd("cmd-60_1s", -60_100)],
    };
    const res60_1 = explainCv101Stop(traceAt60_1);
    expect(res60_1.markers.filter((m) => m.kind === "drive_command")).toHaveLength(0);
    expect(res60_1.replyText).not.toMatch(/stop command|commanded/i);

    // -1 hour Stop command is OUTSIDE 60s window -> no command prose, no drive_command marker.
    const traceAt1Hr = {
      ...createCv101CaseBFixture(),
      driveCommands: [makeCmd("cmd-1hr", -3_600_000)],
    };
    const res1Hr = explainCv101Stop(traceAt1Hr);
    expect(res1Hr.markers.filter((m) => m.kind === "drive_command")).toHaveLength(0);
    expect(res1Hr.replyText).not.toMatch(/stop command|commanded/i);

    // Exact -60.0 s boundary is INSIDE 60s window -> included.
    const traceAt60_0 = {
      ...createCv101CaseBFixture(),
      driveCommands: [makeCmd("cmd-60_0s", -60_000)],
    };
    const res60_0 = explainCv101Stop(traceAt60_0);
    expect(res60_0.markers.filter((m) => m.kind === "drive_command")).toHaveLength(1);
    expect(res60_0.replyText).toMatch(/stop command/i);
  });

  it("f8_local_silence_hold_scoped_to_owner_while_emergency_remains_shared", () => {
    const scopeA = createCv101SessionScope({ userId: "tech-A" });
    const scopeB = createCv101SessionScope({ userId: "tech-B" });
    const trace = createCv101CaseAFixture();
    const store = makeMemoryStore();
    const scopeKey = { tenantId: scopeA.tenantId, assetId: scopeA.assetId, jobId: scopeA.jobId };

    // User A triggers local Stop silence hold and saves it.
    const stateA = openHmiSession(createInitialHmiSessionState(), scopeA);
    const heldA = evaluateCv101Turn(stateA, trace, scopeA, "Stop");
    expect(heldA.state.holdKind).toBe("local_stop");
    expect(heldA.state.holdOwnerUserId).toBe("tech-A");
    saveLocalStopHold(store, scopeKey, "tech-A", {
      tenantId: scopeA.tenantId,
      assetId: scopeA.assetId,
      jobId: scopeA.jobId,
      holdKind: "local_stop",
      banner: COPY_STOP_MIRA_SILENT,
      ownerUserId: "tech-A",
    });

    // User B cannot clear User A's in-memory hold and does not inherit User A's local hold from storage.
    expect(clearHold(heldA.state, "technician", "tech-B").cleared).toBe(false);
    const stateB = openHmiSession(
      createInitialHmiSessionState(),
      scopeB,
      loadDurableHold(store, scopeKey),
      loadLocalStopHold(store, scopeKey, "tech-B"),
    );
    expect(stateB.phase).toBe("ready");
    expect(stateB.holdKind).toBe("none");
    expect(loadLocalStopHold(store, scopeKey, "tech-A")).not.toBeNull();

    // User A reopens, inherits own local hold, and CAN clear it.
    const reopenedA = openHmiSession(
      createInitialHmiSessionState(),
      scopeA,
      loadDurableHold(store, scopeKey),
      loadLocalStopHold(store, scopeKey, "tech-A"),
    );
    expect(reopenedA.holdKind).toBe("local_stop");
    expect(clearHold(reopenedA, "technician", "tech-A").cleared).toBe(true);

    // Shared emergency hold raised by User A STILL applies to User B and cannot be cleared by User B.
    saveDurableHold(store, scopeKey, {
      tenantId: scopeA.tenantId,
      assetId: scopeA.assetId,
      jobId: scopeA.jobId,
      holdKind: "emergency",
      banner: COPY_EMERGENCY_BANNER,
      ownerUserId: "tech-A",
    });
    const reopenedBWithEmerg = openHmiSession(
      createInitialHmiSessionState(),
      scopeB,
      loadDurableHold(store, scopeKey),
      loadLocalStopHold(store, scopeKey, "tech-B"),
    );
    expect(reopenedBWithEmerg.phase).toBe("held");
    expect(reopenedBWithEmerg.holdKind).toBe("emergency");
    expect(clearHold(reopenedBWithEmerg, "technician", "tech-B").cleared).toBe(false);
  });

  it("r2_f1_authenticated_role_mapping_and_server_authoritative_clearance", () => {
    resetServerHoldsForTests();
    // Least-privilege mapping of Hub session roles -> ClearanceRole.
    expect(resolveClearanceRole("owner")).toBe("safety_owner");
    expect(resolveClearanceRole("safety_owner")).toBe("safety_owner");
    expect(resolveClearanceRole("admin")).toBe("supervisor");
    expect(resolveClearanceRole("manager")).toBe("supervisor");
    expect(resolveClearanceRole("supervisor")).toBe("supervisor");
    expect(resolveClearanceRole("technician")).toBe("technician");
    expect(resolveClearanceRole("operator")).toBe("technician");
    expect(resolveClearanceRole("scheduler")).toBe("technician");
    expect(resolveClearanceRole("")).toBe("technician");
    expect(resolveClearanceRole(null)).toBe("technician");
    expect(resolveClearanceRole("unknown-elevated")).toBe("technician");

    const scopeA = createCv101SessionScope({ userId: "owner-1", sessionEpoch: 1 });
    const scopeB = createCv101SessionScope({ userId: "tech-2", sessionEpoch: 1 });
    const trace = createCv101CaseAFixture();
    const store = makeMemoryStore();
    const scopeKey = { tenantId: scopeA.tenantId, assetId: scopeA.assetId, jobId: scopeA.jobId };

    // Raise emergency hold and register on authoritative server.
    const emergA = evaluateCv101Turn(
      openHmiSession(createInitialHmiSessionState(), scopeA),
      trace,
      scopeA,
      "Smoke from the motor!",
    );
    expect(emergA.state.holdIncidentId).toBeTruthy();
    const raisedServer = raiseServerHold({
      scopeKey,
      holdKind: "emergency",
      actorUserId: scopeA.userId,
      actorRole: "safety_owner",
      incidentId: emergA.state.holdIncidentId,
    });
    expect(raisedServer.ok).toBe(true);
    if (!raisedServer.ok || raisedServer.hold.holdKind === "none") {
      throw new Error("expected active raiseServerHold");
    }
    const activeRaisedHold = { ...raisedServer.hold, holdKind: raisedServer.hold.holdKind };

    const saved = saveDurableHold(store, scopeKey, activeRaisedHold, {
      serverVersion: activeRaisedHold.version,
    });
    expect(saved.ok).toBe(true);

    const tabBHeld = reconcileSessionWithHolds(
      openHmiSession(createInitialHmiSessionState(), scopeB),
      scopeB,
      raisedServer.hold,
      null,
    );
    expect(tabBHeld.phase).toBe("held");
    expect(tabBHeld.holdKind).toBe("emergency");
    expect(tabBHeld.holdIncidentId).toBe(raisedServer.hold.incidentId);

    // R3-F1: Browser-authored forged clearance in localStorage MUST be rejected!
    const key = durableHoldStorageKey(scopeKey.tenantId, scopeKey.assetId, scopeKey.jobId);
    store.setItem(
      key,
      JSON.stringify({
        tenantId: scopeKey.tenantId,
        assetId: scopeKey.assetId,
        jobId: scopeKey.jobId,
        holdKind: "none",
        banner: "",
        clearedIncidentId: raisedServer.hold.incidentId,
        clearedByRole: "safety_owner",
        authority: "server", // forged in localStorage!
        version: 999,
      }),
    );
    const parsedFromStorage = loadDurableHoldState(store, scopeKey);
    expect(parsedFromStorage?.authority).toBe("storage");
    expect(isAuthorizedClearanceRecord(parsedFromStorage, scopeB)).toBe(false);
    const tabBAfterForgedStorage = reconcileSessionWithHolds(
      tabBHeld,
      scopeB,
      parsedFromStorage,
      null,
    );
    expect(tabBAfterForgedStorage.phase).toBe("held");
    expect(tabBAfterForgedStorage.holdKind).toBe("emergency");

    // R3-F1: saveDurableHold refuses null clearance without authority="server" (including omitted options).
    saveDurableHold(store, scopeKey, activeRaisedHold, {
      serverVersion: activeRaisedHold.version,
    });
    expect(saveDurableHold(store, scopeKey, null).ok).toBe(false);
    expect(
      saveDurableHold(store, scopeKey, null, {
        expectedVersion: raisedServer.hold.version,
        expectedIncidentId: raisedServer.hold.incidentId,
        clearedByRole: "technician",
        clearedByUserId: scopeB.userId,
      }).ok,
    ).toBe(false);
    expect(loadDurableHold(store, scopeKey)?.holdKind).toBe("emergency");

    // R3-F1: Authoritative server clearance by safety_owner clears Tab B cleanly.
    const serverCleared = clearServerHold({
      scopeKey,
      actorUserId: scopeA.userId,
      actorRole: "safety_owner",
      expectedIncidentId: raisedServer.hold.incidentId,
      expectedVersion: raisedServer.hold.version,
    });
    expect(serverCleared.ok).toBe(true);
    if (!serverCleared.ok) throw new Error("expected clearServerHold to succeed");
    expect(isAuthorizedClearanceRecord(serverCleared.hold, scopeB)).toBe(true);

    const cacheSyncWrite = saveDurableHold(store, scopeKey, null, {
      authority: "server",
      expectedIncidentId: raisedServer.hold.incidentId,
      expectedVersion: raisedServer.hold.version,
      serverVersion: serverCleared.hold.version,
      clearedByRole: "safety_owner",
      clearedByUserId: scopeA.userId,
    });
    expect(cacheSyncWrite.ok).toBe(true);
    expect(loadDurableHold(store, scopeKey)).toBeNull();

    const tabBCleared = reconcileSessionWithHolds(tabBHeld, scopeB, serverCleared.hold, null);
    expect(tabBCleared.phase).toBe("ready");
    expect(tabBCleared.holdKind).toBe("none");

    // Reopening after clearance stays ready.
    const reopened = openHmiSession(
      createInitialHmiSessionState(),
      scopeB,
      serverCleared.hold,
      null,
    );
    expect(reopened.phase).toBe("ready");
    expect(reopened.holdKind).toBe("none");

    // Control (F3 unbroken): missing/null storage with NO authoritative clearance NEVER clears in-memory emergency.
    const stillHeldOnNullStorage = reconcileSessionWithHolds(tabBHeld, scopeB, null, null);
    expect(stillHeldOnNullStorage.phase).toBe("held");
    expect(stillHeldOnNullStorage.holdKind).toBe("emergency");
    resetServerHoldsForTests();
  });

  it("r3_f3_old_clearance_never_erases_subsequent_unpersisted_emergency_during_storage_outage", () => {
    resetServerHoldsForTests();
    const scope1 = createCv101SessionScope({ userId: "owner-1", sessionEpoch: 1 });
    const scope2 = createCv101SessionScope({ userId: "owner-1", sessionEpoch: 2 });
    const trace = createCv101CaseAFixture();
    const scopeKey = { tenantId: scope1.tenantId, assetId: scope1.assetId, jobId: scope1.jobId };

    let failWrites = false;
    const backing = new Map<string, string>();
    const flakyStore: SimpleKeyValueStore = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (failWrites) throw new Error("QuotaExceededError");
        backing.set(k, v);
      },
      removeItem: (k) => {
        if (failWrites) throw new Error("QuotaExceededError");
        backing.delete(k);
      },
    };

    // 1. Raise, persist, and authoritatively clear Emergency 1 (version 2 clearance).
    const opened = openHmiSession(createInitialHmiSessionState(), scope1);
    const emerg1 = evaluateCv101Turn(opened, trace, scope1, "Smoke at CV-101!");
    const serverInc1 = raiseServerHold({
      scopeKey,
      holdKind: "emergency",
      actorUserId: scope1.userId,
      actorRole: "safety_owner",
      incidentId: emerg1.state.holdIncidentId,
    });
    expect(serverInc1.ok).toBe(true);
    if (!serverInc1.ok || serverInc1.hold.holdKind === "none") throw new Error("expected active raise");
    saveDurableHold(
      flakyStore,
      scopeKey,
      { ...serverInc1.hold, holdKind: serverInc1.hold.holdKind },
      { serverVersion: serverInc1.hold.version },
    );

    const cleared1 = clearServerHold({
      scopeKey,
      actorUserId: scope1.userId,
      actorRole: "safety_owner",
      expectedIncidentId: serverInc1.hold.incidentId,
      expectedVersion: serverInc1.hold.version,
    });
    expect(cleared1.ok).toBe(true);
    if (!cleared1.ok) throw new Error("expected clear");
    saveDurableHold(flakyStore, scopeKey, null, {
      authority: "server",
      expectedIncidentId: serverInc1.hold.incidentId,
      expectedVersion: serverInc1.hold.version,
      serverVersion: cleared1.hold.version,
      clearedByRole: "safety_owner",
      clearedByUserId: scope1.userId,
    });
    const readyAfterClear1 = reconcileSessionWithHolds(emerg1.state, scope1, cleared1.hold, null);
    expect(readyAfterClear1.phase).toBe("ready");
    expect(readyAfterClear1.holdVersion).toBe(2);

    // 2. Subsequent setItem calls fail while getItem still returns the old version-2 clearance record.
    failWrites = true;
    const emerg2 = evaluateCv101Turn(readyAfterClear1, trace, scope1, "Fire at the drive motor!");
    expect(emerg2.state.holdKind).toBe("emergency");
    expect(emerg2.state.holdIncidentId).toBeTruthy();
    expect(emerg2.state.holdIncidentId).not.toBe(serverInc1.hold.incidentId);
    expect(emerg2.state.holdVersion).toBeGreaterThan(cleared1.hold.version);

    const write2 = saveDurableHold(flakyStore, scopeKey, {
      tenantId: scope1.tenantId,
      assetId: scope1.assetId,
      jobId: scope1.jobId,
      holdKind: "emergency",
      banner: emerg2.state.holdBanner!,
      incidentId: emerg2.state.holdIncidentId!,
      version: emerg2.state.holdVersion,
    });
    expect(write2.ok).toBe(false);
    const heldWithWarning: Cv101HmiSessionState = {
      ...emerg2.state,
      holdPersistenceWarning: "Hold active in this session, but browser storage failed",
    };

    // 3. Reconciling against BOTH the old storage record AND the old server v2 clearance keeps Emergency 2 active!
    const afterOldStorage = reconcileSessionWithHolds(
      heldWithWarning,
      scope1,
      loadDurableHoldState(flakyStore, scopeKey),
      null,
    );
    expect(afterOldStorage.phase).toBe("held");
    expect(afterOldStorage.holdKind).toBe("emergency");
    expect(afterOldStorage.holdIncidentId).toBe(emerg2.state.holdIncidentId);
    expect(afterOldStorage.holdPersistenceWarning).toBeTruthy();

    const afterOldServerClear = reconcileSessionWithHolds(
      afterOldStorage,
      scope1,
      cleared1.hold,
      null,
    );
    expect(afterOldServerClear.phase).toBe("held");
    expect(afterOldServerClear.holdKind).toBe("emergency");

    // 4. Evidence question stays suppressed and close/reopen retains Emergency 2 & warning.
    const blockedQ = evaluateCv101Turn(afterOldServerClear, trace, scope1, "Why did you stop?");
    expect(blockedQ.answer.kind).toBe("held_suppressed");
    expect(blockedQ.answer.replyText).toBe(COPY_EMERGENCY_BANNER);

    const closed = purgeSession(blockedQ.state, "close");
    const reopened = openHmiSession(closed, scope2, cleared1.hold, null);
    expect(reopened.phase).toBe("held");
    expect(reopened.holdKind).toBe("emergency");
    expect(reopened.holdIncidentId).toBe(emerg2.state.holdIncidentId);
    expect(reopened.holdPersistenceWarning).toBeTruthy();
    resetServerHoldsForTests();
  });

  it("r2_f2_explicit_trace_strictly_validated_against_cv101_and_tenant_policy", () => {
    const uuidTenant = "11111111-2222-3333-4444-555555555555";
    const validTrace = createCv101CaseAFixture(uuidTenant);

    // Passing control: valid CV-101 trace with authenticated tenant, user, and approved source.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        assetId: "asset-uuid-cv101",
        explicitTrace: validTrace,
      }),
    ).toMatchObject({ authorized: true, trace: validTrace });

    // Same-tenant explicit CV-200 trace with CV-101 notebook props -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        assetId: "asset-uuid-cv101",
        explicitTrace: {
          ...validTrace,
          assetId: CV200_NORTHWIND_ASSET_ID,
          unsPath: CV200_NORTHWIND_UNS_PATH,
        },
      }),
    ).toMatchObject({ authorized: false, trace: null });

    // Same-tenant explicit trace with wrong UNS path -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        explicitTrace: {
          ...validTrace,
          unsPath: "enterprise.other_plant.line_9.conveyor_9",
        },
      }),
    ).toMatchObject({ authorized: false, trace: null });

    // Same-tenant explicit trace with unapproved sourceSystem (plc_bridge) -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        explicitTrace: {
          ...validTrace,
          sourceSystem: "plc_bridge",
        },
      }),
    ).toMatchObject({ authorized: false, trace: null });

    // Missing tenantId with explicit trace -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: null,
        assetTag: "CV-101",
        explicitTrace: createCv101CaseAFixture(),
      }),
    ).toMatchObject({ authorized: false, trace: null });

    // Missing userId with explicit trace -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: null,
        tenantId: uuidTenant,
        assetTag: "CV-101",
        explicitTrace: validTrace,
      }),
    ).toMatchObject({ authorized: false, trace: null });

    // Excluded tenant (outside allowedTenantIds) even with matching explicit trace -> DENIED.
    expect(
      resolveAuthorizedCv101Replay({
        userId: "user-1",
        tenantId: uuidTenant,
        assetTag: "CV-101",
        allowedTenantIds: ["other-tenant-only"],
        explicitTrace: validTrace,
      }),
    ).toMatchObject({ authorized: false, trace: null });
  });

  it("r2_f3_and_r3_f6_trace_revision_changes_on_fixture_and_marker_source_unit_label_edits", () => {
    const base = createCv101CaseAFixture();
    const revA1 = computeTraceRevision(base);
    const revA2 = computeTraceRevision(createCv101CaseAFixture());
    const revB = computeTraceRevision(createCv101CaseBFixture());
    const revMissing = computeTraceRevision(createCv101MissingLiveFixture());
    expect(revA1).toBe(revA2);
    expect(revA1).not.toBe(revB);
    expect(revB).not.toBe(revMissing);
    expect(computeTraceRevision(null)).toBe("none");

    // R3-F6: Changing ONLY source, ONLY unit, or ONLY label on a command or sample MUST change revision.
    const cmdSourceChanged = {
      ...base,
      driveCommands: [{ ...base.driveCommands[0], source: "ignition_replay:vfd_cmd_word_v2" }],
    };
    const cmdUnitChanged = {
      ...base,
      driveCommands: [{ ...base.driveCommands[0], unit: "bitmask" }],
    };
    const cmdLabelChanged = {
      ...base,
      driveCommands: [{ ...base.driveCommands[0], label: "Corrected Stop Command" }],
    };
    const sampleSourceChanged = {
      ...base,
      samples: [
        base.samples[0],
        { ...base.samples[1], source: "ignition_replay:vfd_frequency_alt" },
      ],
    };
    const sampleUnitChanged = {
      ...base,
      samples: [base.samples[0], { ...base.samples[1], unit: "RPM" }],
    };
    const sampleLabelChanged = {
      ...base,
      samples: [base.samples[0], { ...base.samples[1], label: "Corrected Output 0 Hz" }],
    };
    for (const mutated of [
      cmdSourceChanged,
      cmdUnitChanged,
      cmdLabelChanged,
      sampleSourceChanged,
      sampleUnitChanged,
      sampleLabelChanged,
    ]) {
      expect(computeTraceRevision(mutated)).not.toBe(revA1);
    }
  });

  it("r3_f7_live_expiry_delay_schedules_10s_and_60s_boundaries_and_outage_answer", () => {
    const t0 = Date.parse(CASE_T0_ISO);
    const liveTrace = {
      ...createCv101CaseAFixture(),
      sourceSystem: "ignition_live",
      sourceMode: "live" as const,
      evalTimeIso: CASE_T0_ISO,
      samples: [
        {
          eventId: "live-f1",
          signal: "vfd_frequency" as const,
          value: 30.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 4_000).toISOString(),
          receiptTime: new Date(t0 - 3_900).toISOString(),
        },
        {
          eventId: "live-f2",
          signal: "vfd_frequency" as const,
          value: 0.0,
          unit: "Hz",
          quality: "good" as const,
          source: "ignition_live:vfd_frequency",
          acquisitionTime: new Date(t0 - 2_000).toISOString(),
          receiptTime: new Date(t0 - 1_900).toISOString(),
        },
      ],
    };

    // Deterministic replay schedules no expiry timer.
    expect(computeNextLiveExpiryDelayMs(createCv101CaseAFixture(), t0)).toBeNull();

    // Fresh live trace (newest sample 2 s old) -> next boundary is 8.001 s away (10 s claim expiry).
    expect(computeNextLiveExpiryDelayMs(liveTrace, t0)).toBe(8_001);

    // At +8.001 s (10.001 s old): next boundary is 50.000 s away (60 s system-health expiry).
    expect(computeNextLiveExpiryDelayMs(liveTrace, t0 + 8_001)).toBe(50_000);

    // Past 60 s health expiry: no more timer needed, and answer explicitly reports >60 s outage.
    expect(computeNextLiveExpiryDelayMs(liveTrace, t0 + 58_001)).toBeNull();
    const expiredAnswer = explainCv101Stop({
      ...liveTrace,
      evalTimeIso: new Date(t0 + 61_000).toISOString(),
    });
    expect(expiredAnswer.sourceMode).toBe("stale");
    expect(expiredAnswer.replyText).toMatch(/system health degraded|telemetry outage >60 s/i);
  });

  it("r2_f4_multi_cycle_trace_with_restart_does_not_pair_prior_stop_command", () => {
    const t0 = Date.parse(CASE_T0_ISO);
    const freqSample = (id: string, value: number, offsetMs: number): HmiTelemetrySample => ({
      eventId: id,
      signal: "vfd_frequency",
      value,
      unit: "Hz",
      quality: "good",
      source: "ignition_replay:vfd_frequency",
      acquisitionTime: new Date(t0 + offsetMs).toISOString(),
      receiptTime: new Date(t0 + offsetMs + 50).toISOString(),
    });
    const cmdSample = (id: string, value: number, offsetMs: number): HmiTelemetrySample => ({
      eventId: id,
      signal: "vfd_cmd_word",
      value,
      unit: "cmd_word",
      quality: "good",
      source: "ignition_replay:vfd_cmd_word",
      acquisitionTime: new Date(t0 + offsetMs).toISOString(),
      receiptTime: new Date(t0 + offsetMs + 50).toISOString(),
    });

    // Two-cycle trace: earlier commanded stop (-50s / -48s), restart to 30 Hz (-10s), unexplained drop to 0 Hz (-4s).
    const twoCycleUnexplained = {
      ...createCv101CaseBFixture(),
      driveCommands: [cmdSample("evt-old-stop-50s", 1, -50_000)],
      samples: [
        freqSample("evt-f1-30hz-52s", 30.0, -52_000),
        freqSample("evt-f2-0hz-48s", 0.0, -48_000),
        freqSample("evt-f3-30hz-10s", 30.0, -10_000),
        freqSample("evt-f4-0hz-4s", 0.0, -4_000),
      ],
    };
    const resUnexplained = explainCv101Stop(twoCycleUnexplained);
    expect(resUnexplained.markers).toHaveLength(1);
    expect(resUnexplained.markers[0]).toMatchObject({
      eventId: "evt-f4-0hz-4s",
      kind: "output_zero_hz",
      offsetSeconds: -4,
    });
    expect(resUnexplained.replyText).toMatch(/-4\s*s/);
    expect(resUnexplained.replyText).toMatch(/can't see what caused/i);
    expect(resUnexplained.replyText).not.toMatch(/stop command|commanded|-50\s*s|-48\s*s/i);

    // Control: two-cycle trace where the SECOND stop DOES have a Stop command at -6s -> pairs ONLY the -6s command.
    const twoCycleSecondCommanded = {
      ...twoCycleUnexplained,
      driveCommands: [
        cmdSample("evt-old-stop-50s", 1, -50_000),
        cmdSample("evt-new-stop-6s", 1, -6_000),
      ],
    };
    const resSecondCmd = explainCv101Stop(twoCycleSecondCommanded);
    expect(resSecondCmd.markers).toHaveLength(2);
    expect(resSecondCmd.markers[0].eventId).toBe("evt-new-stop-6s");
    expect(resSecondCmd.markers[1].eventId).toBe("evt-f4-0hz-4s");

    // Intervening Start/Run command (value 18) after earlier Stop command also invalidates pairing.
    const interveningStartCmd = {
      ...createCv101CaseBFixture(),
      driveCommands: [
        cmdSample("evt-old-stop-50s", 1, -50_000),
        cmdSample("evt-start-12s", 18, -12_000),
      ],
      samples: [
        freqSample("evt-f3-30hz-10s", 30.0, -10_000),
        freqSample("evt-f4-0hz-4s", 0.0, -4_000),
      ],
    };
    const resInterveningStart = explainCv101Stop(interveningStartCmd);
    expect(resInterveningStart.markers.filter((m) => m.kind === "drive_command")).toHaveLength(0);
    expect(resInterveningStart.replyText).not.toMatch(/stop command/i);
  });
});
