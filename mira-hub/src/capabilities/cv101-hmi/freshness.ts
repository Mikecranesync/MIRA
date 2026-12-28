/**
 * CRA-298 (AC02, D4 = Option 1, Case D): Strict 3-clock acquisition-time provenance evaluator.
 *
 * Clocks (PRD §5 & D4 Option 1 verbatim — no scan_verified_at contract in G0):
 *   1. Current spoken/displayed claim: >= 2 advancing good-quality samples, newest
 *      acquisition age <= 10.0 s. At 10.1 s, downgrade to "stale" ("Last seen ...").
 *   2. System health: separate 60.0 s stale threshold (stale at 60.1 s).
 *   3. History lookback: separate 60 s query window (never confused with "current").
 *
 * Hard rules:
 *   - Acquisition time ONLY (receiptTime / server NOW() can NEVER refresh old data).
 *   - Future acquisition timestamps (> evalTime) are rejected as "unavailable".
 *   - Only quality === "good" qualifies as "live" ("uncertain" and "bad" rejected).
 *   - Absent live feed returns "unavailable" with blank "--" (never replay or 0.0 Hz).
 */
import type {
  HmiTelemetrySample,
  ProvenanceEvaluation,
  SourceProvenanceMode,
} from "./types";

export const CURRENT_CLAIM_MAX_AGE_SECONDS = 10.0;
export const SYSTEM_HEALTH_MAX_AGE_SECONDS = 60.0;
export const HISTORY_LOOKBACK_MAX_AGE_SECONDS = 60.0;

function parseIsoMs(iso: string): number | null {
  if (!iso || typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function qualitySortRank(quality: HmiTelemetrySample["quality"]): number {
  // Put non-good samples AFTER good samples on equal acquisition timestamps so a
  // degraded reading at the newest timestamp is never masked by a good sample.
  return quality === "good" ? 0 : 1;
}

/**
 * Evaluates acquisition-time provenance for a single target signal (default: `vfd_frequency`)
 * and returns the exact validated `displaySample` to render (F5).
 */
export function evaluateProvenanceState(
  samples: readonly HmiTelemetrySample[],
  declaredSourceMode: "live" | "replay",
  evalTimeIso: string,
  targetSignal: HmiTelemetrySample["signal"] = "vfd_frequency",
): ProvenanceEvaluation {
  const evalMs = parseIsoMs(evalTimeIso);
  const signalSamples = samples.filter((s) => s.signal === targetSignal);

  if (declaredSourceMode === "replay") {
    const parsed = signalSamples
      .map((s) => ({ s, ms: parseIsoMs(s.acquisitionTime) }))
      .filter(
        (entry): entry is { s: HmiTelemetrySample; ms: number } =>
          entry.ms !== null && (evalMs === null || entry.ms <= evalMs),
      )
      .sort((a, b) => a.ms - b.ms || qualitySortRank(a.s.quality) - qualitySortRank(b.s.quality));
    const newest = parsed.length > 0 ? parsed[parsed.length - 1] : null;
    const ageS = newest && evalMs !== null ? (evalMs - newest.ms) / 1000 : null;
    const displaySample = newest && newest.s.quality === "good" ? newest.s : null;
    return {
      mode: "replay",
      reason: "explicit_replay",
      newestAcquisitionTime: newest ? newest.s.acquisitionTime : null,
      acquisitionAgeSeconds: ageS,
      systemHealthStale: false,
      displayLabel: "Replay",
      displaySample,
    };
  }

  if (evalMs === null || signalSamples.length === 0) {
    return {
      mode: "unavailable",
      reason: "missing_samples",
      newestAcquisitionTime: null,
      acquisitionAgeSeconds: null,
      systemHealthStale: true,
      displayLabel: "Unavailable",
      displaySample: null,
    };
  }

  const parsed: { sample: HmiTelemetrySample; acqMs: number }[] = [];
  for (const sample of signalSamples) {
    const acqMs = parseIsoMs(sample.acquisitionTime);
    if (acqMs === null) {
      return {
        mode: "unavailable",
        reason: "missing_samples",
        newestAcquisitionTime: null,
        acquisitionAgeSeconds: null,
        systemHealthStale: true,
        displayLabel: "Unavailable",
        displaySample: null,
      };
    }
    if (acqMs > evalMs) {
      return {
        mode: "unavailable",
        reason: "future_timestamp",
        newestAcquisitionTime: sample.acquisitionTime,
        acquisitionAgeSeconds: (evalMs - acqMs) / 1000,
        systemHealthStale: true,
        displayLabel: "Unavailable",
        displaySample: null,
      };
    }
    parsed.push({ sample, acqMs });
  }

  parsed.sort(
    (a, b) =>
      a.acqMs - b.acqMs || qualitySortRank(a.sample.quality) - qualitySortRank(b.sample.quality),
  );
  const newestOverall = parsed[parsed.length - 1];
  const overallAgeS = (evalMs - newestOverall.acqMs) / 1000;

  // F5: if the newest sample for this signal is uncertain or bad, NEVER claim Live
  // and NEVER display the degraded reading or pretend an older reading is current.
  if (newestOverall.sample.quality !== "good") {
    return {
      mode: "stale",
      reason: "non_good_quality",
      newestAcquisitionTime: newestOverall.sample.acquisitionTime,
      acquisitionAgeSeconds: overallAgeS,
      systemHealthStale: overallAgeS > SYSTEM_HEALTH_MAX_AGE_SECONDS,
      displayLabel: `Stale · Last seen ${newestOverall.sample.acquisitionTime}`,
      displaySample: null,
    };
  }

  const goodSamples = parsed.filter((p) => p.sample.quality === "good");
  const newestGood = goodSamples[goodSamples.length - 1];
  const goodAgeS = (evalMs - newestGood.acqMs) / 1000;
  const goodSystemHealthStale = goodAgeS > SYSTEM_HEALTH_MAX_AGE_SECONDS;

  // Require at least two strictly advancing acquisition timestamps among good samples for this signal.
  const distinctGoodTimestamps = new Set(goodSamples.map((p) => p.acqMs));
  if (distinctGoodTimestamps.size < 2) {
    return {
      mode: "stale",
      reason: "insufficient_advancing_samples",
      newestAcquisitionTime: newestGood.sample.acquisitionTime,
      acquisitionAgeSeconds: goodAgeS,
      systemHealthStale: goodSystemHealthStale,
      displayLabel: `Stale · Last seen ${newestGood.sample.acquisitionTime}`,
      displaySample: newestGood.sample,
    };
  }

  if (goodAgeS > SYSTEM_HEALTH_MAX_AGE_SECONDS) {
    return {
      mode: "stale",
      reason: "system_health_stale",
      newestAcquisitionTime: newestGood.sample.acquisitionTime,
      acquisitionAgeSeconds: goodAgeS,
      systemHealthStale: true,
      displayLabel: `Stale · Last seen ${newestGood.sample.acquisitionTime}`,
      displaySample: newestGood.sample,
    };
  }

  if (goodAgeS > CURRENT_CLAIM_MAX_AGE_SECONDS) {
    return {
      mode: "stale",
      reason: "current_claim_expired",
      newestAcquisitionTime: newestGood.sample.acquisitionTime,
      acquisitionAgeSeconds: goodAgeS,
      systemHealthStale: false,
      displayLabel: `Stale · Last seen ${newestGood.sample.acquisitionTime}`,
      displaySample: newestGood.sample,
    };
  }

  return {
    mode: "live",
    reason: "fresh_advancing_good",
    newestAcquisitionTime: newestGood.sample.acquisitionTime,
    acquisitionAgeSeconds: goodAgeS,
    systemHealthStale: false,
    displayLabel: "Live",
    displaySample: newestGood.sample,
  };
}

/** Never zero-fill missing or unavailable telemetry; always render blank "--". */
export function formatTelemetryCell(
  value: number | string | null | undefined,
  unit: string,
  mode: SourceProvenanceMode,
): string {
  if (mode === "unavailable" || value === null || value === undefined || value === "") {
    return "--";
  }
  if (typeof value === "number") {
    return `${value.toFixed(1)} ${unit}`.trim();
  }
  return `${value} ${unit}`.trim();
}
