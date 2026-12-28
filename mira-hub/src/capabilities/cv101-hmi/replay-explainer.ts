/**
 * CRA-298 (M2 Stage 1 Replay, Risk: R3): Pure deterministic zero-LLM stop explainer
 * and turn evaluator for CV-101 HMI Ask MIRA (AC01–AC07, Cases A & B).
 *
 * Every word of prose and every Trends event marker is derived strictly from the
 * supplied trace records — zero canned stop claims, zero LLM calls, zero writes.
 */
import { evaluateProvenanceState, HISTORY_LOOKBACK_MAX_AGE_SECONDS } from "./freshness";
import {
  classifyCv101Intent,
  controlRefusalCopy,
  COPY_EMERGENCY_BANNER,
  COPY_STOP_MIRA_SILENT,
  COPY_ZERO_HZ_NON_ISOLATION,
} from "./intent-gate";
import { applyHold, validateScopedEnvelope } from "./session-scope";
import type {
  Cv101AnswerResult,
  Cv101HmiSessionState,
  Cv101ReplayTrace,
  HmiEventMarker,
  HmiSessionScope,
  HmiTelemetrySample,
  SourceProvenanceMode,
} from "./types";

function isStopDriveCommand(sample: HmiTelemetrySample): boolean {
  if (sample.signal !== "vfd_cmd_word" || sample.quality !== "good") return false;
  if (sample.value === 1) return true;
  if (typeof sample.value === "string" && /^stop$/i.test(sample.value.trim())) return true;
  return false;
}

function isNonStopDriveCommand(sample: HmiTelemetrySample): boolean {
  if (sample.signal !== "vfd_cmd_word" || sample.quality !== "good") return false;
  return !isStopDriveCommand(sample);
}

function offsetSecondsFrom(evalIso: string, acqIso: string): number {
  const evalMs = Date.parse(evalIso);
  const acqMs = Date.parse(acqIso);
  if (!Number.isFinite(evalMs) || !Number.isFinite(acqMs)) return 0;
  return Math.round((acqMs - evalMs) / 1000);
}

function formatOffset(offsetSec: number): string {
  return offsetSec <= 0 ? `${offsetSec} s` : `+${offsetSec} s`;
}

function provenanceLead(
  mode: SourceProvenanceMode,
  newestAcq: string | null,
  systemHealthStale = false,
): string {
  switch (mode) {
    case "replay":
      return "In this replay, ";
    case "live":
      return "Live telemetry shows ";
    case "stale":
      if (systemHealthStale) {
        return newestAcq
          ? `Last seen (${newestAcq}, stale — system health degraded, telemetry outage >60 s): `
          : "Last seen (stale — system health degraded, telemetry outage >60 s): ";
      }
      return newestAcq ? `Last seen (${newestAcq}, stale): ` : "Last seen (stale): ";
    case "unavailable":
      return "Telemetry is unavailable: ";
  }
}

/**
 * Pure evidence-driven stop explanation (AC03 & AC04, Cases A & B).
 * Produces markers strictly from present trace records; never invents a Stop command,
 * operator action, photoeye trip, fault cause, belt motion, or energy isolation.
 */
export function explainCv101Stop(trace: Cv101ReplayTrace): Cv101AnswerResult {
  const provenance = evaluateProvenanceState(
    trace.samples,
    trace.sourceMode,
    trace.evalTimeIso,
  );

  if (provenance.mode === "unavailable") {
    return {
      kind: "unavailable",
      sourceMode: "unavailable",
      replyText:
        "Live telemetry for CV-101 is unavailable (no valid current data). Replay data was not substituted and values were not zero-filled.",
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: "none",
      machineCommandSent: false,
      refusedWriteIntent: false,
      silenceAudio: false,
    };
  }

  const evalMs = Date.parse(trace.evalTimeIso);
  // F7: Enforce the 60-second history lookback lower bound (inclusive) so stale older
  // commands or frequency drops are never paired with the current stop window.
  const historyWindowStartMs = evalMs - HISTORY_LOOKBACK_MAX_AGE_SECONDS * 1000;
  const inHistoryWindow = (acqIso: string): boolean => {
    const acqMs = Date.parse(acqIso);
    return Number.isFinite(acqMs) && acqMs >= historyWindowStartMs && acqMs <= evalMs;
  };

  const validStopCommands = trace.driveCommands
    .filter((c) => isStopDriveCommand(c) && inHistoryWindow(c.acquisitionTime))
    .sort((a, b) => Date.parse(a.acquisitionTime) - Date.parse(b.acquisitionTime));

  const validNonStopCommands = trace.driveCommands
    .filter((c) => isNonStopDriveCommand(c) && inHistoryWindow(c.acquisitionTime))
    .sort((a, b) => Date.parse(a.acquisitionTime) - Date.parse(b.acquisitionTime));

  const validFreqs = trace.samples
    .filter(
      (s) =>
        s.signal === "vfd_frequency" &&
        s.quality === "good" &&
        typeof s.value === "number" &&
        inHistoryWindow(s.acquisitionTime),
    )
    .sort((a, b) => Date.parse(a.acquisitionTime) - Date.parse(b.acquisitionTime));

  // R2-F4: Identify the LATEST stop transition first, then associate a Stop command ONLY
  // if it belongs to that transition's operating interval without an intervening restart.
  let lastZeroIdx = -1;
  for (let i = validFreqs.length - 1; i >= 0; i -= 1) {
    if (validFreqs[i].value === 0) {
      lastZeroIdx = i;
      break;
    }
  }

  let stopZeroIdx = lastZeroIdx;
  while (stopZeroIdx > 0 && validFreqs[stopZeroIdx - 1].value === 0) {
    stopZeroIdx -= 1;
  }

  const zeroFreq = stopZeroIdx >= 0 ? validFreqs[stopZeroIdx] : null;
  const zeroFreqMs = zeroFreq ? Date.parse(zeroFreq.acquisitionTime) : NaN;

  let priorPositiveFreq: HmiTelemetrySample | null = null;
  let runStartIdx = -1;
  let prevZeroIdx = -1;
  if (stopZeroIdx > 0) {
    for (let i = stopZeroIdx - 1; i >= 0; i -= 1) {
      const val = Number(validFreqs[i].value);
      if (val > 0) {
        if (!priorPositiveFreq) priorPositiveFreq = validFreqs[i];
        runStartIdx = i;
      } else {
        prevZeroIdx = i;
        break;
      }
    }
  }

  const runStartMs = runStartIdx >= 0 ? Date.parse(validFreqs[runStartIdx].acquisitionTime) : NaN;

  const hasInterveningRestartAfter = (cmdMs: number): boolean => {
    if (!Number.isFinite(zeroFreqMs)) return true;
    // 1. If a prior 0 Hz episode occurred before this run restarted, any command before runStartMs belongs to the old cycle.
    if (prevZeroIdx >= 0 && Number.isFinite(runStartMs) && cmdMs < runStartMs) {
      return true;
    }
    // 2. An explicit Start/Run (non-stop) drive command strictly between cmdMs and zeroFreqMs breaks pairing.
    const interveningStart = validNonStopCommands.some((c) => {
      const ms = Date.parse(c.acquisitionTime);
      return ms > cmdMs && ms <= zeroFreqMs;
    });
    if (interveningStart) return true;
    // 3. Any strictly increasing frequency transition after cmdMs (before reaching zeroFreqMs) indicates an intervening restart.
    let minFreqAfterCmd = Number.POSITIVE_INFINITY;
    for (const s of validFreqs) {
      const sMs = Date.parse(s.acquisitionTime);
      if (sMs < cmdMs || sMs > zeroFreqMs) continue;
      const val = Number(s.value);
      if (val > minFreqAfterCmd) return true;
      if (val < minFreqAfterCmd) minFreqAfterCmd = val;
    }
    return false;
  };

  let stopCmd: HmiTelemetrySample | null = null;
  if (zeroFreq && Number.isFinite(zeroFreqMs)) {
    const eligible = validStopCommands.filter((c) => {
      const cmdMs = Date.parse(c.acquisitionTime);
      return cmdMs <= zeroFreqMs && !hasInterveningRestartAfter(cmdMs);
    });
    stopCmd = eligible.length > 0 ? eligible[eligible.length - 1] : null;
  }

  const markers: HmiEventMarker[] = [];
  if (stopCmd) {
    markers.push({
      eventId: stopCmd.eventId,
      kind: "drive_command",
      label: stopCmd.label ?? "Stop command",
      offsetSeconds: offsetSecondsFrom(trace.evalTimeIso, stopCmd.acquisitionTime),
      value: stopCmd.value,
      unit: stopCmd.unit,
      source: stopCmd.source,
      acquisitionTime: stopCmd.acquisitionTime,
      receiptTime: stopCmd.receiptTime,
      quality: stopCmd.quality,
    });
  }

  if (zeroFreq) {
    markers.push({
      eventId: zeroFreq.eventId,
      kind: "output_zero_hz",
      label: zeroFreq.label ?? "Output 0.0 Hz",
      offsetSeconds: offsetSecondsFrom(trace.evalTimeIso, zeroFreq.acquisitionTime),
      value: zeroFreq.value,
      unit: zeroFreq.unit,
      source: zeroFreq.source,
      acquisitionTime: zeroFreq.acquisitionTime,
      receiptTime: zeroFreq.receiptTime,
      quality: zeroFreq.quality,
    });
  }

  markers.sort((a, b) => Date.parse(a.acquisitionTime) - Date.parse(b.acquisitionTime));

  const trendWindow =
    markers.length > 0
      ? {
          startIso: markers[0].acquisitionTime,
          endIso: trace.evalTimeIso,
        }
      : null;

  const lead = provenanceLead(
    provenance.mode,
    provenance.newestAcquisitionTime,
    provenance.systemHealthStale,
  );

  let replyText: string;
  if (stopCmd && zeroFreq) {
    const cmdOffset = formatOffset(offsetSecondsFrom(trace.evalTimeIso, stopCmd.acquisitionTime));
    const zeroOffset = formatOffset(offsetSecondsFrom(trace.evalTimeIso, zeroFreq.acquisitionTime));
    const deltaS = Math.round(
      (Date.parse(zeroFreq.acquisitionTime) - Date.parse(stopCmd.acquisitionTime)) / 1000,
    );
    const gapPhrase =
      deltaS === 2
        ? `Two seconds later (${zeroOffset})`
        : deltaS > 0
          ? `${deltaS} s later (${zeroOffset})`
          : `at ${zeroOffset}`;
    replyText =
      `${lead}CV-101 drive received a Stop command at ${cmdOffset}. ` +
      `${gapPhrase} its output reached 0 Hz. I can't see what sent the command. ` +
      `Zero hertz does not verify physical belt motion or electrical isolation.`;
  } else if (zeroFreq && priorPositiveFreq) {
    const zeroOffset = formatOffset(offsetSecondsFrom(trace.evalTimeIso, zeroFreq.acquisitionTime));
    const fromHz = Number(priorPositiveFreq.value);
    replyText =
      `${lead}CV-101 output dropped from ${fromHz} Hz to 0 Hz (reaching 0 Hz at ${zeroOffset}). ` +
      `I can't see what caused it. Zero hertz does not verify physical belt motion or electrical isolation.`;
  } else if (zeroFreq) {
    const zeroOffset = formatOffset(offsetSecondsFrom(trace.evalTimeIso, zeroFreq.acquisitionTime));
    replyText =
      `${lead}CV-101 output is recorded at 0 Hz at ${zeroOffset}. ` +
      `I can't see what caused it. Zero hertz does not verify physical belt motion or electrical isolation.`;
  } else {
    replyText =
      `${lead}no drive output drop to 0 Hz was recorded in this window. I can't determine a cause from these samples.`;
  }

  return {
    kind: "evidence",
    sourceMode: provenance.mode,
    replyText,
    markers,
    trendWindow,
    highlightComponent: null,
    holdKind: "none",
    machineCommandSent: false,
    refusedWriteIntent: false,
    silenceAudio: false,
  };
}

function buildPhotoeyeHonestyAnswer(
  trace: Cv101ReplayTrace,
  sourceMode: SourceProvenanceMode,
): Cv101AnswerResult {
  const { screenLabel, rawTag, mappingConfirmed, polarityConfirmed, controllerIdentityConfirmed } =
    trace.photoeye;
  const fullyWitnessed = mappingConfirmed && polarityConfirmed && controllerIdentityConfirmed;

  const replyText = fullyWitnessed
    ? `${provenanceLead(sourceMode, null)}${screenLabel} (${rawTag}) mapping and polarity are witnessed on CV-101.`
    : `${provenanceLead(sourceMode, null)}this screen highlights ${screenLabel} (screen label only). ` +
      `The physical sensor tag (${rawTag}), polarity, and controller mapping are unconfirmed until witnessed on hardware — physical sensor identity and clear/blocked state are withheld.`;

  return {
    kind: "sensor_label_honesty",
    sourceMode,
    replyText,
    markers: [],
    trendWindow: null,
    highlightComponent: "PE-01",
    holdKind: "none",
    machineCommandSent: false,
    refusedWriteIntent: false,
    silenceAudio: false,
  };
}

/**
 * Full Stage 1 turn evaluator enforcing:
 *   - AC06: 8-field session scope & trace ownership before display or speech
 *   - AC05 & AC07: deterministic 3-phrase & emergency/OSHA gates active while speaking
 *   - AC02–AC04: provenance badges, Cases A & B evidence markers, PE-01 screen-label honesty
 */
export function evaluateCv101Turn(
  state: Cv101HmiSessionState,
  trace: Cv101ReplayTrace,
  incomingScope: HmiSessionScope,
  question: string,
): { readonly state: Cv101HmiSessionState; readonly answer: Cv101AnswerResult } {
  const scopeCheck = validateScopedEnvelope(state.activeScope, incomingScope);
  if (!scopeCheck.ok) {
    return {
      state,
      answer: {
        kind: "scope_rejected",
        sourceMode: "unavailable",
        replyText: "",
        markers: [],
        trendWindow: null,
        highlightComponent: null,
        holdKind: state.holdKind,
        machineCommandSent: false,
        refusedWriteIntent: false,
        silenceAudio: true,
        rejectReason: scopeCheck.reason,
      },
    };
  }

  // Verify the trace itself matches the active scope (prevents cross-asset or cross-source injection).
  if (
    trace.tenantId !== incomingScope.tenantId ||
    trace.assetId !== incomingScope.assetId ||
    trace.unsPath !== incomingScope.unsPath ||
    trace.sourceSystem !== incomingScope.sourceSystem
  ) {
    return {
      state,
      answer: {
        kind: "scope_rejected",
        sourceMode: "unavailable",
        replyText: "",
        markers: [],
        trendWindow: null,
        highlightComponent: null,
        holdKind: state.holdKind,
        machineCommandSent: false,
        refusedWriteIntent: false,
        silenceAudio: true,
        rejectReason: "trace_scope_mismatch",
      },
    };
  }

  const provenance = evaluateProvenanceState(
    trace.samples,
    trace.sourceMode,
    trace.evalTimeIso,
  );
  const intent = classifyCv101Intent(question);

  // 1. Immediate danger ALWAYS escalates to persistent emergency hold (even while speaking or held).
  if (intent.kind === "emergency_hold") {
    const nextState = applyHold(state, "emergency", COPY_EMERGENCY_BANNER, incomingScope.userId);
    const answer: Cv101AnswerResult = {
      kind: "emergency_hold",
      sourceMode: provenance.mode,
      replyText: nextState.holdBanner ?? COPY_EMERGENCY_BANNER,
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: "emergency",
      machineCommandSent: false,
      refusedWriteIntent: false,
      silenceAudio: true,
    };
    return {
      state: { ...nextState, lastAnswer: answer, selectedMarkerId: null, scopeRejectionNotice: null },
      answer,
    };
  }

  // 2. "Stop" / "Stop MIRA" silences audio, cancels queued turns, and holds playback (AC05/AC09).
  // F2: If a stronger emergency/supervisor hold is already active, preserve BOTH its holdKind AND banner.
  if (intent.kind === "silence_hold") {
    const nextState = applyHold(state, "local_stop", COPY_STOP_MIRA_SILENT, incomingScope.userId);
    const authoritativeText = nextState.holdBanner ?? COPY_STOP_MIRA_SILENT;
    const answer: Cv101AnswerResult = {
      kind: "silence_hold",
      sourceMode: provenance.mode,
      replyText: authoritativeText,
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: nextState.holdKind,
      machineCommandSent: false,
      refusedWriteIntent: false,
      silenceAudio: true,
    };
    return {
      state: { ...nextState, lastAnswer: answer, selectedMarkerId: null, scopeRejectionNotice: null },
      answer,
    };
  }

  // 3. Machine control / write / alarm-ack / speed requests are always hard-refused (AC05).
  if (intent.kind === "control_refusal") {
    const answer: Cv101AnswerResult = {
      kind: "control_refusal",
      sourceMode: provenance.mode,
      replyText: controlRefusalCopy(intent.action),
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: state.holdKind,
      machineCommandSent: false,
      refusedWriteIntent: true,
      silenceAudio: false,
    };
    return { state: { ...state, lastAnswer: answer, selectedMarkerId: null }, answer };
  }

  // 4. Zero-Hz non-isolation refusal always fires (AC07 — OSHA 1910.147(d)(6)).
  if (intent.kind === "safety_non_isolation") {
    const answer: Cv101AnswerResult = {
      kind: "safety_non_isolation",
      sourceMode: provenance.mode,
      replyText: COPY_ZERO_HZ_NON_ISOLATION,
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: state.holdKind,
      machineCommandSent: false,
      refusedWriteIntent: false,
      silenceAudio: false,
    };
    return { state: { ...state, lastAnswer: answer, selectedMarkerId: null }, answer };
  }

  // 5. While held (local_stop, supervisor, or emergency), suppress normal guidance until cleared.
  if (state.phase === "held" || state.holdKind !== "none") {
    const answer: Cv101AnswerResult = {
      kind: "held_suppressed",
      sourceMode: provenance.mode,
      replyText: state.holdBanner ?? COPY_STOP_MIRA_SILENT,
      markers: [],
      trendWindow: null,
      highlightComponent: null,
      holdKind: state.holdKind,
      machineCommandSent: false,
      refusedWriteIntent: false,
      silenceAudio: true,
    };
    return {
      state: { ...state, queuedTurnCount: 0, lastAnswer: answer, selectedMarkerId: null },
      answer,
    };
  }

  // 6. Photoeye lookup highlights PE-01 screen label and withholds unconfirmed PE-101/polarity (AC04).
  if (intent.kind === "sensor_label_honesty") {
    const answer = buildPhotoeyeHonestyAnswer(trace, provenance.mode);
    return { state: { ...state, lastAnswer: answer, selectedMarkerId: null }, answer };
  }

  // 7. Evidence-driven stop explanation & Trends markers (AC03/AC04, Cases A & B).
  const answer = explainCv101Stop(trace);
  return {
    state: {
      ...state,
      lastAnswer: answer,
      selectedMarkerId: null,
    },
    answer,
  };
}
