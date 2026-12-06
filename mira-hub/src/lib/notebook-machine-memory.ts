import { conditionDisplayTitle } from "./anomaly-titles";
import { classifyTagFreshness, DEFAULT_FRESHNESS_WINDOW_S } from "./command-center-freshness";
import { MAX_LIVE_TAGS_IN_PROMPT } from "./machine-context-packet";
import { fetchLatestMachineDiffs, fetchLiveSignals, type LiveSignalRow, type MachineMemoryClient, type MachineMemoryDiff } from "./machine-memory";
import { cachedSignalValue } from "./machine-memory-response";
import { sanitizeMachineMemoryField } from "./machine-memory-sanitize";
import type { NotebookMachineMemorySnapshot } from "./notebook-chat-types";
import { normalizeTagPath } from "./normalize-tag-path";

const SIGNAL_LIMIT = 32;
const QUALITY = new Set(["good", "uncertain", "bad", "stale"]);

type Binding = { entityId: string; unsPath: string };

interface NotebookMachineMemoryRead {
  context: string;
  machineMemory: NotebookMachineMemorySnapshot;
  signalCount: number;
}

function emptyRead(
  freshness: "stale" | "unavailable",
  nowMs: number,
  ageSeconds: number | null,
  quality: string | null,
): NotebookMachineMemoryRead {
  return {
    context: `## live_telemetry\nFreshness: ${freshness}. Current machine values and machine state cannot be confirmed from telemetry.`,
    machineMemory: {
      freshness,
      ageSeconds,
      quality,
      observedAt: new Date(nowMs).toISOString(),
      sourceRunDiffId: null,
      anomaly: null,
      equipmentId: null,
    },
    signalCount: 0,
  };
}

export function unavailableNotebookMachineMemory(nowMs = Date.now()): NotebookMachineMemoryRead {
  return emptyRead("unavailable", nowMs, null, null);
}

function ageMs(value: unknown, nowMs: number): number | null {
  const timestamp = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  const age = nowMs - timestamp;
  return Number.isFinite(age) && age >= 0 ? age : null;
}

function readSignal(signal: LiveSignalRow, nowMs: number) {
  const quality = signal.latest_quality && QUALITY.has(signal.latest_quality) ? signal.latest_quality : null;
  const age = ageMs(signal.last_seen_at, nowMs);
  const timedFreshness = classifyTagFreshness(signal, nowMs);
  const stale = signal.simulated === false && (
    timedFreshness === "stale" || signal.freshness_status === "stale" || quality === "bad" || quality === "stale"
  );
  const live = signal.simulated === false && signal.freshness_status === "live" &&
    age !== null && timedFreshness === "live" && quality === "good" && cachedSignalValue(signal) !== null;
  return { signal, age, quality, stale, live };
}

function field(value: unknown): string {
  return sanitizeMachineMemoryField(typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value);
}

function recentDiffSignal(diff: MachineMemoryDiff, readings: ReturnType<typeof readSignal>[], nowMs: number) {
  if (typeof diff.diff_id !== "string" || typeof diff.tag_path !== "string" || !diff.tag_path) return null;
  const deltaAge = ageMs(diff.event_timestamp, nowMs);
  if (deltaAge === null || deltaAge > DEFAULT_FRESHNESS_WINDOW_S * 1000) return null;

  // Baselines use a raw path. Typed historian rules can use a mapped topic leaf.
  // An ambiguous leaf (including stale rows) is insufficient to link the two.
  const topic = normalizeTagPath(diff.tag_path);
  const exact = readings.filter(({ signal }) => normalizeTagPath(signal.plc_tag) === topic);
  const matching = exact.length > 0 ? exact : readings.filter(({ signal }) => {
    const leaf = signal.plc_tag.split(/[./]/).pop() ?? "";
    return normalizeTagPath(leaf) === topic;
  });
  return matching.length === 1 && matching[0].live ? matching[0] : null;
}

/** Latest trustworthy samples for the already-verified notebook binding.
 * Call within the same tenant's read-only context. Age means time since the
 * relay received a sample. A recent heartbeat can coexist with bad quality.
 */
export async function loadNotebookMachineMemory(
  client: MachineMemoryClient,
  tenantId: string,
  binding: Binding,
  nowMs?: number,
): Promise<NotebookMachineMemoryRead> {
  const rows = await fetchLiveSignals(client, tenantId, binding.unsPath, { approvedLimit: SIGNAL_LIMIT });
  const observedMs = nowMs ?? Date.now();
  const readings = rows.map((row) => readSignal(row, observedMs));
  const live = readings.filter((reading) => reading.live);
  const stale = readings.find((reading) => reading.stale);
  if (live.length === 0) {
    const latestReal = stale ?? readings.find((reading) => reading.signal.simulated === false);
    const age = latestReal?.age;
    return emptyRead(stale ? "stale" : "unavailable", observedMs, age == null ? null : Math.floor(age / 1000), latestReal?.quality ?? null);
  }

  const diffs = await fetchLatestMachineDiffs(client, tenantId, binding.unsPath);
  const linked = diffs.map((diff) => ({ diff, reading: recentDiffSignal(diff, readings, observedMs) }))
    .find(({ reading }) => reading !== null);
  const diff = linked?.diff;
  const anomaly = diff ? field(conditionDisplayTitle(
    typeof diff.diff_type === "string" ? diff.diff_type : null,
    String(diff.tag_path),
    typeof diff.title === "string" ? diff.title : null,
  )) : null;
  const related = linked?.reading;
  const ordered = related ? [related, ...live.filter((reading) => reading !== related)] : live;
  const selected = ordered.slice(0, MAX_LIVE_TAGS_IN_PROMPT);
  const lines = selected.map(({ signal, age, quality }) => {
    return `- ${field(signal.plc_tag)} = ${field(cachedSignalValue(signal))} (age ${Math.floor((age ?? 0) / 1000)} s since receipt, quality ${quality})`;
  });
  if (stale) lines.push("- Stale signal values were withheld. State for those signals is unconfirmed.");
  if (diff) {
    const timestamp = new Date(observedMs - (ageMs(diff.event_timestamp, observedMs) ?? 0)).toISOString();
    lines.push(`- run_diff recorded at ${timestamp}: ${anomaly}. Treat this as a recorded deviation from machine memory. A current fault or cause requires separate evidence.`);
  }

  const equipmentResult = diff ? await client.query(
    `SELECT id::text AS id
       FROM cmms_equipment
      WHERE tenant_id = $1::text AND id::text = $2
      LIMIT 1`,
    [tenantId, binding.entityId],
  ) : null;

  return {
    context: [
      "## live_telemetry",
      "These are read-only observations for the bound machine. Cite current readings as live_telemetry and the dated detection as run_diff. Preserve the recorded units and values. State when the units are unspecified. Keep these observations distinct from manual citations and your inference. Telemetry alone cannot verify a safe state.",
      ...lines,
    ].join("\n"),
    machineMemory: {
      freshness: "live",
      observedAt: new Date(observedMs).toISOString(),
      ageSeconds: Math.floor((live[0].age ?? 0) / 1000),
      quality: live[0].quality,
      sourceRunDiffId: typeof diff?.diff_id === "string" ? diff.diff_id : null,
      anomaly,
      equipmentId: equipmentResult?.rows[0]?.id === binding.entityId ? binding.entityId : null,
    },
    signalCount: selected.length,
  };
}
