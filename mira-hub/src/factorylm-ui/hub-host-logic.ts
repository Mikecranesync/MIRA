/**
 * Pure helpers for the Hub shell host (no React, no fetch) — what the host
 * decides is testable without a DOM: which notebook/thread opens first, what
 * the shell's context snapshot says about the machine, which sources a turn is
 * allowed to cite, and what history the canonical route receives.
 */
import { PROFILES, createShellState, shellReducer, type Attachment, type IdentityProposal, type InteractionTurn, type ManualSearchStatus, type ShellAction, type QuestionTarget, type ShellFixture, type ShellState } from "../../../packages/factorylm-interaction/src";
import type { EquipmentNotebook, NotebookSource } from "@/lib/equipment-notebooks";
import { buildChatBody, isAbortError, type ChatBody, type PersistedTurn, type StreamResult } from "@/components/equipment/notebook-chat-utils";
import { isSafetyNoticeEntry } from "@/lib/notebook-chat-types";
import { LEGACY_THREAD_ID, machineNameFor, notebookLabel, threadItemId, threadRefFromItem, type HubNotebook } from "./notebook-tree";
import { historyFromSavedTurns, type HistoryRow } from "@/capabilities/conversation-history";
import type { ScopeField } from "./bench-components-logic";
import { answerTurnId, contextFor, threadFromPersisted, type HubNotebookMeta } from "./to-interaction";
import { serverTurnIdFor } from "../../../packages/factorylm-ui/src/answer-actions";

/** The shell's fixture before any notebook loads: an empty, untitled thread. */
export const EMPTY_FIXTURE = {
  id: "hub-empty",
  title: "FactoryLM",
  review: { themes: ["light", "dark"] as const, viewports: ["desktop"] as const, surfaces: ["hub"] as const },
  thread: {
    id: "hub-empty:thread", tenantId: "tenant", notebookId: "", title: "FactoryLM", mode: "ask" as const,
    visibility: "workspace" as const, turns: [], createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z",
  },
  projects: [],
  machines: [],
  activeContext: { tenantId: "tenant", machineIdentity: "not_applicable" as const, evidenceAuthorization: "not_applicable" as const, capturedAt: "1970-01-01T00:00:00.000Z" },
  offline: { state: "online" as const, pendingChanges: 0 },
};

/**
 * The state `/v3` opens with. Navigation starts CLOSED (#4290): at phone width
 * the sidebar is a modal drawer, so opening it on every load put a menu over
 * the conversation and the technician had to dismiss it before typing. On a
 * desktop the sidebar is static and this flag has no effect (the drawer CSS,
 * `inert` and `topLayer` all key on the narrow-viewport query).
 */
export function initialHubShellState(): HubShellState {
  return shellReducer(createShellState(EMPTY_FIXTURE, PROFILES.hub), { type: "set-navigation-visible", visible: false });
}

export interface HubSelection {
  readonly notebookId: string;
  /** Server thread id, or `legacy` for the shared pre-THRD-0 conversation. */
  readonly threadId: string;
}

/** StreamResult before/after #3854 (which makes statusMessage explicit). */
export type CompatibleStreamResult = StreamResult & { statusMessage?: string | null };

/**
 * Sanitize a throwing stream abort into the only state a stopped shell turn
 * may retain: partial text plus an already-received authoritative Safety STOP.
 * Every evidence claim is reset explicitly.
 */
export function stoppedStreamResult(err: unknown): CompatibleStreamResult {
  const interrupted = err && typeof err === "object" ? err as Record<string, unknown> : {};
  return {
    content: typeof interrupted.partial === "string" ? interrupted.partial : "",
    citations: [],
    status: "error",
    statusMessage: null,
    basis: null,
    followups: [],
    machineEvidence: null,
    visualEvidence: null,
    safetyNotice: isSafetyNoticeEntry(interrupted.safetyNotice) ? interrupted.safetyNotice : null,
    // An interrupted stream keeps no evidence claim; the directive rides the
    // evidence frame, so it is not carried through a throwing abort (#3841).
    hazardNotice: null,
    sawStatus: false,
  };
}

/** Decide whether a throwing stream interruption contains state the live turn
 *  must retain. User aborts remain `stopped`; a network failure is retained
 *  only when it carries an authoritative safety warning and stays `failed`. */
export function retainedStreamInterruption(
  err: unknown,
): { result: CompatibleStreamResult; stopped: boolean } | null {
  const result = stoppedStreamResult(err);
  const stopped = isAbortError(err);
  return stopped || result.safetyNotice ? { result, stopped } : null;
}

/**
 * Opening a notebook without naming a thread (a sidebar project click, a
 * `?notebook=` link) starts a fresh chat, minted exactly as New chat mints one.
 * It used to resume the most recently updated thread, so a new question landed
 * under an old, unrelated conversation (#4444). Earlier threads stay listed in
 * the sidebar; a thread row or a link that names a thread opens that thread.
 */
export function openNotebookSelection(nb: Pick<HubNotebook, "id">, mint: () => string = newThreadId): HubSelection {
  return { notebookId: nb.id, threadId: mint() };
}

/**
 * A component the technician asked to see, to be shown in that conversation's checklist.
 * The navigator never selects (#5625 r2, Mike's B): the checklist opens on the component and
 * the technician selects it there, through the checklist's own checked write.
 */
export type EquipmentFocus = { notebookId: string; threadId: string; componentId: string; token: number };

/**
 * An answer from the equipment navigator, shown as a button inside the panel. It never changes
 * anything outside the panel by itself (#5625 r3 F12 / r4 F14, Mike's A): `here` = a part of the
 * open notebook ("Show in checklist"), otherwise another notebook or HOME ("Open"). Only the
 * technician's tap acts on it, and it lapses on any conversation change.
 */
export type EquipmentOffer = { target: QuestionTarget; here: boolean; generation: number; token: number };

/**
 * Where Ask about was pressed: the open conversation (null = HOME) and the host's navigation
 * generation, which moves on every conversation change, a return to the same one included.
 */
export type PickOrigin = { conversation: HubSelection | null; generation: number };

export type PickRoute =
  | { kind: "none" }
  | { kind: "offer"; offer: EquipmentOffer }
  | { kind: "dropped"; reason: "conversation_changed" | "answer_in_progress" };

/**
 * What an "Ask about" answer from the equipment navigator does: at most it puts a button in
 * the panel. The open notebook as a whole needs nothing. The answer arrives after the press; if
 * any conversation change happened in between (leaving and coming back included, #5625 r2 F3),
 * or an answer is streaming, it does nothing at all.
 */
export function pickRouteFor(
  target: QuestionTarget,
  origin: PickOrigin,
  now: { generation: number; selection: HubSelection | null; answering: boolean },
  token: number,
): PickRoute {
  if (origin.generation !== now.generation) return { kind: "dropped", reason: "conversation_changed" };
  if (now.answering) return { kind: "dropped", reason: "answer_in_progress" };
  const here = now.selection !== null && now.selection.notebookId === target.machineId;
  if (here && !target.componentId) return { kind: "none" };
  return { kind: "offer", offer: { target, here, generation: now.generation, token } };
}

/**
 * The technician tapped an offer. A part of the open notebook is shown in this conversation's
 * checklist; anything else opens that notebook in a fresh chat, as a project click does (#4444),
 * and shows the part there. An offer from an earlier conversation does nothing.
 */
export function openOffer(
  offer: EquipmentOffer,
  now: { generation: number; selection: HubSelection | null },
  mint: () => string = newThreadId,
): { open: HubSelection | null; focus: EquipmentFocus | null } | null {
  if (offer.generation !== now.generation) return null;
  const componentId = offer.target.componentId;
  const here = now.selection !== null && now.selection.notebookId === offer.target.machineId;
  const conversation = here ? now.selection! : openNotebookSelection({ id: offer.target.machineId }, mint);
  return {
    open: here ? null : conversation,
    focus: componentId ? { notebookId: conversation.notebookId, threadId: conversation.threadId, componentId, token: offer.token } : null,
  };
}

/**
 * Where a fresh mount lands: HOME — no notebook, composer enabled. The 2026-09-07
 * stranger walk recorded "cold launch drops into the last thread" as a failure;
 * the ChatGPT-first lock's L0 is a composer home that answers immediately.
 * `openNotebookSelection` is the deep-link / project-click entry.
 */
/**
 * #3882: the URL's notebook/thread is restored only from the notebook list, so
 * one failed list request on a cold restart used to strand the technician on
 * HOME with no Job Sheet. Wait this long before each retry; 401 is never
 * retried (signed out is an answer), and a superseded load stops early.
 */
export const NOTEBOOK_LIST_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
export async function loadNotebookListWithRetry<T>(
  get: () => Promise<{ status: number; data: T | null }>,
  opts: { sleep?: (ms: number) => Promise<void>; warn?: (msg: string) => void; isCurrent?: () => boolean } = {},
): Promise<{ status: number; data: T | null }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const warn = opts.warn ?? ((msg: string) => console.warn(msg));
  const isCurrent = opts.isCurrent ?? (() => true);
  let last: { status: number; data: T | null } = { status: 0, data: null };
  for (let attempt = 0; ; attempt++) {
    try {
      last = await get();
      if (last.data || last.status === 401) return last;
      warn(`[hub-host] notebook list failed: HTTP ${last.status} (attempt ${attempt + 1})`);
    } catch (err) {
      last = { status: 0, data: null };
      warn(`[hub-host] notebook list failed: ${err instanceof Error ? err.message : String(err)} (attempt ${attempt + 1})`);
    }
    const delay = NOTEBOOK_LIST_RETRY_DELAYS_MS[attempt];
    if (delay === undefined || !isCurrent()) return last;
    await sleep(delay);
    if (!isCurrent()) return last;
  }
}
export function landingSelection(notebooks: readonly HubNotebook[]): HubSelection | null {
  void notebooks; // HOME regardless of how many projects exist
  return null;
}

export type HomeSendPlan =
  | { kind: "loading" }
  | { kind: "existing"; notebookId: string }
  | { kind: "create"; body: { displayName: string; identitySourceType: "user" } };

/** A notebook with no machine behind it: no canonical binding and no
 *  manufacturer/model identity. Only such a notebook may host a HOME question,
 *  because the canonical route's general-mode prompt still appends the
 *  notebook's machine context (equipment, asset path, loaded documents). */
export function isUnboundNotebook(nb: Pick<HubNotebook, "asset" | "manufacturer" | "model">): boolean {
  return !nb.asset && !(nb.manufacturer ?? "").trim() && !(nb.model ?? "").trim();
}

/**
 * A HOME send is a new thread in an UNBOUND notebook, so the answer is truly
 * general: the list is ordered by last opened, so `notebooks[0]` would be the
 * machine notebook the technician was just in, and its identity would ride the
 * turn as machine context (alpha-remote #3875 F1). With no unbound notebook it
 * creates one ("General") through the exact body the legacy New-notebook
 * button posts. Until the list has loaded it must NOT send (F2): the Composer's
 * throw-keeps-the-draft contract covers that case; a send before the list is
 * known would create a duplicate "General".
 */
export function homeSendPlan(notebooks: readonly HubNotebook[] | null): HomeSendPlan {
  if (!notebooks) return { kind: "loading" };
  const unbound = notebooks.filter(isUnboundNotebook);
  // A notebook's NAME is machine context too ("Conveyor 4" colours the answer),
  // so the one literally called General wins; any other unbound one is next.
  const general = unbound.find((nb) => nb.displayName.trim().toLowerCase() === "general") ?? unbound[0];
  if (general) return { kind: "existing", notebookId: general.id };
  return { kind: "create", body: { displayName: "General", identitySourceType: "user" } };
}

/**
 * Addressable conversations (#3922): `/v3?notebook=<id>&thread=<id>` names ONE
 * persisted thread, bound or unbound — the same server ids the classic notebook
 * and the mobile adapter use, so a link copied from either resolves here. The
 * query-string form keeps the route at `src/app/v3/page.tsx` untouched.
 */
export const NOTEBOOK_PARAM = "notebook";
export const THREAD_PARAM = "thread";
/** The server's thread-id grammar (`normalizeNotebookThreadId`) plus the legacy marker. */
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

/**
 * The selection a URL names, or null for HOME. Unknown notebook → HOME (never a
 * guess at another project); a notebook without a thread → a fresh chat
 * (`openNotebookSelection`, #4444); a malformed thread id → the same fallback.
 * A well-formed thread id that is not (yet) in the list is kept: a fresh chat
 * has no server row until its first turn, and a reload must return to it — so
 * the host writes a minted thread back into the URL.
 */
export function selectionFromSearch(
  search: string,
  notebooks: readonly HubNotebook[],
  mint: () => string = newThreadId,
): HubSelection | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const notebookId = (params.get(NOTEBOOK_PARAM) ?? "").trim();
  if (!notebookId) return null;
  const nb = notebooks.find((n) => n.id === notebookId);
  if (!nb) return null;
  const threadId = (params.get(THREAD_PARAM) ?? "").trim();
  if (!threadId || (threadId !== LEGACY_THREAD_ID && !THREAD_ID_RE.test(threadId))) return openNotebookSelection(nb, mint);
  return { notebookId, threadId };
}

/** New chat belongs to the addressable notebook even before React hydrates it. */
export function newChatUnderRoute(
  search: string,
  notebooks: readonly HubNotebook[],
  mint: () => string = newThreadId,
): HubSelection | null {
  const notebookId = new URLSearchParams(search).get(NOTEBOOK_PARAM)?.trim();
  return notebookId && notebooks.some((notebook) => notebook.id === notebookId)
    ? { notebookId, threadId: mint() }
    : null;
}

/** The query string for a selection; HOME is the bare route. */
export function searchForSelection(sel: HubSelection | null): string {
  if (!sel) return "";
  const params = new URLSearchParams();
  params.set(NOTEBOOK_PARAM, sel.notebookId);
  params.set(THREAD_PARAM, sel.threadId);
  return `?${params.toString()}`;
}

/** The shell's thread id for a selection — same grammar mobile uses. */
export function shellThreadId(sel: HubSelection): string {
  return threadItemId(sel.notebookId, sel.threadId);
}

/**
 * #4690: the safety lines the server writes ABOVE an answer, split from the
 * answer so the shell can set them apart. Every one of them starts with "⚠️"
 * (hazard, restart, energized and step-flag banners) and is joined to the
 * answer by a blank line. On screen they rendered as an ordinary 3.5px-spaced
 * paragraph, so "⚠️ Isolation. Lock and tag…" ran straight into "Yes—switch off
 * the supply…" and read as part of the answer. Only LEADING paragraphs count; a
 * ⚠️ later in an answer stays where the writer put it. The text itself is
 * unchanged: `notes + separator + body` is the original string.
 */
export function splitLeadingSafetyNotes(text: string): { notes: string; body: string } {
  // Blank lines only: the next paragraph's own indentation (a code block) is the answer's.
  const boundary = /\n(?:[ \t]*\n)+/g;
  let end = 0; // end of the last leading ⚠️ paragraph
  let next = 0; // where the paragraph after it starts
  while (text.slice(next).trimStart().startsWith("⚠️")) {
    boundary.lastIndex = next;
    const m = boundary.exec(text);
    if (!m) return { notes: text.trim(), body: "" };
    end = m.index;
    next = m.index + m[0].length;
  }
  return next === 0 ? { notes: "", body: text } : { notes: text.slice(0, end).trim(), body: text.slice(next) };
}

/** #4695: the hydrate that tells the shell which thread is open (what `syncThread` dispatches). */
export function openThreadAction(sel: HubSelection, at: string): ShellAction {
  return {
    type: "hydrate",
    data: { thread: { ...EMPTY_FIXTURE.thread, id: shellThreadId(sel), notebookId: sel.notebookId, createdAt: at, updatedAt: at } },
  };
}

/** The host's actions: the shell's, plus an automatic landing (deep link, reload, first load). */
export type HubSendRecovery = {
  readonly body: ReturnType<typeof chatBodyFor> & { componentSelection?: ScopeField };
  readonly composition?: ReturnType<typeof chatBodyFor>;
  readonly attachedDocIds?: readonly string[];
  readonly unposted?: boolean;
  readonly bannerDismissed?: boolean;
  readonly fromReload?: boolean;
  readonly question: string;
  readonly refusedScope?: ScopeField;
  readonly recoveryId?: string;
  readonly error: string | null;
  readonly draftRevision?: number;
};

export const RELOAD_SEND_ERROR = "Not sent — Retry";

function pendingSendPrefix(actor: string, threadId: string): string {
  return `factorylm:pending-send:${encodeURIComponent(actor)}:${encodeURIComponent(threadId)}:`;
}

export function pendingSendKey(actor: string, threadId: string, recoveryId: string): string {
  return pendingSendPrefix(actor, threadId) + recoveryId;
}

/** Persist the exact wire body before POST. Its request ID and payload are
 * both required by the server's idempotency check. */
export function keepPendingSend(storage: Storage, actor: string, threadId: string, recovery: HubSendRecovery): string {
  const key = pendingSendKey(actor, threadId, sendRecoveryId(recovery));
  storage.setItem(key, JSON.stringify(recovery));
  return key;
}

export function pendingSends(storage: Storage, actor: string, threadId: string): { key: string; recovery: HubSendRecovery }[] {
  const prefix = pendingSendPrefix(actor, threadId);
  const found: { key: string; recovery: HubSendRecovery }[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    try {
      const recovery = JSON.parse(storage.getItem(key) ?? "null") as HubSendRecovery | null;
      if (typeof recovery?.question !== "string" || typeof recovery.body?.clientRequestId !== "string" ||
          typeof recovery.body.message !== "string" || key !== prefix + sendRecoveryId(recovery)) continue;
      found.push({ key, recovery });
    } catch {
      // One damaged entry must not hide the other pending questions.
    }
  }
  return found;
}

export type HubHostAction =
  | ShellAction
  | { readonly type: "land-thread"; readonly selection: HubSelection; readonly at: string }
  | { readonly type: "pending-attachments"; readonly threadIds: ReadonlySet<string>; readonly editedThreadId?: string }
  | { readonly type: "sent-draft"; readonly threadId: string; readonly question: string; readonly revision: number }
  | { readonly type: "recover-send"; readonly threadId: string; readonly recovery: HubSendRecovery; readonly restoreDraft: boolean }
  | { readonly type: "recover-attachment-draft"; readonly threadId: string; readonly recoveryId: string; readonly text: string; readonly notice: string; readonly restoreDraft?: boolean; readonly requiredAttachmentKinds?: readonly Attachment["kind"][] }
  | { readonly type: "restore-attachment-draft"; readonly threadId: string; readonly recoveryId: string }
  | { readonly type: "clear-recovery"; readonly threadId: string; readonly recoveryId: string }
  | { readonly type: "dismiss-recovery-error"; readonly threadId: string; readonly recoveryId: string }
  | { readonly type: "reconcile-send"; readonly threadId: string; readonly requestIds: ReadonlySet<string>; readonly replayableErrorIds?: ReadonlySet<string>; readonly confirmedThreadTitle?: string; readonly confirmed?: boolean }
  | { readonly type: "reconcile-notebook-list"; readonly notebooks: readonly Pick<HubNotebook, "id" | "threads">[] }
  | { readonly type: "clear-attachment-recovery"; readonly threadId: string; readonly recoveryId: string }
  | { readonly type: "dismiss-attachment-notice"; readonly threadId: string; readonly recoveryId: string }
  | { readonly type: "discard-attachment-question"; readonly threadId: string; readonly recoveryId: string };

/**
 * #4311 — successful retry clears the question it retried. The Hub also checks
 * draft revision so newly typed text survives even when it has the same words.
 */
export function draftAfterSendSucceeded(draft: string, question: string): string | null {
  return draft !== "" && draft.trim() === question.trim() ? "" : null;
}

type ParkedDraft = { readonly text: string; readonly revision: number };

type AttachmentRecovery = {
  readonly id: string;
  readonly question: string;
  readonly notice: string;
  readonly noticeDismissed?: boolean;
  readonly draftRevision?: number;

  readonly requiredAttachmentKinds?: readonly Attachment["kind"][];
};

type HubShellState = ShellState & {
  readonly draftRevision?: number;
  readonly draftSequence?: number;
  readonly draftsByThread?: ReadonlyMap<string, ParkedDraft>;
  readonly attachmentDraftThreads?: ReadonlySet<string>;
  readonly sendRecoveryByThread?: ReadonlyMap<string, readonly HubSendRecovery[]>;
  readonly confirmedThreadTitles?: ReadonlyMap<string, string>;
  readonly attachmentRecoveries?: ReadonlyMap<string, readonly AttachmentRecovery[]>;
};

/**
 * Use the same composite conversation ID for parked text, pending photos and
 * send recovery. The reducer sees the latest edit when navigation commits.
 */
export function sendRecoveryId(recovery: HubSendRecovery): string {
  return recovery.recoveryId ?? recovery.body.clientRequestId;
}

export function recoveryOwnsDraft(
  recovery: HubSendRecovery,
  revision: number | undefined,
  text: string,
  hasAttachments: boolean,
): boolean {
  return recovery.draftRevision !== undefined && recovery.draftRevision === revision &&
    recovery.question.trim() === text.trim() && !hasAttachments;
}

export function recoverySendBody(recovery: HubSendRecovery): HubSendRecovery["body"] {
  if (recovery.unposted) return recovery.composition ?? recovery.body;
  if (!recovery.refusedScope) return recovery.body;
  return { ...(recovery.composition ?? recovery.body), clientRequestId: crypto.randomUUID() };
}

export function hubHostReducer(state: HubShellState, action: HubHostAction): HubShellState {
  if (action.type === "land-thread") {
    // #4695: automatic landing keeps what was typed on HOME during loading.
    const landed = shellReducer(state, openThreadAction(action.selection, action.at));
    return state.draft && landed.draft !== state.draft ? shellReducer(landed, { type: "set-draft", draft: state.draft }) : landed;
  }

  if (action.type === "pending-attachments") {
    let next = { ...state, attachmentDraftThreads: action.threadIds };
    const threadId = action.editedThreadId;
    if (!threadId) return next;
    const active = threadId === state.thread.id;
    const parked = state.draftsByThread?.get(threadId);
    const previousRevision = active ? state.draftRevision : parked?.revision;
    if (previousRevision === undefined) return next;
    const revision = (state.draftSequence ?? 0) + 1;
    if (active) {
      next = { ...next, draftRevision: revision, draftSequence: revision };
    } else if (parked) {
      const draftsByThread = new Map(state.draftsByThread);
      draftsByThread.set(threadId, { ...parked, revision });
      next = { ...next, draftsByThread, draftSequence: revision };
    }
    // A replacement file still belongs to an interrupted-upload question.
    // Move that requirement with the draft while invalidating any older POST's
    // ownership of the text.
    const records = state.attachmentRecoveries?.get(threadId);
    if (!records?.some((record) => record.draftRevision === previousRevision)) return next;
    const attachmentRecoveries = new Map(state.attachmentRecoveries);
    attachmentRecoveries.set(threadId, records.map((record) =>
      record.draftRevision === previousRevision ? { ...record, draftRevision: revision } : record));
    return { ...next, attachmentRecoveries };
  }

  if (action.type === "sent-draft") {
    const active = action.threadId === state.thread.id;
    const draft = active && state.draftRevision !== undefined
      ? { text: state.draft, revision: state.draftRevision }
      : state.draftsByThread?.get(action.threadId);
    if (!draft || draft.revision !== action.revision || state.attachmentDraftThreads?.has(action.threadId) ||
        draftAfterSendSucceeded(draft.text, action.question) === null) return state;
    if (active) return hubHostReducer(state, { type: "set-draft", draft: "" });
    const draftsByThread = new Map(state.draftsByThread);
    draftsByThread.delete(action.threadId);
    return { ...state, draftsByThread };
  }

  if (action.type === "reconcile-notebook-list") {
    const confirmedThreadTitles = state.confirmedThreadTitles;
    if (!confirmedThreadTitles?.size) return state;
    const pending = new Map(confirmedThreadTitles);
    for (const id of pending.keys()) {
      const ref = threadRefFromItem(id);
      const notebook = action.notebooks.find((item) => item.id === ref?.notebookId);
      // A list response can omit the parent temporarily. The Projects
      // projection hides the row in that case, but keeps its confirmed title.
      if (notebook?.threads?.some((thread) => thread.id === ref?.threadId && thread.notebookId === notebook.id)) {
        pending.delete(id);
      }
    }
    return pending.size === confirmedThreadTitles.size ? state : { ...state, confirmedThreadTitles: pending };
  }

  if (action.type === "reconcile-send") {
    let next = state;
    for (const recovery of state.sendRecoveryByThread?.get(action.threadId) ?? []) {
      const requestId = recovery.body.clientRequestId;
      // A replayable saved error allows another exact POST. Detail may also
      // still show this error while a newer attempt with the same ID settles.
      if (recovery.unposted || !action.requestIds.has(requestId) || action.replayableErrorIds?.has(requestId)) continue;
      next = hubHostReducer(next, { type: "clear-recovery", threadId: action.threadId, recoveryId: sendRecoveryId(recovery) });
      if (recovery.draftRevision !== undefined) {
        next = hubHostReducer(next, {
          type: "sent-draft", threadId: action.threadId, question: recovery.question, revision: recovery.draftRevision,
        });
      }
    }
    if ((next !== state || action.confirmed) && action.confirmedThreadTitle !== undefined &&
        state.confirmedThreadTitles?.get(action.threadId) !== action.confirmedThreadTitle) {
      const confirmedThreadTitles = new Map(state.confirmedThreadTitles);
      confirmedThreadTitles.set(action.threadId, action.confirmedThreadTitle);
      return { ...next, confirmedThreadTitles };
    }
    return next;
  }

  if (action.type === "dismiss-recovery-error") {
    const recoveries = state.sendRecoveryByThread?.get(action.threadId);
    if (!recoveries?.some((recovery) => sendRecoveryId(recovery) === action.recoveryId)) return state;
    const sendRecoveryByThread = new Map(state.sendRecoveryByThread);
    sendRecoveryByThread.set(action.threadId, recoveries.map((recovery) =>
      sendRecoveryId(recovery) === action.recoveryId ? { ...recovery, bannerDismissed: true } : recovery));
    const next = { ...state, sendRecoveryByThread };
    return action.threadId === state.thread.id
      ? shellReducer(next, { type: "set-send-error", error: null })
      : next;
  }

  if (action.type === "clear-recovery") {
    const recoveries = state.sendRecoveryByThread?.get(action.threadId);
    const remaining = recoveries?.filter((recovery) => sendRecoveryId(recovery) !== action.recoveryId);
    if (!remaining || remaining.length === recoveries?.length) return state;
    const sendRecoveryByThread = new Map(state.sendRecoveryByThread);
    if (remaining.length) sendRecoveryByThread.set(action.threadId, remaining);
    else sendRecoveryByThread.delete(action.threadId);
    const next = { ...state, sendRecoveryByThread };
    const latest = remaining.at(-1);
    return action.threadId === state.thread.id && state.sendError === recoveries?.at(-1)?.error
      ? shellReducer(next, { type: "set-send-error", error: latest?.bannerDismissed ? null : latest?.error ?? null })
      : next;
  }

  if (action.type === "clear-attachment-recovery" || action.type === "restore-attachment-draft" ||
      action.type === "dismiss-attachment-notice" || action.type === "discard-attachment-question") {
    const records = state.attachmentRecoveries?.get(action.threadId);
    const record = records?.find((item) => item.id === action.recoveryId);
    if (!records || !record) return state;
    const revision = action.threadId === state.thread.id
      ? state.draftRevision : state.draftsByThread?.get(action.threadId)?.revision;
    if (action.type === "discard-attachment-question" && record.draftRevision !== undefined &&
        record.draftRevision === revision && state.attachmentDraftThreads?.has(action.threadId)) return state;
    const attachmentRecoveries = new Map(state.attachmentRecoveries);
    if (action.type === "restore-attachment-draft") {
      if (action.threadId !== state.thread.id || state.draft || state.attachmentDraftThreads?.has(action.threadId)) return state;
      const restored = hubHostReducer(state, { type: "set-draft", draft: record.question });
      attachmentRecoveries.set(action.threadId, records.map((item) =>
        item === record ? { ...item, draftRevision: restored.draftRevision } : item));
      return { ...restored, attachmentRecoveries };
    }
    if (action.type === "dismiss-attachment-notice") {
      attachmentRecoveries.set(action.threadId, records.map((item) =>
        item === record ? { ...item, noticeDismissed: true } : item));
      return { ...state, attachmentRecoveries };
    }
    const remaining = records.filter((item) => item !== record);
    if (remaining.length) attachmentRecoveries.set(action.threadId, remaining);
    else attachmentRecoveries.delete(action.threadId);
    const next = { ...state, attachmentRecoveries };
    return action.type === "discard-attachment-question" && record.draftRevision !== undefined
      ? hubHostReducer(next, { type: "sent-draft", threadId: action.threadId, question: record.question, revision: record.draftRevision })
      : next;
  }

  if (action.type === "recover-send" || action.type === "recover-attachment-draft") {
    const active = action.threadId === state.thread.id;
    const saved = state.draftsByThread?.get(action.threadId);
    const restore = (action.type === "recover-attachment-draft" ? action.restoreDraft !== false : action.restoreDraft)
      && !(active ? state.draft : saved) && !state.attachmentDraftThreads?.has(action.threadId);
    const revision = (state.draftSequence ?? 0) + 1;

    let next = state;
    if (action.type === "recover-send") {
      const sendRecoveryByThread = new Map(state.sendRecoveryByThread);
      const existing = sendRecoveryByThread.get(action.threadId) ?? [];
      const recoveryId = sendRecoveryId(action.recovery);
      if (action.recovery.fromReload && existing.some((item) => sendRecoveryId(item) === recoveryId)) return state;
      const recovery = {
        ...action.recovery,
        draftRevision: restore ? revision : action.recovery.draftRevision,
      };
      const peers = existing.filter((item) => sendRecoveryId(item) !== recoveryId);
      sendRecoveryByThread.set(action.threadId, [...peers, recovery]);
      next = { ...state, sendRecoveryByThread };
      if (active) next = shellReducer(next, { type: "set-send-error", error: action.recovery.error });
    } else {
      const attachmentRecoveries = new Map(state.attachmentRecoveries);
      const recovery: AttachmentRecovery = {
        id: action.recoveryId, question: action.text, notice: action.notice,
        draftRevision: restore ? revision : undefined,
        requiredAttachmentKinds: action.requiredAttachmentKinds,
      };
      const peers = attachmentRecoveries.get(action.threadId) ?? [];
      attachmentRecoveries.set(action.threadId, [...peers.filter((item) => item.id !== recovery.id), recovery]);
      next = { ...state, attachmentRecoveries };
      if (active && action.restoreDraft !== false) next = shellReducer(next, { type: "set-send-error", error: null });
    }
    if (!restore) return next;

    const text = action.type === "recover-send" ? action.recovery.question : action.text;
    if (active) {
      const restored = shellReducer(next, { type: "set-draft", draft: text });
      return { ...restored, draftSequence: revision, draftRevision: revision };
    }
    const draftsByThread = new Map(state.draftsByThread);
    draftsByThread.set(action.threadId, { text, revision });
    return { ...next, draftsByThread, draftSequence: revision };
  }

  const next = shellReducer(state, action);
  if (action.type === "set-draft" && next !== state) {
    const revision = (state.draftSequence ?? 0) + 1;
    const draftRevision = next.draft ? revision : undefined;
    const threadId = state.thread.id;
    const records = state.attachmentRecoveries?.get(threadId);
    const edited = { ...next, draftSequence: revision, draftRevision };
    if (state.draftRevision === undefined || !records?.some((record) => record.draftRevision === state.draftRevision)) return edited;
    // Editing the recovered question does not waive the need for its files.
    // Clearing the field saves the interrupted question separately.
    const attachmentRecoveries = new Map(state.attachmentRecoveries);
    attachmentRecoveries.set(threadId, records.map((record) => record.draftRevision === state.draftRevision
      ? { ...record, draftRevision, question: next.draft.trim() || record.question }
      : record));
    return { ...edited, attachmentRecoveries };
  }
  if (action.type !== "hydrate" || next.thread.id === state.thread.id) return next;

  const outgoingDraft = state.thread.id !== EMPTY_FIXTURE.thread.id
    && state.draft && state.draftRevision !== undefined
    ? { text: state.draft, revision: state.draftRevision }
    : undefined;
  const incomingDraft = state.draftsByThread?.get(next.thread.id);
  const incomingRecovery = state.sendRecoveryByThread?.get(next.thread.id)?.at(-1);
  const incomingError = incomingRecovery?.bannerDismissed ? null : incomingRecovery?.error ?? null;
  const opened = shellReducer(next, { type: "set-send-error", error: incomingError });
  if (!outgoingDraft && !incomingDraft) return { ...opened, draftRevision: undefined };

  const draftsByThread = new Map(state.draftsByThread);
  if (outgoingDraft) draftsByThread.set(state.thread.id, outgoingDraft);
  // The active composer owns the current draft. Clearing or sending it must
  // never bring back an older parked copy on a later visit.
  draftsByThread.delete(next.thread.id);
  const restored = incomingDraft ? shellReducer(opened, { type: "set-draft", draft: incomingDraft.text }) : opened;
  return { ...restored, draftsByThread, draftRevision: incomingDraft?.revision };
}

/**
 * #4695: the thread the shell shows while a selection's detail is still loading.
 * It carries the OPEN thread's id and notebook, the same identity `syncThread`
 * stored. The reducer's `hydrate` blanks the draft whenever the thread id
 * changes, so the old placeholder id (`hub-empty:thread`) wiped the composer on
 * every render while the turns loaded and kept only the last keystroke: typing
 * "How do I…" on a slow link sent "do I…". HOME (no selection) keeps the
 * fixture thread, whose id is also the state's initial thread id.
 */
export function loadingThread(selection: HubSelection | null, turns: readonly InteractionTurn[]) {
  const base = selection
    ? { ...EMPTY_FIXTURE.thread, id: shellThreadId(selection), notebookId: selection.notebookId }
    : EMPTY_FIXTURE.thread;
  return turns.length ? { ...base, turns: [...turns] } : base;
}

/**
 * The notebook-detail query for a selection. ALWAYS names the thread — including
 * the legacy one as `?threadId=legacy` (Codex #3839 review): the GET route treats
 * an OMITTED threadId as "no thread predicate" and returns every thread's turns,
 * whereas an explicit `legacy` is what selects `thread_id IS NULL`. Omitting it
 * for the legacy selection hydrated the viewer's named-thread turns into the
 * legacy conversation and then forwarded that mixed history on the next send.
 */
export function detailQueryFor(sel: HubSelection): string {
  return `?threadId=${encodeURIComponent(sel.threadId)}`;
}

/** Server-owned identity → shell meta. `identityConfirmed` is true only when the
 *  notebook's identity is user-confirmed/verified AND the binding is confirmed.
 *  `sources` (the notebook's loaded sources) become `notebookDocIds`, which the
 *  basis chip needs before it may say "this notebook's sources" (#4025);
 *  without them meta carries none and the chip never says it. */
export function metaFor(
  nb: EquipmentNotebook,
  sel: HubSelection,
  tenantId: string | null,
  capturedAt: string,
  sources?: readonly Pick<NotebookSource, "docId" | "matchState">[],
): HubNotebookMeta {
  const asset = nb.asset
    ? { id: nb.asset.entityId, name: machineNameFor(nb), unsPath: null }
    : null;
  const identitySettled = nb.identityStatus === "user_confirmed" || nb.identityStatus === "verified";
  const confirmed = identitySettled && !!nb.asset?.confirmedAt;
  return {
    notebookId: nb.id,
    threadId: shellThreadId(sel),
    title: notebookLabel(nb),
    tenantId,
    asset,
    identityConfirmed: confirmed,
    // Light-review fix (PR #4195): deliberately NOT gated on `asset`
    // binding like `identityConfirmed` above — the #4120 identity_proposal
    // confirm route (`identity/confirm/route.ts`) settles manufacturer/model/
    // identityStatus directly and never creates an asset binding, so that
    // common case needs this field even when `identityConfirmed` is false.
    confirmedIdentity: identitySettled && nb.manufacturer && nb.model ? { manufacturer: nb.manufacturer, model: nb.model } : null,
    ...(sources ? { notebookDocIds: notebookSourceDocIds(sources) } : {}),
    capturedAt,
  };
}

/** Which sources a turn may cite: switched on AND approved — the server's own
 *  rule (`validateChatSources`). Sending a switched-on source that is only a
 *  suggestion makes the server refuse the whole turn (`source_not_in_notebook`),
 *  so one unapproved document would break every question in the project (#5456). */
export function enabledDocIds(sources: readonly Pick<NotebookSource, "docId" | "enabledByDefault" | "matchState">[]): string[] {
  return sources.filter((s) => s.enabledByDefault && (s.matchState === "user_confirmed" || s.matchState === "verified")).map((s) => s.docId);
}

/** The ready manual a status names, only when this project's Sources would send it now. */
export function currentReadyManualId(
  status: { sourceState?: string; readySourceDocId?: string } | null | undefined,
  sources: readonly (Pick<NotebookSource, "docId" | "enabledByDefault" | "matchState"> & { readiness?: { canChat: boolean } })[],
): string | null {
  if (status?.sourceState !== "ready" || !status.readySourceDocId) return null;
  const source = sources.find(source => source.docId === status.readySourceDocId);
  return source?.readiness?.canChat && enabledDocIds([source]).length > 0 ? source.docId : null;
}

/**
 * Re-read a project only while it is still the one on screen (#5456, Codex r1
 * F1 on #5488). A write started in project A can finish after the technician
 * opened project B; re-reading A then would be the newest load, and A's detail
 * would be committed under B's selection. Resolves false without loading when
 * `sel` is no longer the current selection (another project, another thread,
 * or the host is gone).
 */
export function reloadIfStillSelected(
  current: Pick<HubSelection, "notebookId" | "threadId"> | null,
  sel: HubSelection,
  load: (sel: HubSelection) => Promise<boolean>,
): Promise<boolean> {
  if (!current || current.notebookId !== sel.notebookId || current.threadId !== sel.threadId) return Promise.resolve(false);
  return load(sel);
}

/** The notebook's own sources, enabled or not — what the basis chip may call
 *  "this notebook's sources" (#4025). A rejected match was never one. */
export function notebookSourceDocIds(sources: readonly Pick<NotebookSource, "docId" | "matchState">[]): string[] {
  return sources.filter((s) => s.docId !== "" && s.matchState !== "rejected").map((s) => s.docId);
}

type RetainedTurnAnchor = {
  clientRequestId: string;
  precedingAnswerIds: ReadonlySet<string>;
  precedingRequestIds: ReadonlySet<string>;
  serverCreatedAt?: string | null;
};

type ChronologicalTurn = PersistedTurn & { createdAt?: string };

const ISO_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|([+-]\d{2}):?(\d{2}))$/i;

type ParsedServerTimestamp = readonly [ms: number, subMsMicros: number];

/** Parse a server-issued timestamp to `[epochMs, subMsMicros]` for exact
 *  chronological ordering, preserving PostgreSQL's 6-digit microsecond precision. */
function parseServerTimestamp(value: string | null | undefined): ParsedServerTimestamp | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const iso = ISO_TIMESTAMP_RE.exec(trimmed);
  if (iso) {
    const [, base, frac = "", tz, tzH, tzM] = iso;
    const normalizedTz = tzH && tzM ? `${tzH}:${tzM}` : tz.toUpperCase();
    const padded = frac.slice(0, 6).padEnd(6, "0");
    const ms = Date.parse(`${base}.${padded.slice(0, 3)}${normalizedTz}`);
    if (!Number.isFinite(ms)) return null;
    return [ms, Number(padded.slice(3, 6))];
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? [ms, 0] : null;
}

function compareServerTimestamps(left: ParsedServerTimestamp, right: ParsedServerTimestamp): number {
  return left[0] !== right[0] ? left[0] - right[0] : left[1] - right[1];
}

/** Place local exchanges in server creation order when the server supplied
 *  timestamps; otherwise place after their known saved predecessor (or at the
 *  tail when no predecessor is known, since an unseen pending turn from another
 *  tab cannot appear in this tab's send-time snapshot). */
export function orderConversationExchanges<T extends RetainedTurnAnchor>(
  rows: readonly ChronologicalTurn[],
  retained: readonly T[],
): ({ savedIndex: number; retained?: T } | { savedIndex: null; retained: T })[] {
  const savedRequestIds = new Set(rows.map((row) => row.clientRequestId));
  const retainedByRequest = new Map(retained.map((exchange) => [exchange.clientRequestId, exchange]));
  const rowTimestamps = rows.map((row) => parseServerTimestamp(row.createdAt));
  const hasRowTimestamps = rowTimestamps.some((value) => value !== null);
  const retainedBeforeAll: T[] = [];
  const retainedAfter = new Map<string, T[]>();
  const retainedAtTail: T[] = [];
  const isKnownPredecessor = (row: ChronologicalTurn, exchange: T) =>
    exchange.precedingAnswerIds.has(answerTurnId(row.id)) ||
    (row.clientRequestId != null && exchange.precedingRequestIds.has(row.clientRequestId));

  for (const exchange of retainedByRequest.values()) {
    if (savedRequestIds.has(exchange.clientRequestId)) continue;
    const exchangeTs = parseServerTimestamp(exchange.serverCreatedAt);
    if (exchangeTs !== null && hasRowTimestamps) {
      let anchorId: string | null = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const ts = rowTimestamps[i];
        if (ts !== null ? compareServerTimestamps(ts, exchangeTs) <= 0 : isKnownPredecessor(rows[i], exchange)) {
          anchorId = rows[i].id;
          break;
        }
      }
      if (anchorId === null) {
        retainedBeforeAll.push(exchange);
      } else {
        const bucket = retainedAfter.get(anchorId) ?? [];
        bucket.push(exchange);
        retainedAfter.set(anchorId, bucket);
      }
      continue;
    }
    const predecessor = rows.findLast((row) => isKnownPredecessor(row, exchange));
    if (predecessor) {
      const bucket = retainedAfter.get(predecessor.id) ?? [];
      bucket.push(exchange);
      retainedAfter.set(predecessor.id, bucket);
    } else {
      retainedAtTail.push(exchange);
    }
  }

  const sortBucket = (bucket: T[]) => {
    if (bucket.length < 2) return bucket;
    return [...bucket].sort((left, right) => {
      const l = parseServerTimestamp(left.serverCreatedAt);
      const r = parseServerTimestamp(right.serverCreatedAt);
      if (l === null || r === null) return 0;
      return compareServerTimestamps(l, r);
    });
  };

  return [
    ...sortBucket(retainedBeforeAll).map((exchange) => ({ savedIndex: null, retained: exchange })),
    ...rows.flatMap((row, index) => [
      { savedIndex: index, retained: row.clientRequestId ? retainedByRequest.get(row.clientRequestId) : undefined },
      ...sortBucket(retainedAfter.get(row.id) ?? []).map((exchange) => ({ savedIndex: null, retained: exchange })),
    ]),
    ...sortBucket(retainedAtTail).map((exchange) => ({ savedIndex: null, retained: exchange })),
  ];
}

/** Multi-turn memory for the route. Keep the transcript order, then apply the
 * same safety and stopped/error filtering as the server's saved-turn history. */
export function historyRows(
  rows: readonly ChronologicalTurn[],
  retained: readonly (RetainedTurnAnchor & { question: string; result: CompatibleStreamResult })[] = [],
): HistoryRow[] {
  if (!retained.length) return historyFromSavedTurns(rows);

  const ordered = orderConversationExchanges(rows, retained.filter(({ result }) => result.sawStatus));
  const turnFromStream = ({ question, result }: (typeof retained)[number]) => ({
    question,
    answerStatus: result.status,
    answerText: result.content,
    evidence: result.safetyNotice ? [result.safetyNotice] : [],
  });
  return historyFromSavedTurns(ordered.map(({ savedIndex, retained: exchange }) => {
    if (savedIndex === null) return turnFromStream(exchange);
    const saved = rows[savedIndex];
    // A confirmed replay can replace the previous error for this request.
    return exchange && saved.answerStatus === "error" && exchange.result.status !== "error"
      ? turnFromStream(exchange)
      : saved;
  }));
}

/** A confirmed stream with a visible answer needs no prompt to load it. */
export function needsSavedTurnRefresh(result: CompatibleStreamResult): boolean {
  if (!result.sawStatus) return false;
  if (result.status === "error") return true;
  return result.status === "answered" && !(
    result.content.trim() || result.safetyNotice || result.identityProposal || result.machineEvidence || result.visualEvidence
  );
}

/** The first-run line under the greeting: claims only what this notebook can do. */
export function groundingLineFor(nb: EquipmentNotebook | null, enabledCount: number): string | undefined {
  if (!nb) return "General question — answered from general knowledge, nothing cited. Pick a project to ask about its manuals.";
  const label = nb.asset ? machineNameFor(nb) : notebookLabel(nb);
  if (enabledCount === 0) return `${label} has no selected sources yet — general help only, nothing is cited.`;
  return `Answers cite ${enabledCount} selected source${enabledCount === 1 ? "" : "s"} for ${label}.`;
}

/** The Composer's contract: a hook that THROWS keeps the draft and shows this text. */
export const NO_PROJECT_ERROR = "Still loading your projects — try again in a moment.";

/**
 * The canonical route's request body for one send. With no enabled sources the
 * turn is sent in `mode: "general"` — the only mode in which the route serves a
 * zero-source question (PRD law 6: general help is always available; Codex
 * #3839 Spec P1). With sources it is the ordinary cited turn.
 */
export function chatBodyFor(
  question: string,
  docIds: readonly string[],
  history: ReturnType<typeof historyRows>,
  sel: HubSelection,
  rider?: {
    visualEvidence?: { fileId: string; capturedAt: string };
    guidedEscalation?: { sessionId: string };
    /** TASK-S3: the open Living Work Sheet job, read by the chat route as
     *  the literal field `livingSheetJobId` (chat/route.ts) to decide
     *  whether to run the $0 proposer and tee a sheet_receipt frame. Sent
     *  only while a sheet is open for THIS notebook — never a stale job id
     *  left over from a different notebook. */
    livingSheetJobId?: string;
  },
): ChatBody & {
  threadId: string | null;
  mode?: "general";
  visualEvidence?: { fileId: string; capturedAt: string };
  guidedEscalation?: { sessionId: string };
  livingSheetJobId?: string;
} {
  const base = buildChatBody(question, [...docIds], history);
  const visual = rider?.visualEvidence;
  return {
    ...base,
    threadId: sel.threadId === LEGACY_THREAD_ID ? null : sel.threadId,
    // A zero-source turn is served ONLY in general mode — including a photo
    // turn: the chat route lets a visual claim past the early no-sources check
    // just to verify it, then refuses a non-general zero-source turn (422
    // no_sources_selected — caught by the live /v3 photo proof, #4024).
    ...(docIds.length === 0 ? { mode: "general" as const } : {}),
    ...(visual ? { visualEvidence: visual } : {}),
    ...(rider?.guidedEscalation ? { guidedEscalation: rider.guidedEscalation } : {}),
    ...(rider?.livingSheetJobId ? { livingSheetJobId: rider.livingSheetJobId } : {}),
  };
}

/**
 * WP-1 guided dead end: the hand-off is a general-mode turn (no sources) that names the guided
 * session, so the chat route can confirm the dead end and answer from general knowledge, labelled
 * as such (owner decision 2026-10-21). The server, not this body, decides whether it qualifies.
 */
export function guidedDeadEndBody(
  question: string,
  sessionId: string,
  history: ReturnType<typeof historyRows>,
  sel: HubSelection,
): ReturnType<typeof chatBodyFor> {
  return chatBodyFor(question, [], history, sel, { guidedEscalation: { sessionId } });
}

/**
 * The route's error codes in plain language — every code the route can return
 * (`chat/route.ts`), never a bare status. Unknown codes get the generic line.
 */
export function errorMessageFor(code: string, status: number): string {
  switch (code) {
    case "no_sources_selected":
      return "This notebook has no selected sources yet. Add a manual to it, then ask.";
    case "approved_context":
      return "MIRA needs approved context for this machine before it will answer.";
    case "notebook_not_found":
      return "That notebook is gone. Pick another project.";
    case "message_too_long":
      return "That question is too long. Shorten it and ask again.";
    case "message_required":
      return "Type a question before sending.";
    case "invalid_thread_id":
      return "This conversation can't be reached. Start a new chat and ask again.";
    case "machine_evidence_invalid":
      return "The machine evidence attached to this question was not valid. Ask again without it.";
    case "invalid_json":
      return "The question could not be sent. Try again.";
    // Bench components: the header's component no longer matches the server's.
    case "selection_changed":
      return "The component for this chat was changed on another screen. Check the header and ask again.";
    default:
      return status === 412
        ? "MIRA needs approved context for this machine before it will answer."
        : "MIRA couldn't answer that just now.";
  }
}

/**
 * #4311 — a send that never reached the route surfaces as the browser's own
 * TypeError text ("Failed to fetch" in Chromium, "Load failed" in WebKit,
 * "NetworkError when attempting to fetch resource." in Gecko). None of that is
 * written for a technician on a phone. Everything else that reaches the send
 * error is already plain language (`errorMessageFor`), so it passes through.
 * Anchored at the start only: a runtime that decorates the phrase with a
 * suffix is still reporting a network failure.
 */
const NETWORK_FAILURE_RE = /^(failed to fetch|load failed|networkerror when attempting to fetch resource|network request failed)\b/i;
export const NETWORK_FAILURE_MESSAGE = "The request didn't go through. Check the connection, then try again.";

export function sendFailureMessage(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err ?? "")).trim();
  if (NETWORK_FAILURE_RE.test(raw)) return NETWORK_FAILURE_MESSAGE;
  return raw || "MIRA couldn't answer that just now.";
}

/** The initial shell fixture for a hydrated notebook. */
export function fixtureFor(
  nb: EquipmentNotebook,
  sel: HubSelection,
  rows: readonly (PersistedTurn & { createdAt?: string })[],
  meta: HubNotebookMeta,
  projects: ShellFixture["projects"],
  machines: ShellFixture["machines"],
): ShellFixture {
  return {
    id: `hub-${nb.id}`,
    title: notebookLabel(nb),
    review: { themes: ["light", "dark"], viewports: ["desktop", "tablet", "mobile"], surfaces: ["hub"] },
    thread: threadFromPersisted(rows, meta),
    projects,
    machines,
    activeContext: contextFor(meta),
    offline: { state: "online", pendingChanges: 0 },
  };
}

/**
 * Latest-request gate for an async load whose result must only be committed if
 * it still belongs to the CURRENT selection (Codex #3839 F3). Select A, select
 * B, B resolves, then A resolves late: without this, A's detail would land
 * under B's selection and a send could post B's thread with A's sources and
 * history. `begin()` mints a token for a new load; `invalidate()` retires every
 * outstanding token (on selection change / unmount); `isCurrent(token)` is the
 * commit check. Pure, so the race is testable without mounting the host.
 */
export interface LatestRequestGate {
  begin(): number;
  invalidate(): void;
  isCurrent(token: number): boolean;
}

export function latestRequestGate(): LatestRequestGate {
  let current = 0;
  return {
    begin: () => ++current,
    invalidate: () => { current++; },
    isCurrent: (token) => token === current,
  };
}

/** A fresh client-minted thread id for "New chat" (server accepts [A-Za-z0-9][A-Za-z0-9._:-]{0,119}). */
export function newThreadId(random: () => string = () => globalThis.crypto.randomUUID()): string {
  return random().replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 120) || `t${Date.now()}`;
}

/** What `applyConfirmIdentityResult` needs to apply a confirm's side
 *  effects — the same seams `hub-host.tsx` already owns (`loadDetail`, the
 *  manual-search driver's `seed`, and a read of the LATEST selection). */
export interface ConfirmIdentityEffects {
  /** Resolves `true` when the refreshed detail was applied, `false` when it
   *  was not (HTTP error, no data). A newer load superseding this one counts
   *  as applied: it started after the identity write, so it carries it. */
  readonly loadDetail: (sel: HubSelection) => Promise<boolean | void> | boolean | void;
  readonly seedDriver: (notebookId: string, status: ManualSearchStatus) => void;
  /** The CURRENT selection, read fresh — never the one captured when the
   *  confirm request was made. */
  readonly currentSelection: () => HubSelection | null;
}

/**
 * Codex round 5 F16 (#4195) — `onConfirmIdentity`'s post-await completion,
 * extracted so the race is testable without mounting `hub-host.tsx` (no
 * jsdom/@testing-library/react here — same reasoning as
 * `manual-search-driver.ts`'s own extraction, see its header).
 *
 * The bug: `onConfirmIdentity` captures `notebookId` from the selection
 * BEFORE awaiting the POST, but used to reread `selectionRef.current` AFTER
 * the await to decide what to `loadDetail`/seed — so a technician who
 * confirmed on notebook A, then navigated to notebook B before A's response
 * arrived, had A's manufacturer/model/generation silently seeded onto B's
 * follower (and B's detail re-fetched under A's identity, #4219 Codex r2/r3
 * F1 narrow this further — see below). The fix: bind completion to
 * `requestedNotebookId` (the notebook THIS confirm was actually for), and
 * discard both side effects — never partially apply one — when the CURRENT
 * selection no longer matches it. Returning to A later is unaffected: it
 * hydrates from its own fresh `loadDetail`/GET, never from this discarded
 * completion.
 */
export async function applyConfirmIdentityResult(
  requestedNotebookId: string,
  proposal: { readonly manufacturer: string; readonly model: string },
  data: { readonly searching: boolean; readonly startedAt?: string },
  effects: ConfirmIdentityEffects,
): Promise<"refreshed" | "failed" | "skipped"> {
  const sel = effects.currentSelection();
  if (!sel || sel.notebookId !== requestedNotebookId) return "skipped";
  // #4219 Codex F1: wait for the refresh, so the card shows "ready" only once
  // the promoted manual is in the host's source scope; a send in between
  // would otherwise go out with the old (possibly empty) sourceDocIds. The
  // identity write already succeeded, so a failed refresh is logged, not
  // reported as a failed confirmation; the next detail load picks it up.
  // #4219 Codex r2 F1: report whether the refresh applied, so the caller can
  // stop claiming the manual is ready when the scope never caught up.
  let applied: boolean;
  try {
    applied = (await effects.loadDetail(sel)) !== false;
  } catch (err) {
    console.error("[hub-host] detail refresh after confirm failed:", err instanceof Error ? err.message : err);
    applied = false;
  }
  // #4219 Codex r3 F1: if the technician left this notebook while the
  // refresh ran, its outcome no longer describes what they are looking at.
  if (effects.currentSelection()?.notebookId !== requestedNotebookId) return "skipped";
  const outcome = applied ? "refreshed" : "failed";
  // #4195 round 2/3 F4: a confirm that STARTED a search is followed the same
  // way hydration is (F6) — seed the SAME driver, no second timer. Seeded on
  // BOTH "refreshed" and "failed" (the search itself is a server-side fact
  // independent of whether this particular scope refresh landed) — never on
  // "skipped", since the technician has already left this notebook.
  if (data.searching) {
    effects.seedDriver(requestedNotebookId, {
      manufacturer: proposal.manufacturer,
      model: proposal.model,
      running: true,
      ...(data.startedAt ? { startedAt: data.startedAt } : {}),
    });
  }
  return outcome;
}

/**
 * #4219 Codex r3 F1 — detail loads supersede each other (a newer load aborts
 * the older one). A superseded load must not report success just because it
 * was cancelled: it reports the outcome of the load that REPLACED it, so a
 * confirm whose refresh was superseded by a failing load still learns that
 * the scope never caught up. `run` receives `follow()`, which a superseded
 * load returns instead of its own result.
 */
export function createLatestLoadTracker(): {
  start(run: (follow: () => Promise<boolean>) => Promise<boolean>): Promise<boolean>;
} {
  let latest: Promise<boolean> | null = null;
  return {
    start(run) {
      let self: Promise<boolean> | null = null;
      const follow = (): Promise<boolean> => (latest && latest !== self ? latest : Promise.resolve(false));
      self = run(follow);
      latest = self;
      return self;
    },
  };
}


/** TASK-S3: a chat turn carries `livingSheetJobId` only when a sheet job is
 *  open on the SAME notebook, so switching notebooks never sends a stale id. */
export function withLivingSheetRider<B extends object>(
  body: B,
  notebookId: string,
  openJob: { notebookId: string; jobId: string } | null,
): B | (B & { livingSheetJobId: string }) {
  return openJob && openJob.notebookId === notebookId ? { ...body, livingSheetJobId: openJob.jobId } : body;
}

/** The identity confirm request body (#6085: a ticked number rides as `confirmedNumber`; an
 *  offered but unticked one is never sent). */
export function identityConfirmBody(proposal: IdentityProposal): Record<string, string> {
  const body: Record<string, string> = { manufacturer: proposal.manufacturer, model: proposal.model };
  if (proposal.catalogNumber) body.catalogNumber = proposal.catalogNumber;
  if (proposal.confirmedNumber) body.confirmedNumber = proposal.confirmedNumber;
  return body;
}

const THREAD_TITLE_MAX_CHARS = 60;

/**
 * #6508: derive a readable sidebar thread title from the first user question
 * while the notebook list catches up, instead of falling back to the generic
 * "Saved conversation" placeholder. Returns empty string only when no question
 * text exists yet.
 */
export function firstThreadQuestionTitle(question: string | null | undefined): string {
  const clean = (question ?? "").trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return clean.length > THREAD_TITLE_MAX_CHARS
    ? `${clean.slice(0, THREAD_TITLE_MAX_CHARS - 1).trimEnd()}…`
    : clean;
}

export type RetainedPassdownCandidate = {
  readonly id: string;
  readonly clientRequestId: string;
  readonly stopped: boolean;
  readonly result: Pick<CompatibleStreamResult, "sawStatus" | "status" | "safetyNotice">;
};

function isRetainedTurnEligibleForPassdown(exchange: RetainedPassdownCandidate): boolean {
  return exchange.result.sawStatus &&
    !exchange.stopped &&
    exchange.result.status !== "error" &&
    !exchange.result.safetyNotice;
}

/**
 * #6508 & #6542 R1 F3: allow the Passdown button on a completed answer both
 * before and after saved-turn hydration, while blocking running, error,
 * stopped, and safety-stop turns consistently in BOTH representations.
 */
export function canRecordFixForTurn(
  turnId: string,
  turns: readonly Pick<InteractionTurn, "id" | "lifecycle">[],
  retainedExchanges: readonly RetainedPassdownCandidate[] | undefined,
): boolean {
  const projected = turns.find((turn) => turn.id === turnId);
  if (!projected || projected.lifecycle !== "completed") return false;
  if (serverTurnIdFor(turnId) !== null) return true;
  const match = retainedExchanges?.find((exchange) => `${exchange.id}-a` === turnId);
  return Boolean(match && isRetainedTurnEligibleForPassdown(match));
}

export type PassdownOpenResolution = {
  readonly eligible: boolean;
  readonly sourceTurnId: string | null;
  readonly originatingRequestId: string | null;
};

/**
 * #6508 & #6542 R1 F1/F3/F4: resolve Passdown eligibility, server turn UUID (if
 * already hydrated), and the stable originating chat `clientRequestId` across
 * retained and persisted representations.
 */
export function resolvePassdownSourceTurnId(
  turnId: string,
  turns: readonly Pick<InteractionTurn, "id" | "lifecycle">[],
  retainedExchanges: readonly RetainedPassdownCandidate[] | undefined,
  persistedByRequest: ReadonlyMap<string, { readonly id: string; readonly clientRequestId?: string | null }>,
  persistedTurns?: readonly { readonly id: string; readonly clientRequestId?: string | null }[],
): PassdownOpenResolution {
  const projected = turns.find((turn) => turn.id === turnId);
  if (!projected || projected.lifecycle !== "completed") {
    return { eligible: false, sourceTurnId: null, originatingRequestId: null };
  }
  const direct = serverTurnIdFor(turnId);
  if (direct) {
    const persisted = persistedTurns?.find((row) => row.id.toLowerCase() === direct);
    return {
      eligible: true,
      sourceTurnId: direct,
      originatingRequestId: persisted?.clientRequestId ?? null,
    };
  }
  const match = retainedExchanges?.find((exchange) => `${exchange.id}-a` === turnId);
  if (!match || !isRetainedTurnEligibleForPassdown(match)) {
    return { eligible: false, sourceTurnId: null, originatingRequestId: null };
  }
  return {
    eligible: true,
    sourceTurnId: persistedByRequest.get(match.clientRequestId)?.id ?? null,
    originatingRequestId: match.clientRequestId,
  };
}

/**
 * #6542 R1 F4: stable idempotency key for Passdown retries across hydration.
 * Keyed on the originating chat request ID whenever known so a retry after
 * hydration reuses the exact same `clientRequestId` instead of duplicating.
 */
export function passdownTurnKey(
  turnId: string | null,
  originatingRequestId: string | null,
  notebookId: string,
): string {
  if (originatingRequestId) return `req:${originatingRequestId}`;
  return turnId ?? `direct:${notebookId}`;
}

export type PassdownApprovalResolution =
  | { readonly ok: true; readonly sourceTurnId: string | null; readonly recordMode: "from_turn" | "direct_passdown" }
  | { readonly ok: false; readonly message: string };

/**
 * #6542 R3 F8: structured form key covering EVERY editable Passdown field,
 * including `faultCode`, so changing only the fault code never replays an old
 * cached submission.
 */
export function passdownFormKey(fields: {
  readonly symptom: string;
  readonly faultCode?: string | null;
  readonly fix: string;
  readonly verificationStatus: string;
  readonly verificationNote?: string | null;
}): string {
  return JSON.stringify([
    fields.symptom,
    fields.faultCode ?? "",
    fields.fix,
    fields.verificationStatus,
    fields.verificationNote ?? "",
  ]);
}

/**
 * #6542 R2/R3 F4: retain each unresolved `(turnKey, formKey)` wire payload
 * paired with its exact `clientRequestId` until its outcome is known.
 * Keyed per `(turnKey, formKey)` (matching `createFixRequestIds`), so even an
 * intervening edit + revert still retrieves the exact original `(id, body)`
 * pair across reopening and hydration — avoiding 409 conflicts and duplicates.
 */
export type PendingPassdownSubmission<P extends Record<string, unknown> = Record<string, unknown>> = {
  readonly formKey: string;
  readonly clientRequestId: string;
  readonly body: P;
};

export interface PassdownSubmissionStore {
  prepare<P extends Record<string, unknown>>(
    turnKey: string,
    formKey: string,
    buildBody: (clientRequestId: string) => P,
    nextId: () => string,
  ): PendingPassdownSubmission<P>;
  settle(turnKey: string, formKey: string): void;
}

export function createPassdownSubmissionStore(): PassdownSubmissionStore {
  const pending = new Map<string, PendingPassdownSubmission>();
  const key = (turnKey: string, formKey: string) => `${turnKey}\u0000${formKey}`;
  return {
    prepare(turnKey, formKey, buildBody, nextId) {
      const k = key(turnKey, formKey);
      const existing = pending.get(k);
      if (existing) {
        return existing as PendingPassdownSubmission<ReturnType<typeof buildBody>>;
      }
      const clientRequestId = nextId();
      const entry = { formKey, clientRequestId, body: buildBody(clientRequestId) };
      pending.set(k, entry);
      return entry;
    },
    settle(turnKey, formKey) {
      pending.delete(key(turnKey, formKey));
    },
  };
}

/** #6542 R2 F6: maximum wait for on-demand turn lookup before releasing Saving state. */
export const PASSDOWN_LOOKUP_TIMEOUT_MS = 8_000;

/**
 * #6542 R1 F1 & R2 F6: turn-linked Passdown approvals MUST resolve a persisted
 * `sourceTurnId` before posting so the server always enforces machine-binding
 * verification (`answer_machine_mismatch`) and preserves answer provenance.
 * Bounded by `timeoutMs` so a stalled lookup never traps the sheet in Saving.
 * Explicit notebook-level Passdown (`isTurnLinked: false`) keeps `direct_passdown`.
 */
export async function resolvePassdownApprovalTarget(args: {
  readonly isTurnLinked: boolean;
  readonly sourceTurnId: string | null;
  readonly originatingRequestId: string | null;
  readonly persistedTurnId: string | null;
  readonly fetchOriginatingTurnId: (signal: AbortSignal) => Promise<string | null>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<PassdownApprovalResolution> {
  if (!args.isTurnLinked) {
    return { ok: true, sourceTurnId: null, recordMode: "direct_passdown" };
  }
  const immediate = args.sourceTurnId ?? args.persistedTurnId;
  if (immediate) {
    return { ok: true, sourceTurnId: immediate, recordMode: "from_turn" };
  }
  let resolved: string | null = null;
  if (args.originatingRequestId) {
    const ctrl = new AbortController();
    const timeoutMs = args.timeoutMs ?? PASSDOWN_LOOKUP_TIMEOUT_MS;
    const onParentAbort = () => ctrl.abort();
    if (args.signal?.aborted) ctrl.abort();
    else args.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      resolved = await args.fetchOriginatingTurnId(ctrl.signal);
    } catch {
      resolved = null;
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onParentAbort);
    }
  }
  if (!resolved) {
    return {
      ok: false,
      message: "This answer is still syncing with the server. Wait a moment and tap Save again so it stays linked to the right machine.",
    };
  }
  return { ok: true, sourceTurnId: resolved, recordMode: "from_turn" };
}

/** #6508: quiet retry delays (ms) when waiting for a newly answered turn row to hydrate. */
export const SAVED_TURN_REFRESH_RETRY_DELAYS_MS: readonly number[] = [500, 1500];

/**
 * #6474 & #6542 R1 F5: on phone/narrow viewports, wrap long project names to
 * two lines in the header so the date and machine name remain readable, expose
 * a keyboard-operable disclosure toggle (`.hub-header-title-toggle`), and let a
 * tap on the header title toggle full expansion. Design tokens only (no hex).
 */
export const HUB_HEADER_POLISH_CSS = `
.hub-shell-host .hub-header-title-toggle {
  display: none;
}
@media (max-width: 56rem) {
  .hub-shell-host .fl-shell__header {
    align-items: flex-start;
    gap: var(--fl-workspace-space-2);
  }
  .hub-shell-host .fl-shell__header h1 {
    white-space: normal;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-height: 1.25;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .hub-shell-host[data-header-expanded="true"] .fl-shell__header h1 {
    display: block;
    -webkit-line-clamp: unset;
    overflow: visible;
  }
  .hub-shell-host .hub-header-title-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-block-size: max(2.75rem, 44px);
    min-inline-size: max(2.75rem, 44px);
    padding-inline: var(--fl-workspace-space-2);
    border: 1px solid var(--fl-workspace-header-muted);
    border-radius: var(--fl-workspace-radius-pill);
    background: transparent;
    color: var(--fl-workspace-header-ink);
    font-size: var(--fl-workspace-fs-xs);
    font-weight: 600;
    white-space: nowrap;
  }
  .hub-shell-host .hub-header-title-toggle:focus-visible {
    outline: 2px solid var(--fl-workspace-accent);
    outline-offset: 2px;
  }
}
`.trim();
