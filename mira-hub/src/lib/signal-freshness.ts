/**
 * Pure signal freshness evaluation (#3161 parity) and canonical signal-event
 * normalization for both boolean and numeric/string/enum tag_events.
 *
 * No framework or database imports — safe for server routes and unit tests.
 */

import { formatTagValue } from "@/lib/gs10-display";

export type FreshnessStatus = "simulated" | "stale" | "live";

export type SignalValueType = "bool" | "int" | "float" | "string" | "enum";

export const VALID_SIGNAL_VALUE_TYPES: ReadonlySet<SignalValueType> = new Set([
  "bool",
  "int",
  "float",
  "string",
  "enum",
]);

const UNTRUSTWORTHY_QUALITY = new Set(["bad", "stale"]);

export const DEFAULT_MAX_AGE_SECONDS = 60;
export const MIN_WINDOW_MINUTES = 1;
export const MAX_WINDOW_MINUTES = 1440;

export interface EvaluateFreshnessInput {
  quality?: string | null;
  lastSeenAt?: Date | string | number | null;
  simulated?: boolean | null;
  now?: Date | string | number;
  maxAgeSeconds?: number;
}

export function toEpochMs(value: Date | string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function toIsoString(value: Date | string | number | null | undefined): string | null {
  const ms = toEpochMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Evaluate read-time freshness status with #3161 parity.
 *
 * - Simulated telemetry always returns `'simulated'` so provenance is never
 *   masked by staleness rules.
 * - Collector-declared `'bad'` or `'stale'` quality returns `'stale'`.
 * - Missing/unparseable `lastSeenAt` or age > `maxAgeSeconds * 1000` returns
 *   `'stale'` — preventing silent-stop staleness masquerading as `'live'` even
 *   when the DB column still reads `'live'`.
 */
export function evaluateFreshness({
  quality,
  lastSeenAt,
  simulated,
  now,
  maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
}: EvaluateFreshnessInput): FreshnessStatus {
  if (simulated) {
    return "simulated";
  }

  const normalizedQuality = typeof quality === "string" ? quality.trim().toLowerCase() : "";
  if (UNTRUSTWORTHY_QUALITY.has(normalizedQuality)) {
    return "stale";
  }

  const lastSeenMs = toEpochMs(lastSeenAt);
  if (lastSeenMs === null) {
    return "stale";
  }

  const nowMs = toEpochMs(now ?? Date.now()) ?? Date.now();
  const maxAgeMs = Number.isFinite(maxAgeSeconds)
    ? Math.max(0, maxAgeSeconds) * 1000
    : DEFAULT_MAX_AGE_SECONDS * 1000;

  if (nowMs - lastSeenMs > maxAgeMs) {
    return "stale";
  }

  return "live";
}

export function clampWindowMinutes(
  raw: string | number | null | undefined,
  fallback: number,
): number {
  if (raw === null || raw === undefined || raw === "") {
    return Math.min(MAX_WINDOW_MINUTES, Math.max(MIN_WINDOW_MINUTES, Math.trunc(fallback)));
  }
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) {
    return Math.min(MAX_WINDOW_MINUTES, Math.max(MIN_WINDOW_MINUTES, Math.trunc(fallback)));
  }
  return Math.min(MAX_WINDOW_MINUTES, Math.max(MIN_WINDOW_MINUTES, Math.trunc(parsed)));
}

export interface RawSignalEventRow {
  event_id?: string | null;
  tag_path: string;
  uns_path?: string | null;
  value: unknown;
  value_type?: string | null;
  quality?: string | null;
  source_system?: string | null;
  simulated?: boolean | null;
  event_timestamp?: Date | string | number | null;
  ingested_at?: Date | string | number | null;
  last_seen_at?: Date | string | number | null;
  poll_interval_ms?: number | string | null;
  clock_offset_s?: number | string | null;
  expected_freshness_seconds?: number | string | null;
  metadata?: Record<string, unknown> | null;
}

export interface NormalizeSignalEventOptions {
  now?: Date | string | number;
  maxAgeSeconds?: number;
}

export interface NormalizedSignalEvent {
  event_id: string | null;
  tag_path: string;
  uns_path: string | null;
  value_type: SignalValueType;
  raw_value: string | null;
  bool_value: boolean | null;
  numeric_value: number | null;
  unit: string | null;
  display: string;
  quality: string;
  source_system: string;
  simulated: boolean;
  event_timestamp: string | null;
  ingested_at: string | null;
  t: number | null;
  poll_interval_ms: number | null;
  clock_offset_s: number | null;
  freshness_status: FreshnessStatus;
}

function parseFiniteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parsePositiveNumber(v: unknown): number | null {
  const n = parseFiniteNumber(v);
  return n !== null && n > 0 ? n : null;
}

function parseBooleanValue(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (v === 1) return true;
    if (v === 0) return false;
    return null;
  }
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "on") return true;
    if (s === "false" || s === "0" || s === "off") return false;
  }
  return null;
}

function normalizeValueType(raw: string | null | undefined): SignalValueType {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_SIGNAL_VALUE_TYPES.has(s as SignalValueType)) {
    return s as SignalValueType;
  }
  return "string";
}

function asRecord(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return {};
}

/**
 * Normalize a raw `tag_events` row across all supported value types
 * (`bool`, `int`, `float`, `string`, `enum`), attaching engineering-unit
 * scaling for numeric tags, blind-spot `poll_interval_ms`, `clock_offset_s`,
 * provenance (`source_system`, `simulated`), and read-time `freshness_status`.
 */
export function normalizeSignalEventRow(
  row: RawSignalEventRow,
  options: NormalizeSignalEventOptions = {},
): NormalizedSignalEvent {
  const meta = asRecord(row.metadata);
  const tagPath = String(row.tag_path);
  const valueType = normalizeValueType(row.value_type);
  const quality =
    typeof row.quality === "string" && row.quality.trim() !== ""
      ? row.quality.trim().toLowerCase()
      : "good";
  const sourceSystem =
    typeof row.source_system === "string" && row.source_system.trim() !== ""
      ? row.source_system.trim()
      : "unknown";
  const simulated = Boolean(row.simulated);

  const rawValue =
    row.value === null || row.value === undefined ? null : String(row.value);

  let boolValue: boolean | null = null;
  let numericValue: number | null = null;
  let unit: string | null = null;
  let display = "—";

  if (valueType === "bool") {
    boolValue = parseBooleanValue(row.value);
    display = boolValue === null ? (rawValue ?? "—") : String(boolValue);
  } else if (valueType === "int" || valueType === "float") {
    const rawNum = parseFiniteNumber(row.value);
    if (rawNum !== null) {
      const formatted = formatTagValue(tagPath, rawNum);
      numericValue = formatted.numeric ?? rawNum;
      unit = formatted.unit;
      display = formatted.display;
    } else if (rawValue !== null) {
      display = rawValue;
    }
  } else {
    display = rawValue ?? "—";
  }

  const eventMs = toEpochMs(row.event_timestamp);
  const ingestedMs = toEpochMs(row.ingested_at);
  const pollIntervalMs = parsePositiveNumber(
    row.poll_interval_ms ?? meta.poll_interval_ms ?? meta.pollIntervalMs,
  );

  const explicitOffset = parseFiniteNumber(
    row.clock_offset_s ?? meta.clock_offset_s ?? meta.clockOffsetS,
  );
  const clockOffsetS =
    explicitOffset !== null
      ? explicitOffset
      : ingestedMs !== null && eventMs !== null
        ? Number(((ingestedMs - eventMs) / 1000).toFixed(3))
        : null;

  const rowMaxAge = parsePositiveNumber(
    row.expected_freshness_seconds ??
      meta.expected_freshness_seconds ??
      options.maxAgeSeconds,
  );

  const freshnessStatus = evaluateFreshness({
    quality,
    lastSeenAt: row.last_seen_at ?? row.ingested_at,
    simulated,
    now: options.now,
    maxAgeSeconds: rowMaxAge ?? options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS,
  });

  return {
    event_id: row.event_id ? String(row.event_id) : null,
    tag_path: tagPath,
    uns_path: row.uns_path ? String(row.uns_path) : null,
    value_type: valueType,
    raw_value: rawValue,
    bool_value: boolValue,
    numeric_value: numericValue,
    unit,
    display,
    quality,
    source_system: sourceSystem,
    simulated,
    event_timestamp: eventMs !== null ? new Date(eventMs).toISOString() : null,
    ingested_at: ingestedMs !== null ? new Date(ingestedMs).toISOString() : null,
    t: ingestedMs !== null ? ingestedMs / 1000 : null,
    poll_interval_ms: pollIntervalMs,
    clock_offset_s: clockOffsetS,
    freshness_status: freshnessStatus,
  };
}

export type TransitionKind = "rising_edge" | "falling_edge" | "value_changed";

export interface SignalTransition {
  tag_path: string;
  uns_path: string | null;
  value_type: SignalValueType;
  transition: TransitionKind;
  from_value: boolean | number | string | null;
  to_value: boolean | number | string | null;
  display_from: string;
  display_to: string;
  event_timestamp: string | null;
  ingested_at: string | null;
  t: number | null;
  quality: string;
  freshness_status: FreshnessStatus;
  poll_interval_ms: number | null;
  clock_offset_s: number | null;
  source_system: string;
  simulated: boolean;
}

function comparableValue(ev: NormalizedSignalEvent): boolean | number | string | null {
  if (ev.value_type === "bool") return ev.bool_value;
  if (ev.value_type === "int" || ev.value_type === "float") return ev.numeric_value;
  return ev.raw_value;
}

/**
 * Derive canonical state transitions (rising/falling edges for booleans,
 * value changes for numeric/string/enum tags) from chronologically ordered
 * normalized events.
 */
export function extractSignalTransitions(
  events: readonly NormalizedSignalEvent[],
): SignalTransition[] {
  const lastByTag = new Map<string, NormalizedSignalEvent>();
  const transitions: SignalTransition[] = [];

  for (const ev of events) {
    const prev = lastByTag.get(ev.tag_path);
    lastByTag.set(ev.tag_path, ev);
    if (!prev) continue;

    const fromVal = comparableValue(prev);
    const toVal = comparableValue(ev);
    if (fromVal === toVal) continue;

    let transition: TransitionKind = "value_changed";
    if (ev.value_type === "bool" && typeof fromVal === "boolean" && typeof toVal === "boolean") {
      transition = !fromVal && toVal ? "rising_edge" : "falling_edge";
    }

    transitions.push({
      tag_path: ev.tag_path,
      uns_path: ev.uns_path,
      value_type: ev.value_type,
      transition,
      from_value: fromVal,
      to_value: toVal,
      display_from: prev.display,
      display_to: ev.display,
      event_timestamp: ev.event_timestamp,
      ingested_at: ev.ingested_at,
      t: ev.t,
      quality: ev.quality,
      freshness_status: ev.freshness_status,
      poll_interval_ms: ev.poll_interval_ms,
      clock_offset_s: ev.clock_offset_s,
      source_system: ev.source_system,
      simulated: ev.simulated,
    });
  }

  return transitions;
}
