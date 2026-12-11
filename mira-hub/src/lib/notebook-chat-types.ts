/**
 * Equipment Notebook chat — the ONE typed SSE frame contract shared by the
 * route and the client (closes the untyped-frame gap: NodeChat duplicates
 * ad-hoc shapes on both sides).
 *
 * Wire format: `data: <json>\n\n` frames on text/event-stream, terminated by
 * the literal `data: [DONE]`. Real order on an answered turn:
 * `content`* → `sources` → `evidence` → [`usage`] → `status` → [`followups`].
 * `sources` arrives AFTER the content deltas (citations are filtered to the
 * [n] the answer actually used), so a client must buffer content and attach
 * citations when `sources` lands. Abstain: `sources` (empty) → `status`.
 * Safety: `sources` (empty) → `content`* → `safety` → `status`.
 *
 * STOPPED-TURN CONTRACT (STRM-2, no schema change — `answer_status` is the
 * three-value CHECK from migration 073; a first-class 'stopped' value would
 * need a migration and is Mike's call, mira-hub-migrations rule 8):
 *   - Client-stopped turn (request signal aborted / response cancelled):
 *     the server persists `answer_status='error'`, `answer_text` = the
 *     content streamed so far (or NULL if nothing streamed), `evidence=[]`,
 *     `basis=NULL`. No further frames are written; no fallback provider runs.
 *   - Provider/cascade failure (every provider failed, or an internal error):
 *     the server persists `answer_status='error'` with `answer_text=NULL` —
 *     NEVER the partial text a failed provider may have streamed before it
 *     died. The wire still ends `sources`(empty) → `evidence` → [`usage`] →
 *     `status: error` → `[DONE]`.
 * So the client rule, applied identically live and on reload (hydration):
 *   `answer_status==='error' && answer_text` non-empty ⇒ render the partial
 *     with the "Stopped" caption, no citations, no follow-ups, and EXCLUDE
 *     it from the history sent to the server;
 *   `answer_status==='error' && answer_text` null ⇒ the existing error copy.
 */

export type EvidenceCitation = {
  citationId: string; // "1", "2", ... matches [n] markers in the answer text
  docId: string;
  sourceTitle: string;
  page: number | null;
  /** Printed manual page label, when known. Navigation uses the physical page above. */
  pageLabel?: string | null;
  /** namespace_direct_uploads id — byte-serving door for the viewer; null when
   *  the original file was not parked (chunks-only doc). */
  fileId: string | null;
  /** Canonical ORIGIN file this doc was derived from (085) — e.g. the
   *  nameplate photograph behind a materialized nameplate text doc. The
   *  technician-facing "original". Null/absent for ordinary uploads (the
   *  doc's own file IS the original) and on pre-085 persisted turns (the
   *  read path enriches those server-side). */
  originFileId?: string | null;
  /** A manufacturer manual's own http(s) address (shared-library chunks have
   *  no parked file), so the shell can open it. Absent on older turns and on
   *  docs without a web address. */
  sourceUrl?: string | null;
  quote: string | null;
  /** Room for richer selectors later without changing the API shape (PRD §14). */
  selector?: { type: "page" | "text" | "bbox" | "section"; value: unknown };
};

export type NotebookSourcesFrame = {
  kind: "sources";
  citations: EvidenceCitation[];
  /** Snapshot of the doc ids this turn was allowed to use (auditability). */
  sourceSnapshot: string[];
};

export type NotebookContentFrame = { kind: "content"; content: string };

export type NotebookStatusFrame = {
  kind: "status";
  status: "answered" | "insufficient_evidence" | "error";
  message?: string;
  /**
   * Provider exhaustion (D6) — set only on `status: "error"` when no provider
   * served. Additive: clients that only read `status`/`message` are unchanged.
   * `providers` is every attempt in cascade order with its HTTP status and a
   * short reason, so "why" is visible without server logs.
   */
  reason?: "all_providers_failed" | "no_provider_configured" | "budget_exhausted";
  providers?: { provider: string; httpStatus: number | null; reason: string }[];
  /**
   * Weak-evidence badge (`MIRA_JEV_WEAK_EVIDENCE_BADGE=1`, staging) — set only
   * on `status: "answered"` when the Jev sufficiency rule fired
   * (capabilities/observability/jev-weak-evidence.ts). The answer and its
   * citations are delivered unchanged; the evidence frame's label already
   * says so in words. Additive: a client that ignores it sees the turn it
   * always saw.
   */
  evidence?: "weak";
};

/**
 * Per-turn spend (canonical seam only, MIRA_CANONICAL_SEAM=1). Mirrors
 * migration 078's decision_traces columns so persistence needs no reshape.
 * Existing clients ignore unknown frame kinds, so this is additive.
 */
export type NotebookUsageFrame = {
  kind: "usage";
  provider: string | null;
  model: string | null;
  routeReason: string;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  /** Estimate, not billing truth. null (never 0) when the provider is unpriced. */
  costUsdEstimate: number | null;
  status: "ok" | "empty" | "error" | "capped";
};

/**
 * A safety hard-stop occurred: the turn was refused before retrieval and before
 * any provider call, and the streamed content is the isolation/LOTO notice
 * rather than an answer.
 *
 * WHY A FRAME AND NOT A NEW `status` VALUE. `status` is a three-value union
 * pinned by the `equipment_notebook_turns.answer_status` CHECK constraint
 * (migration 073), and every client switches on it. Adding a fourth value would
 * mean a migration plus a coordinated client release to say something additive.
 * A new frame kind costs nothing — existing clients ignore unknown kinds, which
 * is the precedent the `usage` frame set. The turn still reports
 * `status: "answered"` because the technician did receive a complete, intended
 * response; this frame is what distinguishes it from a grounded answer.
 */
export type NotebookSafetyFrame = {
  kind: "safety";
  /** The matched phrase, for observability. Never shown to the technician. */
  trigger: string;
};

/**
 * What kind of evidence this answer rests on — the evidence ladder from the
 * technician-app spec §1.3.
 *
 * The technician must never have to guess whether "check the DC bus capacitors"
 * came from the drive's manual or from the model's general knowledge of drives.
 * Both are legitimate; presenting them identically is not.
 *
 * Only `general_reasoning` and `oem_documentation` are emitted today. The rest
 * are declared here so the ladder has one vocabulary from the start rather than
 * a second one bolted on when machine history and live signals arrive.
 */
export type EvidenceBasis =
  | "general_reasoning"
  | "identified_component"
  | "oem_documentation"
  | "workspace_evidence"
  | "machine_history"
  | "live_machine_evidence";

/**
 * Emitted once per turn, before `status`, naming the answer's evidentiary
 * basis. Additive: existing clients ignore unknown frame kinds, which is the
 * precedent `usage` and `safety` set — no migration, no coordinated release.
 *
 * A `general_reasoning` turn MUST carry zero citations. That invariant is what
 * keeps the universal door from quietly becoming a way to launder model
 * reasoning as an OEM citation (spec §1.3, §1.4).
 */
export type NotebookBasisEvidenceFrame = {
  kind: "evidence";
  basis: EvidenceBasis;
  /** One short sentence the UI may render verbatim as a badge/caption. */
  label: string;
  /** Sensor REPLAY (contract §4.4, D5): the machine window this turn was
   *  grounded on. Additive — same frame kind, so FRAME_KINDS is untouched and
   *  older clients simply ignore the field. */
  machineEvidence?: MachineEvidenceEntry;
  /** Read-only live-signal and anomaly snapshot for this verified binding. */
  machineMemory?: NotebookMachineMemorySnapshot;
  /** Sensor LOOK (S5 D3 cross-lane contract): the verified phone photo this
   *  turn was asked with. Additive, same discipline as `machineEvidence`. */
  visualEvidence?: VisualObservationEntry;
  /** Energized-electrical hazard directive (#3841): non-terminal safety notice
   *  entries for the directive that guides the answer (no standalone safety
   *  frame is emitted, only this entry on the evidence frame). Additive, same
   *  discipline as machine/visual evidence. */
  hazardEntries?: SafetyNoticeEntry[];
  /** 086 §3: the client asked about a DIFFERENT asset than this notebook's
   *  confirmed binding, so the identity was treated as unconfirmed for this
   *  turn (no machine evidence, no asset snapshot, no machine-specific facts).
   *  Additive; older clients ignore it.
   *
   *  A disputed answered turn repeats the marker here after the early marker
   *  frame; readers therefore keep the turn unconfirmed throughout. */
  identityDisputed?: boolean;
};

/**
 * Marker-only evidence frames carry verified turn context without asserting
 * that context grounded an answer. They intentionally have no `basis` or
 * `label`: identity disputes are emitted before content, while verified photo
 * markers ride abstentions and safety stops so live and persisted turns keep
 * the same attachment record.
 */
export type NotebookEvidenceMarkerFrame = (
  | {
      kind: "evidence";
      basis?: never;
      label?: never;
      machineEvidence?: never;
      identityDisputed: true;
      visualEvidence?: never;
    }
  | {
      kind: "evidence";
      basis?: never;
      label?: never;
      machineEvidence?: never;
      identityDisputed?: never;
      visualEvidence: VisualObservationEntry;
    }
  | {
      /** #6169 R1 F1: the energized-electrical directive on a turn that claims no basis (a reply
       *  rejected for output hygiene, fresh or replayed). Carries the 70E warning and nothing
       *  else: no grounding claim, and never a terminal `safety` frame. Same field every client
       *  already reads off the basis-bearing frame. */
      kind: "evidence";
      basis?: never;
      label?: never;
      machineEvidence?: never;
      identityDisputed?: never;
      visualEvidence?: never;
      hazardEntries: SafetyNoticeEntry[];
    }
  | {
      kind: "evidence";
      basis?: never;
      label?: never;
      machineEvidence?: never;
      identityDisputed?: never;
      visualEvidence?: never;
      machineMemory: NotebookMachineMemorySnapshot;
    }
) & { machineMemory?: NotebookMachineMemorySnapshot };

export type NotebookEvidenceFrame = NotebookBasisEvidenceFrame | NotebookEvidenceMarkerFrame;

/** One bounded live-telemetry reading preserved on a saved Notebook snapshot. */
export interface NotebookMachineMemoryObservation {
  tag: string;
  value: string;
  receivedAt: string;
  ageSeconds: number;
  quality: string;
}

/** Snapshot captured for a Notebook reply. Freshness and age are relative to observedAt. */
export interface NotebookMachineMemorySnapshot {
  freshness: "live" | "stale" | "unavailable";
  observedAt: string;
  ageSeconds: number | null;
  quality: string | null;
  anomaly: string | null;
  sourceRunDiffId: string | null;
  /** The verified CMMS equipment record, if this binding has one. */
  equipmentId: string | null;
  /** Bounded readings captured for attribution; optional so older saved snapshots remain valid. */
  observations?: NotebookMachineMemoryObservation[];
}

export interface NotebookMachineMemoryEntry {
  kind: "notebook_live_machine_memory";
  snapshot: NotebookMachineMemorySnapshot;
}

export function isNotebookMachineMemoryObservation(value: unknown): value is NotebookMachineMemoryObservation {
  if (typeof value !== "object" || value === null) return false;
  const obs = value as Record<string, unknown>;
  return typeof obs.tag === "string" && obs.tag.length > 0
    && typeof obs.value === "string"
    && typeof obs.receivedAt === "string" && Number.isFinite(Date.parse(obs.receivedAt))
    && typeof obs.ageSeconds === "number" && Number.isFinite(obs.ageSeconds) && obs.ageSeconds >= 0
    && typeof obs.quality === "string" && obs.quality.length > 0;
}

export function isNotebookMachineMemorySnapshot(value: unknown): value is NotebookMachineMemorySnapshot {
  if (typeof value !== "object" || value === null) return false;
  const snapshot = value as Record<string, unknown>;
  return (snapshot.freshness === "live" || snapshot.freshness === "stale" || snapshot.freshness === "unavailable")
    && typeof snapshot.observedAt === "string" && Number.isFinite(Date.parse(snapshot.observedAt))
    && (snapshot.ageSeconds === null ||
      (typeof snapshot.ageSeconds === "number" && Number.isFinite(snapshot.ageSeconds) && snapshot.ageSeconds >= 0))
    && [snapshot.quality, snapshot.anomaly, snapshot.sourceRunDiffId, snapshot.equipmentId]
      .every((field) => field === null || typeof field === "string")
    && (snapshot.observations === undefined ||
      (Array.isArray(snapshot.observations) && snapshot.observations.every(isNotebookMachineMemoryObservation)));
}

export function isNotebookMachineMemoryEntry(value: unknown): value is NotebookMachineMemoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return entry.kind === "notebook_live_machine_memory" && isNotebookMachineMemorySnapshot(entry.snapshot);
}

/**
 * Persisted record that a turn's asset identity was DISPUTED (086 §3): rides
 * inside the turn's `evidence[]` next to citations, discriminated by `kind`
 * like MachineEvidenceEntry / SafetyNoticeEntry, so reload can say WHY the
 * asset snapshot is absent and a client cannot erase attribution silently.
 */
export type IdentityDisputeEntry = {
  kind: "identity_dispute";
  /** What the client claimed to be looking at (a request, never trusted). */
  requestedAssetId: string;
  /** The notebook's server-resolved, confirmed binding at the time. */
  boundAssetId: string;
  boundUnsPath: string;
};

/**
 * Machine evidence attached to a turn (Sensor REPLAY, contract §4.4 / D5).
 * Rides INSIDE the turn's existing `evidence[]` JSONB next to
 * `EvidenceCitation` entries, discriminated by `kind` — no new table, no new
 * frame kind. It is NOT a citation: it never carries a `docId`, never appears
 * in `sources.citations` or `sourceSnapshot`, and every `evidence[]` reader
 * that assumes `{docId}` must skip it (enrichCitationsWithOrigin / listTurns
 * do; `persistedTurns` on web splits it out).
 */
export type MachineEvidenceEntry = {
  kind: "machine_evidence";
  assetId: string;
  /** Canonical ISO anchor (the fault time the window is centred on). */
  anchorAt: string;
  pre: number;
  post: number;
  /** Recorded observations in the window — the "N observed changes" count. */
  rowCount: number;
  /** Roll-up of the asset's CURRENT signals when the turn was served. */
  freshness: "live" | "stale" | "simulated" | "unknown";
  runId?: string | null;
  windowId?: string | null;
  /**
   * Why the window is empty, when it is (contract §2.8 honesty). Present ONLY
   * as `"unavailable"` — the machine-history tables (033/037) are missing in
   * this environment, so nothing COULD be observed. Absent with `rowCount: 0`
   * means the opposite and equally honest thing: the tables are there and the
   * window was genuinely quiet.
   *
   * Cross-lane contract (same spelling as `AssetHistory.reason` in
   * mira-mobile/src/lib/replay.ts, which the phone already reads off
   * GET /api/assets/[id]/history):
   *   `reason === "unavailable"` → "Machine history unavailable"
   *   `rowCount === 0` (no reason) → "No machine changes recorded in this window"
   * Neither ever renders as "0 observed changes", and neither carries a
   * machine `basis` — the server leaves the turn on the basis it would have
   * had without the selection.
   */
  reason?: "unavailable" | null;
};

/** Type guard: an `evidence[]` entry that is machine evidence, not a citation. */
export function isMachineEvidenceEntry(e: unknown): e is MachineEvidenceEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "machine_evidence" &&
    typeof (e as { anchorAt?: unknown }).anchorAt === "string"
  );
}

/**
 * Visual observation attached to a turn (Sensor LOOK, S5 D3 cross-lane
 * contract). The client sends `{fileId, capturedAt}`; the SERVER verifies the
 * file is a workspace file linked to THIS notebook (workspace_file_links,
 * same tenant) and re-derives the entry — an unverified/foreign fileId is
 * ignored silently, never a 4xx. Rides INSIDE `evidence[]` next to citations
 * and machine entries, discriminated by `kind`. It is NOT a citation: no
 * `docId`, never in `sources.citations` / `sourceSnapshot`, never changes
 * `basis`. Readers that assume `{docId}` skip it.
 */
export type VisualObservationEntry = {
  kind: "visual_observation";
  /** namespace_direct_uploads id — the byte-serving door for the thumbnail. */
  fileId: string;
  /** Server-normalized ISO (the phone's capture time, re-serialized). */
  capturedAt: string;
  provenance: "phone_photo";
};

/** Type guard: an `evidence[]` entry that is a visual observation. */
export function isVisualObservationEntry(e: unknown): e is VisualObservationEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "visual_observation" &&
    typeof (e as { fileId?: unknown }).fileId === "string" &&
    typeof (e as { capturedAt?: unknown }).capturedAt === "string"
  );
}

/**
 * Safety hard-stop marker persisted INSIDE `evidence[]` so a reloaded turn is
 * distinguishable from an ordinary `answered` turn on hydration.
 *
 * Rides INSIDE the turn's existing `evidence[]` JSONB, discriminated by `kind`.
 * It is NOT a citation: no `docId`, never in `sources.citations` or
 * `sourceSnapshot`. Every `evidence[]` reader that assumes `{docId}` already
 * skips it — `enrichCitationsWithOrigin` checks `typeof c.docId === "string"`;
 * `splitEvidence` checks `isMachineEvidenceEntry`, `isVisualObservationEntry`,
 * and then `docId`. The marker is additive: existing clients that only know
 * citations will silently drop it; clients that know the type can restore the
 * safety warning on reload.
 *
 * No migration required — `evidence` is an existing `jsonb` column with no
 * per-entry schema enforcement (migration 073 defines the COLUMN, not entries).
 */
export type SafetyNoticeEntry = {
  kind: "safety_notice";
  /** The matched phrase, for observability. Same value as `NotebookSafetyFrame.trigger`. */
  trigger: string;
};

/** A deterministic active-incident warning. It can accompany any answer status or a hard stop. */
export type IncidentNoticeEntry = { kind: "incident_notice"; message: string };

export function isIncidentNoticeEntry(value: unknown): value is IncidentNoticeEntry {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "incident_notice"
    && "message" in value && typeof value.message === "string" && value.message.trim().length > 0;
}

export const NOTEBOOK_ATTEMPT_HEADER = "x-mira-turn-attempt";
/** Server-issued creation timestamp of the claimed turn row (UTC ISO-8601). */
export const NOTEBOOK_TURN_CREATED_AT_HEADER = "x-mira-turn-created-at";

/** Server-owned metadata that identifies the execution which saved a stopped reply. */
export type StoppedAttemptEntry = { kind: "stopped_attempt"; attemptId: string };

/** Durable discriminator for a terminal Safety STOP. `safety_notice` is also
 * used by non-terminal safety directives, so idempotent replay must not infer
 * a hard stop from that display marker alone. Persist both entries for a stop:
 * existing clients render `safety_notice`; the server owns `safety_stop`. */
export type SafetyStopEntry = {
  kind: "safety_stop";
  trigger: string;
};

/** Type guard: an `evidence[]` entry that is a safety-stop marker. */
export function isSafetyNoticeEntry(e: unknown): e is SafetyNoticeEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "safety_notice" &&
    typeof (e as { trigger?: unknown }).trigger === "string"
  );
}

/** Durable reason a turn ended with no provider able to answer (#4374). The
 * live `status` frame carries the same `reason`; persisting it lets a reload
 * show the technician copy instead of the generic failure. Like the safety
 * markers it rides `evidence[]`, has no `docId`, and older clients skip it. */
export type ProviderFailureEntry = {
  kind: "provider_failure";
  reason: "all_providers_failed" | "no_provider_configured" | "budget_exhausted";
};

/** Durable marker that a turn ended because the REPLY failed output hygiene (#6030 F7/F8), not because
 * the sources lacked the answer or a provider failed. Persisted so a reload shows the same status. */
export type OutputHygieneFailureEntry = {
  kind: "output_hygiene_failure";
  code: "unexpected_script" | "draft_marker";
};

export function isOutputHygieneFailureEntry(e: unknown): e is OutputHygieneFailureEntry {
  if (typeof e !== "object" || e === null) return false;
  const { kind, code } = e as { kind?: unknown; code?: unknown };
  return kind === "output_hygiene_failure" && (code === "unexpected_script" || code === "draft_marker");
}

export function isProviderFailureEntry(e: unknown): e is ProviderFailureEntry {
  if (typeof e !== "object" || e === null) return false;
  const { kind, reason } = e as { kind?: unknown; reason?: unknown };
  return kind === "provider_failure" && (reason === "all_providers_failed" || reason === "no_provider_configured" || reason === "budget_exhausted");
}

export function isSafetyStopEntry(e: unknown): e is SafetyStopEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "safety_stop" &&
    typeof (e as { trigger?: unknown }).trigger === "string"
  );
}

/** Durable marker that the weak-evidence badge fired on this turn, persisted
 * in `evidence[]` so a replay carries the same caption the live stream did.
 * Stores the rule version and the score that fired it — never the question
 * or answer text. Clients that do not know the kind ignore it. */
export type WeakEvidenceEntry = {
  kind: "weak_evidence";
  rule: string;
  jev_sufficient: number;
};

export function isWeakEvidenceEntry(e: unknown): e is WeakEvidenceEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "weak_evidence" &&
    typeof (e as { rule?: unknown }).rule === "string" &&
    typeof (e as { jev_sufficient?: unknown }).jev_sufficient === "number"
  );
}

/**
 * Manual safety statement extracted from cited documentation.
 *
 * When an answer cites a chunk containing a manual safety statement (WARNING,
 * CAUTION, etc., or a prose hazard pattern), this entry captures the marker
 * and statement verbatim from the source, along with the document and page.
 *
 * Rides INSIDE the turn's existing `evidence[]` JSONB, discriminated by `kind`.
 * It is NOT a citation: it carries NO `docId` field on purpose. Every reader
 * that splits evidence (`splitEvidence`, the chat route's idempotent replay,
 * `enrichCitationsWithOrigin`) treats ANY entry with a string `docId` as a
 * citation (and mobile's `normalizeCitations` does the same for `citationId`),
 * so the source fields are named `sourceDocId` / `sourceCitationId` instead. The marker and
 * statement are DISPLAYED as a safety notice to the technician, BEFORE the
 * answer text, and persisted for reload fidelity.
 *
 * The /v3 adapter maps this to a `safety_notice` part with
 * `severity: "warning"`, preserving the marker and statement.
 */
export type ManualSafetyStatementEntry = {
  kind: "manual_safety_statement";
  /** The marker from the manual: WARNING, DANGER, CAUTION, ATTENTION,
   * SHOCK HAZARD, BURN HAZARD, or "WARNING (manual text)" for prose fallback. */
  marker: string;
  /** Verbatim statement from the manual, whitespace collapsed, capped at ~400 chars. */
  statement: string;
  /** The cited doc this statement came from (a citation's `docId`; "" for a
   *  shared-library chunk). Deliberately NOT named `docId` — see above. */
  sourceDocId: string;
  /** The citation number the statement's chunk was cited under ("1", "2", ...).
   *  Deliberately NOT named `citationId`: mobile's `normalizeCitations`
   *  (mira-mobile/src/lib/sse.ts) treats any entry with that key as a citation. */
  sourceCitationId: string;
  /** The cited source's display title, so the notice can name its source. */
  sourceTitle: string;
  /** The physical page number in the source (1-based). */
  page: number | null;
};

/** Type guard: an `evidence[]` entry that is a manual safety statement. */
export function isManualSafetyStatementEntry(
  e: unknown,
): e is ManualSafetyStatementEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { kind?: unknown }).kind === "manual_safety_statement" &&
    typeof (e as { marker?: unknown }).marker === "string" &&
    typeof (e as { statement?: unknown }).statement === "string" &&
    typeof (e as { sourceDocId?: unknown }).sourceDocId === "string"
  );
}
/** #4687 — opted-in clients only (`x-mira-progress: 1`, server flag MIRA_CHAT_PROGRESS):
 *  a server stage really started. See mira-hub/src/capabilities/chat-progress.ts. */
export const NOTEBOOK_PROGRESS_STAGES = [
  "finding_equipment",
  "searching_documentation",
  "checking_cited_pages",
  "generating_answer",
  "checking_answer",
] as const;

export type NotebookProgressFrame = {
  kind: "progress";
  stage: (typeof NOTEBOOK_PROGRESS_STAGES)[number];
};
/** #4687 — opted-in clients only: the handler returned a non-stream (error) response after the
 *  progress stream had already opened. Carries the status and JSON body it would have sent. */
export type NotebookHttpErrorFrame = { kind: "http_error"; status: number; body: unknown };

/** Live acquisition progress, intentionally separate from the stored turn. */
export type NotebookManualSearchStatusFrame = {
  kind: "manual_search_status";
  manufacturer: string;
  model: string;
  running: boolean;
  message?: string;
  startedAt?: string;
  manualUrl?: string;
};

export type NotebookIdentityProposalEvent = {
  kind: "identity_proposal";
  manufacturer: string;
  model: string;
  catalogNumber?: string;
  /** #6085: the typed number the card offers beside an unticked box. */
  offeredNumber?: string;
};

export type NotebookChatFrame =
  | { kind: "headers"; headers?: Record<string, unknown> }
  | NotebookProgressFrame
  | NotebookManualSearchStatusFrame
  | NotebookIdentityProposalEvent
  | NotebookHttpErrorFrame
  | NotebookSourcesFrame
  | NotebookContentFrame
  | NotebookStatusFrame
  | IncidentNoticeEntry
  | NotebookSafetyFrame
  | NotebookUsageFrame
  | NotebookEvidenceFrame
  | NotebookFollowupsFrame
  | NotebookTraceFrame
  | NotebookSheetReceiptFrame;

/** Deterministic follow-up suggestions (notebook-followups.ts) — emitted after
 *  `status` on answered turns only; each string is a complete question the
 *  client may send verbatim as the next user turn. Additive: clients that
 *  don't know the kind ignore it. */
export type NotebookFollowupsFrame = { kind: "followups"; suggestions: string[] };

/**
 * Turn Flight Recorder correlation (design §2). Emitted FIRST, before any
 * other frame, ONLY when tracing produced a real trace id — an unconditional
 * frame would change the wire order of every existing pinned-order test
 * (chat-safety-stop.test.ts, chat-stop-persist.test.ts,
 * visual-evidence-abstain.test.ts). Additive: existing clients ignore unknown
 * kinds (mira-mobile's parseFrame if/else-if chain).
 */
export type NotebookTraceFrame = { kind: "trace"; traceId: string | null; turnId: string };

/**
 * Living Work Sheet $0 proposer receipt (TASK-S2). Inserted by
 * capabilities/living-sheet/receipt.ts immediately before the first
 * `data: [DONE]`, only when the flag is on and the turn named a job.
 * `proposals` is `SheetProposal[]` from capabilities/living-sheet/propose —
 * referenced as `unknown[]` here so this leaf type has no dependency on a
 * capability module. Additive: existing clients ignore unknown kinds.
 * Always sent with `proposals: []` when the proposer found nothing, so the
 * client can tell "ran, found nothing" from "didn't run".
 */
export type NotebookSheetReceiptFrame = {
  kind: "sheet_receipt";
  jobId: string;
  baseSeq: number;
  proposals: unknown[];
};

const FRAME_KINDS = new Set([
  "sources",
  "content",
  "status",
  "incident_notice",
  "safety",
  "usage",
  "evidence",
  "followups",
  "trace",
  "progress",
  "http_error",
  "sheet_receipt",
  "manual_search_status",
  "identity_proposal",
  "headers",
]);

export function parseFrame(data: string): NotebookChatFrame | null {
  try {
    const obj = JSON.parse(data);
    // Every kind in the union passes through. This list previously stopped at
    // the original three, which silently dropped `evidence` (the live basis
    // badge on web never fired) — keep it in lockstep with NotebookChatFrame.
    if (obj?.kind === "manual_search_status" && (
      typeof obj.manufacturer !== "string" || typeof obj.model !== "string" ||
      typeof obj.running !== "boolean" || (obj.message !== undefined && typeof obj.message !== "string") ||
      (obj.startedAt !== undefined && typeof obj.startedAt !== "string") ||
      (obj.manualUrl !== undefined && typeof obj.manualUrl !== "string")
    )) return null;
    if (obj?.kind === "identity_proposal" && (
      typeof obj.manufacturer !== "string" || !obj.manufacturer.trim() ||
      typeof obj.model !== "string" || !obj.model.trim() ||
      (obj.catalogNumber !== undefined && typeof obj.catalogNumber !== "string") ||
      (obj.offeredNumber !== undefined && typeof obj.offeredNumber !== "string")
    )) return null;
    if (obj?.kind === "incident_notice" && !isIncidentNoticeEntry(obj)) return null;
    if (obj && FRAME_KINDS.has(obj.kind)) {
      return obj as NotebookChatFrame;
    }
    return null;
  } catch {
    return null;
  }
}
