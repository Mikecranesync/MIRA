import { conditionDisplayTitle } from "./anomaly-titles";
import { classifyTagFreshness, DEFAULT_FRESHNESS_WINDOW_S } from "./command-center-freshness";
import { MAX_LIVE_TAGS_IN_PROMPT } from "./machine-context-packet";
import { fetchLatestMachineDiffs, fetchLiveSignals, type LiveSignalRow, type MachineMemoryClient, type MachineMemoryDiff } from "./machine-memory";
import { cachedSignalValue } from "./machine-memory-response";
import { sanitizeMachineMemoryField } from "./machine-memory-sanitize";
import type { NotebookMachineMemoryObservation, NotebookMachineMemorySnapshot } from "./notebook-chat-types";
import { normalizeTagPath } from "./normalize-tag-path";

const SIGNAL_LIMIT = 32;
const QUALITY = new Set(["good", "uncertain", "bad", "stale"]);

type Binding = { entityId: string; unsPath: string };

export interface NotebookMachineMemoryObservationRecord extends NotebookMachineMemoryObservation {
  citation: string;
}

export interface NotebookMachineMemoryRead {
  context: string;
  machineMemory: NotebookMachineMemorySnapshot;
  observations: NotebookMachineMemoryObservationRecord[];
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

const MACHINE_PREPOSITION = String.raw`(?:on|for|at|in|of)`;
const MACHINE_QUALIFIER = String.raw`(?:\s+${MACHINE_PREPOSITION}\s+(?:(?:the|this|that|my|our)\s+)?[a-z0-9][a-z0-9/_-]*(?:\s+[a-z0-9][a-z0-9/_-]*){0,3})`;
const LEADING_MACHINE_QUALIFIER = new RegExp(
  String.raw`^(?:on|for|at|in)\s+(?:(?:the|this|that|my|our)\s+)?[a-z0-9][a-z0-9/_-]*(?:\s+[a-z0-9][a-z0-9/_-]*){0,3}\s*,\s*`,
  "i",
);
const SAFETY_SUBJECT = String.raw`(?:(?:the|an?|any|this|that|my|our)\s+)?(?:[a-z0-9][a-z0-9/_-]*'s\s+|(?:conveyor|machine|drive|line|pump|motor|press|cell|station|unit|panel)\s+)?(?:e[\s-]?stop(?:\s+button)?|emergency[\s-]+stop(?:\s+button)?|fault(?:\s+alarm)?|safety\s+(?:interlock|relay)|guard\s+interlock)`;
const SAFETY_STATE = String.raw`(?:active|on|off|down|up|in|out|pushed(?:\s+in)?|pulled(?:\s+out)?|depressed|hit|actuated|activated|deactivated|dropped(?:\s+out)?|tripp(?:ed|ing)|engaged|pressed|latched|released|set|triggered|reset|clear(?:ed)?|open|closed|healthy|faulted|ok|okay|safe|unsafe|asserted|deasserted)`;
const STATE_CLAUSE = String.raw`${SAFETY_SUBJECT}${MACHINE_QUALIFIER}?\s+(?:(?:is|are|has|have)(?:n't)?\s+)?(?:(?:currently|still|now|already|not|ever|just)\s+)*(?:(?:been|being)\s+)?(?:(?:currently|still|now|already|not)\s+)*${SAFETY_STATE}\b`;
const TIME_QUALIFIER = String.raw`(?:\s+(?:right now|at the moment|now|currently|yet))`;
const DIRECT_STATE_END = String.raw`(?:${MACHINE_QUALIFIER}|${TIME_QUALIFIER}){0,2}(?=\s*(?:[?!.]|$)|\s+(?:and|or)\b)`;
const SAFETY_VERIFICATION_PREFIX = /^(?:(?:(?:can|could|would|will)\s+you\s+)?(?:(?:tell|show)\s+(?:me|us)|check|confirm|verify)|how\s+(?:can|do)\s+(?:i|we)\s+(?:tell|check|know|verify))\s+(?:(?:if|whether)\s+)?/i;
const SAFETY_INVERTED_QUESTION = new RegExp(
  String.raw`^(?:(?:is|are|has|have)(?:n't)?\s+${STATE_CLAUSE}|did(?:n't)?\s+${SAFETY_SUBJECT}${MACHINE_QUALIFIER}?\s+(?:get\s+)?(?:trip|tripped|trigger|triggered|engage|engaged|press|pressed|push(?:\s+in)?|pushed(?:\s+in)?|hit|depress|depressed|release|released|clear|cleared|activate|activated|drop(?:\s+out)?|reset)\b)${DIRECT_STATE_END}`,
  "i",
);
const SAFETY_STATUS_QUESTION = new RegExp(
  String.raw`^(?:what(?:'s| is)\s+)?(?:(?:the\s+)?(?:current\s+)?(?:state|status)\s+of\s+${SAFETY_SUBJECT}|${SAFETY_SUBJECT}${MACHINE_QUALIFIER}?\s+(?:state|status))\b${DIRECT_STATE_END}`,
  "i",
);
const SAFETY_STATE_CLAUSE = new RegExp(String.raw`^${STATE_CLAUSE}${DIRECT_STATE_END}`, "i");

/** Distinguish a request to verify the machine right now from a definition or reported observation. */
export function isLiveSafetyStateQuestion(message: string): boolean {
  const text = message
    .trim()
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/^please\s+/i, "")
    .replace(LEADING_MACHINE_QUALIFIER, "");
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

const TELEMETRY_DIAGNOSIS_OVERCLAIM_RE =
  /\b(?:telemetry|snapshot|reading|readings|signal|signals|torque|current|amps|speed|temperature|run_diff|live\s+(?:data|memory|evidence))\b[^.!?\n]{0,80}\b(?:confirms?|proves?|establishes?|diagnos(?:es?|ed)|pinpoints?|shows?\s+(?:a|the|that)\s+(?:seized|failed|bad|worn|broken|damaged|faulty|root\s+cause)|indicates?\s+(?:a\s+)?(?:confirmed|definite|certain)\b)/i;
const LIVE_METADATA_LINE_RE =
  /^(?:[-*•]\s*)?(?:age|quality|received|captured|freshness|timestamp)\b[^.!?\n]*$/i;
const CITATION_MARKER_RE = /\[(\d+)\]/g;

export interface LiveAnswerGrounding {
  /** Validated live observations echoed verbatim in the answer. */
  matchedObservations: NotebookMachineMemoryObservation[];
  /** True only when every substantive non-observation sentence is backed by a verified manual
   *  citation (or snapshot metadata) and makes no unsupported telemetry-confirmed diagnosis claim. */
  supportsAnswerLiveBasis: boolean;
}

function sentenceHasValidCitation(sentence: string, emittedCitationIds: ReadonlySet<string>): boolean {
  if (emittedCitationIds.size === 0) return false;
  for (const match of sentence.matchAll(CITATION_MARKER_RE)) {
    if (emittedCitationIds.has(match[1])) return true;
  }
  return false;
}

/** Separate validated live observations from surrounding diagnostic prose so an echoed
 *  reading never certifies an unsupported root-cause diagnosis (#6353 R2 F3). */
export function evaluateLiveAnswerGrounding(
  read: NotebookMachineMemoryRead,
  relevantReadings: readonly string[],
  answerText: string,
  emittedCitationIds: ReadonlySet<string>,
): LiveAnswerGrounding {
  const relevantSet = new Set(relevantReadings);
  const byCitation = new Map<string, NotebookMachineMemoryObservation>();
  for (const obs of read.observations) {
    if (relevantSet.has(obs.citation)) {
      byCitation.set(obs.citation, {
        tag: obs.tag,
        value: obs.value,
        receivedAt: obs.receivedAt,
        ageSeconds: obs.ageSeconds,
        quality: obs.quality,
      });
    }
  }
  const matchedByTag = new Map<string, NotebookMachineMemoryObservation>();
  const remainingLines: string[] = [];
  for (const rawLine of answerText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const obs = byCitation.get(line);
    if (obs) {
      if (!matchedByTag.has(obs.tag)) matchedByTag.set(obs.tag, obs);
      continue;
    }
    remainingLines.push(line);
  }
  const matchedObservations = [...matchedByTag.values()];
  if (matchedObservations.length === 0) {
    return { matchedObservations: [], supportsAnswerLiveBasis: false };
  }

  const anomalyLower = read.machineMemory.anomaly?.toLowerCase() ?? null;
  let supportsAnswerLiveBasis = true;
  for (const line of remainingLines) {
    // Strip Markdown blockquote/callout, heading, and list prefixes so unsupported
    // diagnoses placed in headings or callouts are checked identically to body prose (#6353 R3 F3).
    const content = line
      .replace(/^(?:>\s*)+/, "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*•]\s+/, "")
      .trim();
    if (!content || /^---+$/.test(content)) continue;
    if (TELEMETRY_DIAGNOSIS_OVERCLAIM_RE.test(content)) {
      supportsAnswerLiveBasis = false;
      break;
    }
    if (LIVE_METADATA_LINE_RE.test(content)) continue;
    if (anomalyLower && /\brun_diff\b/i.test(content) && content.toLowerCase().includes(anomalyLower)) continue;
    const sentences = content.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    if (sentences.length === 0 || sentences.some((s) => !sentenceHasValidCitation(s, emittedCitationIds))) {
      supportsAnswerLiveBasis = false;
      break;
    }
  }
  return { matchedObservations, supportsAnswerLiveBasis };
}

const SAFETY_STATE_TAG_RE =
  /(?:^|[_./\s-])(?:e[_-]?stop|estop|emergency[_-]?stop|safety[_-]?(?:interlock|relay|stop|circuit|ok|status|state|fault)|guard[_-]?(?:interlock|door|switch|status|state)|fault(?:[_-]?(?:alarm|active|status|state|code|tripped|latch))?|alarm(?:[_-]?(?:active|status|state))?|interlock(?:[_-]?(?:status|state|ok|tripped))?|trip(?:ped)?)(?:$|[_./\s-])/i;

export function isSafetyStateTag(tag: string): boolean {
  const normalized = normalizeTagPath(tag);
  return SAFETY_STATE_TAG_RE.test(tag) || SAFETY_STATE_TAG_RE.test(normalized);
}

/** On local-verification turns, withhold safety-state readings (and any safety-state
 *  anomaly) from the snapshot before streaming or persistence while keeping safe
 *  capture metadata intact (#6353 R3 F7). */
export function snapshotWithoutSafetyStateReadings(
  snapshot: NotebookMachineMemorySnapshot,
): NotebookMachineMemorySnapshot {
  const safeObservations = snapshot.observations?.filter((obs) => !isSafetyStateTag(obs.tag));
  const hadSafetyAnomaly = Boolean(snapshot.anomaly && SAFETY_STATE_TAG_RE.test(snapshot.anomaly));
  const allRemoved = Boolean(snapshot.observations && snapshot.observations.length > 0 && (!safeObservations || safeObservations.length === 0));
  const next: NotebookMachineMemorySnapshot = {
    ...snapshot,
    ...(hadSafetyAnomaly || allRemoved
      ? { sourceRunDiffId: null, anomaly: null, equipmentId: null }
      : {}),
  };
  if (safeObservations && safeObservations.length > 0) {
    next.observations = safeObservations;
  } else {
    delete next.observations;
  }
  return next;
}

/** Narrow a live snapshot to the validated observations attributed to the answer so saved
 *  turns retain exact value, receipt time, age and quality independently of later cache updates. */
export function snapshotWithAttributedObservations(
  snapshot: NotebookMachineMemorySnapshot,
  matchedObservations: readonly NotebookMachineMemoryObservation[],
): NotebookMachineMemorySnapshot {
  if (snapshot.freshness !== "live" || matchedObservations.length === 0) return snapshot;
  const oldestAge = Math.max(...matchedObservations.map((obs) => obs.ageSeconds));
  return {
    ...snapshot,
    ageSeconds: oldestAge,
    quality: matchedObservations[0].quality,
    observations: [...matchedObservations],
  };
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
  const observations: NotebookMachineMemoryObservationRecord[] = selected.map(({ signal, age, quality }) => {
    const tag = field(signal.plc_tag);
    const value = field(cachedSignalValue(signal));
    const ageSeconds = Math.floor((age ?? 0) / 1000);
    const receivedAt = new Date(observedMs - (age ?? 0)).toISOString();
    return {
      tag,
      value,
      receivedAt,
      ageSeconds,
      quality: quality ?? "good",
      citation: `Live telemetry: ${tag} = ${value}`,
    };
  });
  const lines = observations.map(({ citation, ageSeconds, quality }) =>
    `- ${citation} (age ${ageSeconds} s since receipt, quality ${quality})`,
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

  const persistedObservations: NotebookMachineMemoryObservation[] = observations.map(
    ({ tag, value, receivedAt, ageSeconds, quality }) => ({ tag, value, receivedAt, ageSeconds, quality }),
  );
  return {
    context: [
      "## live_telemetry",
      "These are read-only observations for the bound machine. Cite current readings as live_telemetry and the dated detection as run_diff. Preserve the recorded units and values. State when the units are unspecified. Keep these observations distinct from manual citations and your inference. Telemetry alone cannot verify a safe state.",
      ...lines,
    ].join("\n"),
    machineMemory: {
      freshness: "live",
      observedAt: new Date(observedMs).toISOString(),
      ageSeconds: observations[0]?.ageSeconds ?? Math.floor((live[0].age ?? 0) / 1000),
      quality: observations[0]?.quality ?? live[0].quality,
      sourceRunDiffId: typeof diff?.diff_id === "string" ? diff.diff_id : null,
      anomaly,
      equipmentId: equipmentResult?.rows[0]?.id === binding.entityId ? binding.entityId : null,
      observations: persistedObservations,
    },
    observations,
  };
}
