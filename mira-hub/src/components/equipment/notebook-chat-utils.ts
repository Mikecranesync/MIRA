// Pure helpers for the Equipment Notebook chat (unit-tested in node; the hub
// has no jsdom). Streaming / stop / composer mechanics live here so the
// component stays a thin view.

import {
  isMachineEvidenceEntry,
  isNotebookMachineMemorySnapshot,
  isManualSafetyStatementEntry,
  isSafetyNoticeEntry,
  isSafetyStopEntry,
  NOTEBOOK_ATTEMPT_HEADER,
  NOTEBOOK_PROGRESS_STAGES,
  isVisualObservationEntry,
  parseFrame,
  type EvidenceBasis,
  type EvidenceCitation,
  type MachineEvidenceEntry,
  type IncidentNoticeEntry,
  type ManualSafetyStatementEntry,
  type NotebookChatFrame,
  type NotebookIdentityProposalEvent,
  type NotebookManualSearchStatusFrame,
  type NotebookMachineMemoryEntry,
  type NotebookMachineMemorySnapshot,
  type NotebookProgressFrame,
  type SafetyNoticeEntry,
  type SafetyStopEntry,
  type StoppedAttemptEntry,
  type VisualObservationEntry,
} from "@/lib/notebook-chat-types";

/** Evidence-ladder caption per basis (spec §1.3). Every basis gets a caption;
 *  only `general_reasoning` is the amber warning — the rest are muted facts. */
export const BASIS_LABEL: Record<EvidenceBasis, string> = {
  general_reasoning: "General guidance — not grounded in this machine's documents.",
  identified_component: "Grounded in the identified component.",
  oem_documentation: "Grounded in this notebook's sources.",
  workspace_evidence: "Grounded in workspace evidence.",
  // S5 D5 cross-lane contract: the two machine bases share their exact strings
  // with mira-mobile/src/lib/replay.ts `basisCaption` — one wording, both
  // clients. m9: they end with a period like every other caption in this map;
  // the mobile lane mirrors the trailing period.
  machine_history: "Grounded in recorded machine history — not live.",
  live_machine_evidence: "Grounded in live machine evidence.",
};

export function basisLabel(basis: string | null | undefined): string | null {
  if (!basis) return null;
  return (BASIS_LABEL as Record<string, string>)[basis] ?? null;
}

/** The shared FRESHNESS_LABEL vocabulary (S5 D5 cross-lane contract): the same
 *  four strings as mira-mobile/src/lib/replay.ts FRESHNESS_LABEL and the
 *  command-center page — stale/simulated is never "live". */
export const FRESHNESS_LABEL: Record<MachineEvidenceEntry["freshness"], string> = {
  live: "Live",
  stale: "Stale",
  simulated: "Simulated",
  unknown: "No tags",
};

function defaultClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, { hour12: false });
}

/** The two honest empty-window captions (contract §2.8). "Nothing was
 *  recorded" and "nothing COULD be recorded" are different sentences, and
 *  neither is a "0 …" count — which reads like a real, quiet window and hides a
 *  missing backend. Kept as constants so both clients can share the exact
 *  strings. */
export const MACHINE_HISTORY_UNAVAILABLE_CAPTION = "Machine Replay · Machine history unavailable";
export const MACHINE_NO_CHANGES_CAPTION = "Machine Replay · No machine changes recorded in this window";

/** "7 recorded observations" / "1 recorded observation" — the count phrase in
 *  the replay caption, exported so the mobile lane mirrors the exact words.
 *
 *  It deliberately does NOT say "observed changes". A window's rows are not all
 *  changes: a `kind:"event"` row is a periodic sample with `prev_value` null,
 *  so calling every row a change over-claimed what the machine actually did —
 *  the honesty law (§2.8) applies to the caption as much as to the timeline. */
export function recordedObservationsPhrase(n: number): string {
  return `${n} recorded observation${n === 1 ? "" : "s"}`;
}

/** "Machine Replay · 7 recorded observations around 23:16:31 · Stale" — the
 *  S5 D5 cross-lane shape (mobile's replayCardTitle). `clock` is injectable so
 *  the caption is deterministic in tests.
 *
 *  An empty window never renders as a "0 …" count: `reason: "unavailable"`
 *  (tables missing) and a genuinely quiet window get their own captions, and
 *  neither claims a freshness for a replay that has no rows. */
export function machineReplayCaption(e: MachineEvidenceEntry, clock: (iso: string) => string = defaultClock): string {
  if (e.reason === "unavailable") return MACHINE_HISTORY_UNAVAILABLE_CAPTION;
  if (e.rowCount === 0) return MACHINE_NO_CHANGES_CAPTION;
  const fresh = FRESHNESS_LABEL[e.freshness] ?? FRESHNESS_LABEL.unknown;
  // §6.8 (Workstream C): a historical card's freshness is the connection AS
  // IT WAS at capture — labelled, never a bare "Live" beside a recorded count.
  return `Machine Replay · ${recordedObservationsPhrase(e.rowCount)} around ${clock(e.anchorAt)} · connection at capture: ${fresh}`;
}

/** "Visual observation · Photo captured · 02:14:21" (contract §4.5, S5 D3). */
export function visualObservationCaption(
  e: VisualObservationEntry,
  clock: (iso: string) => string = defaultClock,
): string {
  return `Visual observation · Photo captured · ${clock(e.capturedAt)}`;
}

/** Enter sends; Shift+Enter is a newline; an in-progress IME composition
 *  (Japanese / Chinese / Korean keyboards, keyCode 229) never sends (CMPS-1). */
export function isEnterToSend(e: {
  key: string;
  shiftKey: boolean;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
}): boolean {
  if (e.key !== "Enter" || e.shiftKey) return false;
  if (e.nativeEvent?.isComposing || e.keyCode === 229) return false;
  return true;
}

/** Auto-grow fallback for browsers without `field-sizing: content`: the height
 *  a textarea should take for its scrollHeight, capped at `maxPx` (≈6 rows). */
export function nextComposerHeight(scrollHeight: number, maxPx: number): number {
  return Math.max(0, Math.min(scrollHeight, maxPx));
}

/** Apply the auto-grow fallback to a live textarea (no-op under SSR). */
export function growTextarea(el: HTMLTextAreaElement | null, maxPx: number): void {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${nextComposerHeight(el.scrollHeight, maxPx)}px`;
  el.style.overflowY = el.scrollHeight > maxPx ? "auto" : "hidden";
}

export function isAbortError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    ("name" in err ? (err as { name?: string }).name === "AbortError" : false)
  );
}

export type StreamResult = {
  content: string;
  citations: EvidenceCitation[];
  status: "answered" | "insufficient_evidence" | "error";
  /** Optional technician-facing sentence supplied by the terminal frame. */
  statusMessage: string | null;
  identityProposal?: Omit<NotebookIdentityProposalEvent, "kind">;
  basis: string | null;
  /** The terminal status marks a served documentation answer as weak. */
  weakEvidence?: boolean;
  followups: string[];
  /** Sensor REPLAY (D5): the machine window the turn was grounded on, if any. */
  machineEvidence: MachineEvidenceEntry | null;
  machineMemory?: NotebookMachineMemorySnapshot;
  /** Sensor LOOK (S5 D3): the server-verified photo the turn was asked with. */
  visualEvidence: VisualObservationEntry | null;
  /** Safety hard-stop marker: present when the turn was a LOTO/arc-flash refusal. */
  safetyNotice: SafetyNoticeEntry | null;
  /** #3841: the energized-electrical hazard DIRECTIVE, when the answer was
   *  framed by it. Rides the evidence frame's `hazardEntries` (never a
   *  `safety` frame), so it is a separate field from `safetyNotice` on purpose:
   *  the classic page renders `safetyNotice` as the terminal "Safety stop" and
   *  hides citations, while a directive turn is a COMPLETED, cited answer with
   *  a warning. Live and hydrated (`persistedTurns`) carry the same value. */
  hazardNotice: SafetyNoticeEntry | null;
  /** #6013: the cited manual's own safety statement, carried on the evidence
   *  frame so the finished live answer shows it before the history reload.
   *  Optional so older stream fixtures and readers stay valid. */
  incidentNotice?: IncidentNoticeEntry;
  manualSafetyStatement?: ManualSafetyStatementEntry | null;
  /** ADR-0038 rule 6: did a terminal `status` frame ACTUALLY arrive? `status`
   *  is the only terminal marker on the wire a client may trust — `[DONE]` is
   *  a transport sentinel carrying no state, and stream closure is
   *  indistinguishable from a truncation (an aborted fetch does not reliably
   *  reject `reader.read()`; the body is simply closed with `done:true`). A
   *  reader that assumed "answered" therefore turned every truncation into a
   *  fabricated, cited completion. `false` here means TRUNCATED: keep the
   *  partial text, claim nothing. */
  sawStatus: boolean;
};

export type NotebookStreamListener = (
  content: string,
  citations: EvidenceCitation[],
  safetyNotice: SafetyNoticeEntry | null,
) => void;

export const PHOTO_ABSTENTION_COPY =
  "I saw your photo, but I couldn't find anything about it in the selected sources.";

/** Technician-visible terminal copy shared by the live and hydrated Hub paths. */
export function answerContentFor(
  content: string | null | undefined,
  status: string,
  statusMessage: string | null | undefined,
  visualEvidence: VisualObservationEntry | null | undefined,
): string {
  if (content?.trim()) return content;
  if (status === "insufficient_evidence") {
    if (statusMessage?.trim()) return statusMessage;
    return visualEvidence ? PHOTO_ABSTENTION_COPY : "I couldn't find that in the selected sources.";
  }
  return "No answer provider was available.";
}

/** Consume the notebook SSE body frame by frame. `onUpdate` fires after every
 *  `content` frame with the accumulated text so far and immediately when a
 *  safety marker lands, even before content (live rendering). Frames are
 *  `\n\n`-delimited `data:` lines — the same wire contract as before
 *  (content* → sources → evidence → [usage] → status → [followups] → [DONE]).
 *
 *  If the reader throws (an abort, a dropped connection) the partial `content`
 *  accumulated so far is attached to the error as `partial` so the caller can
 *  keep what streamed (STRM-2). An authoritative safety frame that arrived
 *  before the interruption is carried too; ordinary evidence is not.
 *
 *  If the reader does NOT throw but the stream ended without a terminal
 *  `status` frame, the result carries `sawStatus:false` (ADR-0038 rule 6) and
 *  the caller MUST render it as an incomplete turn — never as an answered or
 *  cited one. This is the non-throwing truncation: a server-side close, a
 *  dropped connection, or a proxy cut all end the read loop with `done:true`,
 *  exactly as a healthy stream does. */
/** #4687 — the opted-in stream opened before the route's handler returned an error
 *  response. The caller treats it exactly like a non-OK HTTP response. */
export class NotebookHttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`chat request failed (${status}${code ? ` ${code}` : ""})`);
    this.name = "NotebookHttpError";
  }
}

const PROGRESS_STAGES = new Set<string>(NOTEBOOK_PROGRESS_STAGES);

export function safetyNoticeFromHeader(value: unknown): SafetyNoticeEntry | null {
  return typeof value === "string" && value.trim() ? { kind: "safety_notice", trigger: value } : null;
}

export async function readNotebookStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onUpdate: NotebookStreamListener,
  initialSafetyNotice: SafetyNoticeEntry | null = null,
  opts: {
    onProgress?: (stage: NotebookProgressFrame["stage"]) => void;
    onAttempt?: (attemptId: string) => void;
    onManualSearchStatus?: (status: Omit<NotebookManualSearchStatusFrame, "kind">) => void;
  } = {},
): Promise<StreamResult> {
  let httpError: NotebookHttpError | null = null;
  let awaitingTransportHeaders = true;
  const dec = new TextDecoder();
  let buf = "";
  const out: StreamResult = {
    content: "",
    citations: [],
    // ADR-0038 rule 6: seed the terminal state as NOT-an-answer. A stream that
    // ends without a `status` frame must never resolve as `answered`.
    status: "error",
    statusMessage: null,
    basis: null,
    followups: [],
    machineEvidence: null,
    visualEvidence: null,
    safetyNotice: initialSafetyNotice,
    hazardNotice: null,
    manualSafetyStatement: null,
    sawStatus: false,
  };
  try {
    // Labelled so a received refusal ends consumption at once (Codex #4770 F1).
    read: while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const data = t.slice(5).trim();
        if (data === "[DONE]") continue;
        const frame: NotebookChatFrame | null = parseFrame(data);
        if (!frame) continue;
        if (frame.kind === "headers") {
          // The progress wrapper forwards headers once, before the inner body.
          if (!awaitingTransportHeaders) continue;
          awaitingTransportHeaders = false;
          const headers = Object.entries(frame.headers ?? {});
          const header = (key: string) => headers.find(([name]) => name.toLowerCase() === key)?.[1];
          const attemptId = header(NOTEBOOK_ATTEMPT_HEADER);
          if (typeof attemptId === "string" && attemptId) opts.onAttempt?.(attemptId);
          const notice = safetyNoticeFromHeader(header("x-safety-stop"));
          if (notice) {
            out.safetyNotice = notice;
            onUpdate(out.content, out.citations, notice);
          }
          continue;
        }
        if (frame.kind === "progress") {
          if (PROGRESS_STAGES.has(frame.stage)) opts.onProgress?.(frame.stage);
          continue;
        }
        awaitingTransportHeaders = false;
        if (frame.kind === "manual_search_status") {
          const { manufacturer, model, running, message, startedAt, manualUrl } = frame;
          opts.onManualSearchStatus?.({ manufacturer, model, running, message, startedAt, manualUrl });
        } else if (frame.kind === "identity_proposal") {
          const { manufacturer, model, catalogNumber, offeredNumber } = frame;
          out.identityProposal = { manufacturer, model, ...(catalogNumber ? { catalogNumber } : {}), ...(offeredNumber ? { offeredNumber } : {}) };
        } else if (frame.kind === "http_error") {
          const body = frame.body as { error?: unknown } | null;
          httpError = new NotebookHttpError(frame.status, typeof body?.error === "string" ? body.error : "");
          // A refusal is terminal: stop reading so a later transport failure
          // (reset, Stop) can never replace it with an "interrupted answer".
          break read;
        } else if (frame.kind === "sources") out.citations = frame.citations;
        else if (frame.kind === "evidence") {
          if (frame.basis) out.basis = frame.basis;
          if (isMachineEvidenceEntry(frame.machineEvidence)) out.machineEvidence = frame.machineEvidence;
          if (isNotebookMachineMemorySnapshot(frame.machineMemory)) out.machineMemory = frame.machineMemory;
          if (isVisualObservationEntry(frame.visualEvidence)) out.visualEvidence = frame.visualEvidence;
          // #3841: the energized-electrical directive rides here (never a
          // `safety` frame — mobile treats any live safety frame as a stop).
          // It lands in `hazardNotice`, NOT `safetyNotice`, because the classic
          // page renders `safetyNotice` as the terminal stop and drops the
          // citations. The route emits at most one entry today; the first
          // `safety_notice` wins if that ever changes.
          if ("hazardEntries" in frame && Array.isArray(frame.hazardEntries)) {
            const directive = frame.hazardEntries.find(isSafetyNoticeEntry);
            if (directive) out.hazardNotice = directive;
          }
          if ("manualSafetyStatement" in frame && isManualSafetyStatementEntry(frame.manualSafetyStatement)) {
            out.manualSafetyStatement = frame.manualSafetyStatement;
          }
        }
        else if (frame.kind === "incident_notice") out.incidentNotice = frame;
        else if (frame.kind === "safety") {
          out.safetyNotice = { kind: "safety_notice", trigger: frame.trigger };
          onUpdate(out.content, out.citations, out.safetyNotice);
        }
        else if (frame.kind === "followups") out.followups = frame.suggestions;
        else if (frame.kind === "content") {
          out.content += frame.content;
          onUpdate(out.content, out.citations, out.safetyNotice);
        } else if (frame.kind === "status") {
          out.status = frame.status;
          if (frame.status === "answered" && frame.evidence === "weak") out.weakEvidence = true;
          out.statusMessage = frame.message?.trim() || null;
          out.sawStatus = true;
        }
      }
    }
  } catch (err) {
    // `status` is the route's authoritative terminal frame. A reader failure
    // after it (for example while waiting for follow-ups or [DONE]) cannot
    // retroactively turn a completed answer into a stop/truncation.
    if (out.sawStatus) return out;
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
      partial: out.content,
      // Safety is an authoritative server determination, not an evidence
      // claim. Carry only this marker through a throwing abort; consumers must
      // continue to discard citations, basis, machine/visual evidence, and
      // follow-ups from the interrupted result.
      safetyNotice: out.safetyNotice,
    });
  }
  // Thrown outside the read loop on purpose: it is a refused request, not an
  // interrupted answer, so it carries no `partial` for the retention path.
  if (httpError) {
    await reader.cancel().catch(() => undefined);
    throw httpError;
  }
  return out;
}

/** The exact request body the chat route receives. Kept as one object so a
 *  Retry (CMPS-2) re-posts it byte-identically — same message, same scope,
 *  same history window — instead of recomputing anything. */
export type ChatBody = {
  message: string;
  sourceDocIds: string[];
  history: { role: "user" | "assistant"; content: string }[];
  /** Stable across Retry; the server deduplicates durable turn writes on it. */
  clientRequestId: string;
};

type HistoryTurn = {
  role: "user" | "assistant";
  content: string;
  status?: "answered" | "insufficient_evidence" | "error";
  stopped?: boolean;
};

/** Recent thread → multi-turn memory for the server (the route caps it again
 *  at 12 / 2000 chars). Only completed turns with content. A stopped turn
 *  (Stop pressed mid-stream, live or rehydrated — see `persistedTurns`) is
 *  NOT an answer and never enters the history the model sees. */
export function historyFromTurns(turns: HistoryTurn[]): ChatBody["history"] {
  return turns
    .filter((t) => t.content && !t.stopped && (t.role === "user" || t.role === "assistant"))
    .slice(-12)
    .map((t) => ({ role: t.role, content: t.content }));
}

// The web notebook has no REPLAY selector — it RENDERS machine evidence on
// persisted turns (the badge), it never selects a window. A `machineEvidence`
// parameter here had no caller and was pinned only by its own test, so it is
// gone: the mobile lane owns the selection, and the route's own parser is the
// contract for the wire shape.
export function buildChatBody(
  message: string,
  sourceDocIds: string[],
  turns: HistoryTurn[],
  clientRequestId = crypto.randomUUID(),
): ChatBody {
  return {
    message,
    sourceDocIds,
    history: historyFromTurns(turns),
    clientRequestId,
  };
}

/** After a failed send the technician's question goes back into the composer
 *  — unless they already started typing something else. */
export function restoreComposer(current: string, failedMessage: string): string {
  return current.trim() ? current : failedMessage;
}

/** POST one chat body and consume the stream. A non-2xx response throws
 *  `http_<status>` (never a fabricated answer); the caller decides whether to
 *  offer Retry. `fetchImpl` is injectable for tests only. */
export async function postNotebookChat(
  url: string,
  body: ChatBody,
  signal: AbortSignal,
  onUpdate: NotebookStreamListener,
  fetchImpl: typeof fetch = fetch,
): Promise<StreamResult> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  // Input-side hard stops also carry an authoritative response header. Use it
  // as the safety identity before reading the body so an empty/broken stream
  // cannot fall back to the ordinary Retry path after the turn was persisted.
  const headerSafety = safetyNoticeFromHeader(res.headers.get("X-Safety-Stop"));
  if (headerSafety) onUpdate("", [], headerSafety);
  const carryHeaderSafety = (err: unknown): unknown => {
    if (!headerSafety || !err || typeof err !== "object") return err;
    const interrupted = err as Record<string, unknown>;
    if (!isSafetyNoticeEntry(interrupted.safetyNotice)) {
      interrupted.safetyNotice = headerSafety;
    }
    return err;
  };
  if (!res.body) throw carryHeaderSafety(new Error("no_stream"));
  try {
    return await readNotebookStream(res.body.getReader(), onUpdate, headerSafety);
  } catch (err) {
    throw carryHeaderSafety(err);
  }
}

/** One persisted turn row as the GET route returns it. */
export type PersistedTurn = {
  id: string;
  clientRequestId?: string | null;
  /** Turn-scoped machine snapshot (081). Optional for older history servers. */
  equipmentEntityId?: string | null;
  question: string;
  answerStatus: string;
  answerText: string | null;
  /** Citations, plus typed machine/visual evidence and the persisted safety
   *  pair (`safety_notice` display data + `safety_stop` terminal identity).
   *  Non-document entries are split out, never rendered as citations. */
  evidence: Array<
    EvidenceCitation | MachineEvidenceEntry | NotebookMachineMemoryEntry | VisualObservationEntry
    | SafetyNoticeEntry | SafetyStopEntry | StoppedAttemptEntry
  >;
  basis?: string | null;
};

type HydratedTurn = {
  id: string;
  role: "user" | "assistant";
  content: string;
  status?: "answered" | "insufficient_evidence" | "error";
  citations?: EvidenceCitation[];
  basis?: string | null;
  machineEvidence?: MachineEvidenceEntry[];
  visualEvidence?: VisualObservationEntry[];
  safetyNotice?: SafetyNoticeEntry;
  /** #3841: the non-terminal energized-electrical directive on a completed row. */
  hazardNotice?: SafetyNoticeEntry;
  stopped?: boolean;
};

/** Split a persisted evidence[] into citations vs non-citation entries. Anything
 *  without a docId that is not a known typed entry is dropped (never a dead chip). */
export function splitEvidence(evidence: unknown[]): {
  citations: EvidenceCitation[];
  machineEvidence: MachineEvidenceEntry[];
  visualEvidence: VisualObservationEntry[];
  safetyNotice: SafetyNoticeEntry | null;
  safetyStop: SafetyStopEntry | null;
} {
  const citations: EvidenceCitation[] = [];
  const machineEvidence: MachineEvidenceEntry[] = [];
  const visualEvidence: VisualObservationEntry[] = [];
  let safetyNotice: SafetyNoticeEntry | null = null;
  let safetyStop: SafetyStopEntry | null = null;
  for (const e of Array.isArray(evidence) ? evidence : []) {
    if (isMachineEvidenceEntry(e)) machineEvidence.push(e);
    else if (isVisualObservationEntry(e)) visualEvidence.push(e);
    else if (isSafetyNoticeEntry(e)) safetyNotice = e;
    else if (isSafetyStopEntry(e)) safetyStop = e;
    else if (typeof e === "object" && e !== null && typeof (e as { docId?: unknown }).docId === "string") {
      citations.push(e as EvidenceCitation);
    }
  }
  return { citations, machineEvidence, visualEvidence, safetyNotice, safetyStop };
}

/** Hydration mapping (reload). STOPPED-TURN CONTRACT (STRM-2, no schema
 *  change): the server persists a client-stopped turn as
 *  `answer_status='error'` + `answer_text=<partial>`, evidence=[], basis=null;
 *  a provider-failure turn is `error` + `answer_text=NULL`. So on the client:
 *  error + text ⇒ a stopped turn (partial shown, "Stopped" caption, no
 *  citations, excluded from history); error + null ⇒ the existing error copy.
 *  Same rule the live path applies via `stoppedTurn`. */
export function persistedTurns(rows: PersistedTurn[]): HydratedTurn[] {
  return rows.flatMap((t) => {
    const stopped = t.answerStatus === "error" && !!t.answerText;
    const { citations, machineEvidence, visualEvidence, safetyNotice, safetyStop } = splitEvidence(t.evidence);
    // `safety_notice` is also used by the non-terminal energized-electrical
    // directive. New terminal rows carry `safety_stop`; the answer/basis shape
    // is the narrow compatibility rule for stops written before that marker.
    const terminalSafetyNotice =
      safetyNotice && (safetyStop || (t.answerStatus === "answered" && t.basis == null))
        ? safetyNotice
        : null;
    // #3841: a `safety_notice` that is NOT a terminal stop is the directive —
    // hydrate it into the same field the live reader fills, so the classic
    // page shows the same warning before and after a reload.
    const hazardNotice = safetyNotice && !terminalSafetyNotice ? safetyNotice : null;
    return [
      { id: `${t.id}-q`, role: "user" as const, content: t.question },
      {
        id: `${t.id}-a`,
        role: "assistant" as const,
        content:
          t.answerText ??
          (t.answerStatus === "insufficient_evidence" && visualEvidence.length > 0
            ? PHOTO_ABSTENTION_COPY
            : "I couldn't find that in the selected sources."),
        status: t.answerStatus as HydratedTurn["status"],
        citations: stopped ? [] : citations,
        // 084 (#3387): the persisted basis — the badge survives reload.
        basis: stopped ? null : (t.basis ?? null),
        // D5: the Machine Replay card survives reload too (stopped turns carry none).
        ...(!stopped && machineEvidence.length ? { machineEvidence } : {}),
        // D3 (S5): the Visual observation card survives reload the same way.
        // A failed answer (error, no text) shows none: its row keeps the photo
        // only so the question keeps it in the canonical shell (#4289 F4).
        ...(!stopped && t.answerStatus !== "error" && visualEvidence.length ? { visualEvidence } : {}),
        // Safety marker — a reloaded safety turn is distinguishable from a
        // normal `answered` turn: the `safetyNotice` field carries the trigger.
        ...(!stopped && terminalSafetyNotice ? { safetyNotice: terminalSafetyNotice } : {}),
        ...(!stopped && hazardNotice ? { hazardNotice } : {}),
        ...(stopped ? { stopped: true } : {}),
      },
    ];
  });
}

/** What a stopped generation becomes: the partial text stays, the turn is an
 *  `error` (never `answered`), and it carries no citations / basis / follow-ups
 *  — a stopped answer is not an answer (STRM-2).
 *
 *  `reason` separates the two ways a turn can end without a terminal `status`
 *  frame. Both are non-answers and both are excluded from history, but they are
 *  NOT the same event and must not read the same to a technician:
 *    - `"stopped"`   — the technician pressed Stop. Expected, their own action.
 *    - `"truncated"` — the stream ended on its own (ADR-0038 rule 6). Nobody
 *                      pressed anything; the answer may be missing content the
 *                      server did produce. Labelling this "Stopped" would blame
 *                      the technician for a transport failure. */
export function stoppedTurn<T extends { content: string }>(
  turn: T,
  partial: string,
  reason: "stopped" | "truncated" = "stopped",
): T & {
  status: "error";
  stopped: true;
  truncated: boolean;
  citations: EvidenceCitation[];
  basis: null;
  followups: string[];
} {
  return {
    ...turn,
    content: partial,
    status: "error",
    stopped: true,
    truncated: reason === "truncated",
    citations: [],
    basis: null,
    followups: [],
  };
}

/** Map a throwing reader abort to the same fail-closed stopped-turn contract as
 *  a non-throwing truncation. The one server determination that survives is a
 *  validated safety hard-stop; citations, basis and follow-ups never do. */
export function stoppedTurnFromAbort<T extends { content: string }>(turn: T, err: unknown) {
  const interrupted = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const stopped = stoppedTurn(turn, typeof interrupted.partial === "string" ? interrupted.partial : "");
  return isSafetyNoticeEntry(interrupted.safetyNotice)
    ? { ...stopped, safetyNotice: interrupted.safetyNotice }
    : stopped;
}

/** A non-user reader failure ordinarily follows the retry/rollback path. The
 *  sole exception is an already-received safety hard-stop: retain its partial
 *  and validated warning so a network reset cannot erase it. */
export function retainedSafetyStreamFailure(
  err: unknown,
): { partial: string; safetyNotice: SafetyNoticeEntry } | null {
  const interrupted = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  return isSafetyNoticeEntry(interrupted.safetyNotice)
    ? {
        partial: typeof interrupted.partial === "string" ? interrupted.partial : "",
        safetyNotice: interrupted.safetyNotice,
      }
    : null;
}

/** Project a stream that ended without `status`. `done:true` alone cannot say
 *  why it ended, so the caller's AbortSignal distinguishes technician Stop
 *  from a transport truncation. Safety remains sticky in either case. */
export function turnFromIncompleteStream<T extends { content: string }>(
  turn: T,
  result: Pick<StreamResult, "content" | "safetyNotice">,
  technicianStopped: boolean,
) {
  const interrupted = stoppedTurn(turn, result.content, technicianStopped ? "stopped" : "truncated");
  return result.safetyNotice ? { ...interrupted, safetyNotice: result.safetyNotice } : interrupted;
}
