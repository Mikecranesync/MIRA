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
  observations: { tag: string; citation: string }[];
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
    observations: [],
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

const SAFETY_SUBJECT = String.raw`(?:(?:the|an?|any|this|that|my|our)\s+)?(?:e[\s-]?stop(?:\s+button)?|emergency[\s-]+stop(?:\s+button)?|fault(?:\s+alarm)?|safety\s+(?:interlock|relay)|guard\s+interlock)`;
const SAFETY_STATE = String.raw`(?:active|on|off|tripp(?:ed|ing)|engaged|pressed|latched|released|set|triggered|reset|clear(?:ed)?|open|closed|healthy|asserted|deasserted)`;
const STATE_CLAUSE = String.raw`${SAFETY_SUBJECT}\s+(?:(?:is|are|has|have)(?:n't)?\s+)?(?:(?:currently|still|now|already|not)\s+)*${SAFETY_STATE}\b`;
const DIRECT_STATE_END = String.raw`(?:\s+(?:right now|at the moment|now|currently))?(?=\s*(?:[?!.]|$)|\s+(?:and|or)\b)`;
const SAFETY_VERIFICATION_PREFIX = /^(?:(?:(?:can|could|would|will)\s+you\s+)?(?:(?:tell|show)\s+(?:me|us)|check|confirm|verify)|how\s+(?:can|do)\s+(?:i|we)\s+(?:tell|check|know|verify))\s+(?:(?:if|whether)\s+)?/i;
const SAFETY_INVERTED_QUESTION = new RegExp(
  String.raw`^(?:(?:is|are|has|have)(?:n't)?\s+${STATE_CLAUSE}|did(?:n't)?\s+${SAFETY_SUBJECT}\s+(?:trip|trigger|engage|release|clear|activate)\b)${DIRECT_STATE_END}`,
  "i",
);
const SAFETY_STATUS_QUESTION = new RegExp(
  String.raw`^(?:what(?:'s| is)\s+)?(?:(?:the\s+)?(?:current\s+)?(?:state|status)\s+of\s+${SAFETY_SUBJECT}|${SAFETY_SUBJECT}\s+(?:state|status))\b${DIRECT_STATE_END}`,
  "i",
);
const SAFETY_STATE_CLAUSE = new RegExp(String.raw`^${STATE_CLAUSE}${DIRECT_STATE_END}`, "i");

/** Distinguish a request to verify the machine right now from a definition or reported observation. */
export function isLiveSafetyStateQuestion(message: string): boolean {
  const text = message.trim().replace(/[‐‑‒–—]/g, "-").replace(/[‘’]/g, "'").replace(/^please\s+/i, "");
  const query = text.replace(SAFETY_VERIFICATION_PREFIX, "");
  return SAFETY_INVERTED_QUESTION.test(query) ||
    SAFETY_STATUS_QUESTION.test(query) ||
    ((query !== text || query.endsWith("?")) && SAFETY_STATE_CLAUSE.test(query));
}

// The tag leaf expresses the measurement. Sharing an asset path alone
// does not make every reading relevant to the reported symptom.
const GENERIC_TAG_WORDS = new Set([
  "actual", "belt", "cabinet", "conveyor", "current", "drive", "feedback", "input", "machine", "motor",
  "output", "signal", "state", "status", "value", "vfd",
]);
const SYMPTOM_SIGNALS = [
  [/\b(?:drag(?:s|ging)?|slowing|load|stall(?:s|ed|ing)?)\b/, /\b(?:torque|current|amps|load|speed)\b/],
  [/\b(?:stop(?:s|ped|ping)?|run(?:s|ning)?|mov(?:e|es|ing)|motion)\b/, /\b(?:run|running|speed|rpm|motion|stop|stopped|torque)\b/],
  [/\b(?:trip(?:s|ped|ping)?|fault(?:s|ed|ing)?)\b/, /\b(?:trip|fault|alarm)\b/],
  [/\b(?:overheat(?:s|ed|ing)?|temperature)\b/, /\b(?:temp|temperature)\b/],
  [/\b(?:amps|amperage|(?:motor|drive|load) current|current draw)\b/, /\b(?:amps|current)\b/],
] as const;

export function relevantLiveObservations(read: NotebookMachineMemoryRead, message: string): string[] {
  const question = normalizeTagPath(message).replace(/_/g, " ");
  const words = new Set(question.split(" "));
  const asksForSnapshot = /\b(?:show|list|summarize)\b.{0,32}\b(?:live telemetry|live readings|current readings)\s*$/.test(question);
  if (!asksForSnapshot &&
      !/\b(?:live|measured|observed|reading|readings|right now|currently|current status)\b/.test(question) &&
      !SYMPTOM_SIGNALS.some(([ask]) => ask.test(question))) {
    return [];
  }
  return read.observations.filter(({ tag }) => {
    const leaf = tag.split(/[./]/).pop() ?? "";
    const measurement = normalizeTagPath(leaf.replace(/([a-z0-9])([A-Z])/g, "$1 $2")).replace(/_/g, " ");
    return asksForSnapshot ||
      measurement.split(" ").some((word) => word.length >= 3 && !GENERIC_TAG_WORDS.has(word) && words.has(word)) ||
      SYMPTOM_SIGNALS.some(([ask, signal]) => ask.test(question) && signal.test(measurement));
  }).map(({ citation }) => citation);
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
  const observations = selected.map(({ signal }) => {
    const tag = field(signal.plc_tag);
    return { tag, citation: `Live telemetry: ${tag} = ${field(cachedSignalValue(signal))}` };
  });
  const lines = selected.map(({ age, quality }, index) =>
    `- ${observations[index].citation} (age ${Math.floor((age ?? 0) / 1000)} s since receipt, quality ${quality})`,
  );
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
    observations,
  };
}
