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
  applyHold,
  clearHold,
  createCv101CaseAFixture,
  createCv101CaseBFixture,
  createCv101MissingLiveFixture,
  createCv101SessionScope,
  createInitialHmiSessionState,
  evaluateCv101Turn,
  evaluateProvenanceState,
  explainCv101Stop,
  formatTelemetryCell,
  handleReconnect,
  isCv101HmiEnabled,
  loadDurableHold,
  openHmiSession,
  purgeSession,
  saveDurableHold,
  type Cv101HmiSessionState,
  type HmiTelemetrySample,
  type SimpleKeyValueStore,
} from "../cv101-hmi";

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
});
