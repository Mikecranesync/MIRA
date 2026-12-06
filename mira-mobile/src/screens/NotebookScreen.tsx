// One machine's workspace — the mobile collapse of the three-panel core
// (build spec §4.1): a Sources · Chat · Studio tab switcher, Chat default.
// Sources = per-source include checkboxes that scope retrieval (sourceDocIds);
// "+ Add sources" opens the source-type sheet (PDF upload + workspace picker
// now; the rest labeled honestly as not-yet). Chat = persisted server turns +
// live grounded turns with numbered citation chips and a "{N} sources"
// composer counter. Studio = locked tile grid (generators land server-side
// first — tiles never fake a generation).
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { driveRampParameter } from "@factorylm/interaction";
import { canPickNatively, captureNameplatePhoto, capturePhoto, pickNameplatePhoto, pickPdf, pickPhoto } from "../lib/native-pick";
import {
  getNotebookDetail,
  askNotebook,
  buildChatHistory,
  isStoppedTurn,
  attachFileToTargets,
  setSourceEnabled,
  detachSource,
  uploadSourceToNotebook,
  getSourcePassage,
  getFile,
  lookAtPhoto,
  enabledDocIds,
  canBeChatSource,
  type NotebookDetail,
  type NotebookPhoto,
  type NotebookSource,
  type SourcePassage,
  type WorkspaceFile,
  deleteNotebook,
} from "../api/resources";
import {
  fileCapabilityLabel,
  notebookDisplayName,
  uploadSourceWarningCopy,
} from "../lib/resource-copy";
import { preferencesStore, withSessionLocalProducer } from "../lib/offline-queue";
import { apiErrorCopy } from "../lib/api-error-copy";
import { answerBody } from "../lib/chat-copy";
import { autoGrow, composerKeyAction, type PendingSend } from "../lib/composer";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { createSubmitGuard, deleteFailureMessage } from "../lib/notebook-delete";
import { isTruncatedTurn, normalizeCitations, type ChatCitation, type ChatTurn } from "../lib/sse";
import {
  photoTimingLabel,
  visualCardTitle,
  visualObservationEntries,
  type VisualObservationEntry,
} from "../lib/sensor";
import {
  basisCaption,
  machineEvidenceEntries,
  replayCardTitle,
  type MachineEvidenceEntry,
} from "../lib/replay";
import { AttachFileSheet } from "./AttachFileSheet";
import { ComponentNameplateFlow } from "./ComponentNameplateFlow";
import { FilePreview, SourceThumb } from "./FilePreview";
import { BackDismiss, Sheet } from "./Sheet";
import { PickWorkspaceFileSheet } from "./FilesScreen";
import { SensorSheet, type RememberedLook, type SensorAskEvidence } from "./SensorSheet";
import { ChatV2 } from "./ChatV2";
import { SafetyNotice } from "./SafetyNotice";
import { IdentityDisputeNotice } from "./IdentityDisputeNotice";
// The persisted-marker reader is the adapter's, not a second copy: one
// definition of "is this turn a safety stop" serves both surfaces (FLEET-003).
import { directiveSafetyNotice, hasIdentityDispute, interruptedTurn, terminalSafetyNotice } from "../chat-adapter/turns-to-parts";
import { useChatUiChoice } from "../lib/chat-ui-pref";
import { UnifiedChat, type UnifiedShellHost } from "./UnifiedChat";
import { canCancelChatTransport } from "../lib/chat-transport-presentation";
import { Loading, Empty, ErrorState, load, type Loadable } from "./common";
import { dropPersistedLiveTurns } from "../unified/live-turn-reconcile";
import { useThreadSync } from "../unified/use-thread-sync";
import { useShiftPassdown, type FixCitedPage } from "../factorylm-ui/passdown/ShiftPassdown";

type Panel = "sources" | "chat" | "studio";

const EMPTY_TURN: ChatTurn = { answer: "", citations: [], status: "" };

const QUICK_STARTS = [
  "Diagnose a fault",
  "Look up a spec or part",
  "Show the safety steps",
];

/** Persisted-evidence rows are the live citation shape stored as JSON — so
 *  they go through the SAME normalizer as a live `sources` frame. One mapping
 *  means a saved citation can never carry less than a live one (notably
 *  `fileId`, which powers "Open original at cited page"). */
export function citationsFromEvidence(evidence: unknown[] | undefined): ChatCitation[] {
  return normalizeCitations(evidence);
}

/** How a source row presents itself. Three kinds, never blurred:
 *  - `searchable`  — materialized + confirmed: chat can cite it (checkbox).
 *  - `viewable`    — a real attachment you can open, but not chat evidence.
 *  - `stored`      — kept, but the pipeline can't read it.
 *  A `candidate` or `rejected` match is NEVER searchable, however good the
 *  file is: an unconfirmed proposal is not grounded evidence. */
export type SourceKind = "searchable" | "viewable" | "stored";

export function sourceKind(s: Pick<NotebookSource, "docId" | "matchState" | "status">): SourceKind {
  if (canBeChatSource(s)) return "searchable";
  return s.docId ? "viewable" : "stored";
}

export function sourceKindLabel(s: Pick<NotebookSource, "docId" | "matchState" | "status">): string {
  const kind = sourceKind(s);
  const base =
    kind === "searchable"
      ? fileCapabilityLabel("indexable")
      : kind === "viewable"
        ? fileCapabilityLabel("viewable")
        : fileCapabilityLabel("stored");
  if (s.matchState === "candidate") return `${base} · proposed match — confirm before using`;
  if (s.matchState === "rejected") return `${base} · you rejected this match`;
  return base;
}

// Studio generators (STU-03): each runs a GROUNDED generation through the
// same chat endpoint — same retrieval scope, same citation rules. Results are
// cached device-local (purged on sign-out) until server-side storage exists.
const STUDIO_KEY = (notebookId: string) => `flm.studio.v1.${notebookId}`;
interface StudioOutput {
  tile: string;
  generatedAt: string;
  answer: string;
  citations: ChatCitation[];
}
const STUDIO_TILES: { t: string; d: string; prompt?: string }[] = [
  {
    t: "Spec & parts table",
    d: "Torque specs, part numbers, fault codes",
    prompt:
      "Create a reference table (markdown) of every concrete specification in the sources: torque specs, voltages, part/catalog numbers, fault codes with meanings, dimensions, ratings. One row per item with its value and units, citing each row. If a category has no data, omit it.",
  },
  {
    t: "Maintenance report",
    d: "How this machine works + key procedures",
    prompt:
      "Write a concise maintenance briefing for this machine from the sources: what it is, the key procedures covered by the documentation, the faults it can report and their first checks, and any safety-critical steps. Use short sections with headings, cite every claim.",
  },
  { t: "Shift briefing", d: "Hands-free audio walkthrough" },
  { t: "Training pack", d: "Flashcards + quiz for sign-off" },
];

export function NotebookScreen({
  id,
  threadId = "legacy",
  chatV2Available = false,
  openAddSources,
  backRef,
  onExit,
  onOpenNotebook,
  chromeless = false,
  unifiedShell,
  initialQuestion,
  onInitialQuestionSent,
  initialSensorStart,
  onInitialSensorStartConsumed,
  onInitialAddSourcesConsumed,
  onNewThread,
  onCreateProject,
}: {
  id: string;
  /** 087 / THRD-0: selected conversation inside this notebook-as-Project. */
  threadId?: string | null;
  chatV2Available?: boolean;
  openAddSources?: boolean;
  /** Unified root (FLM-UI-4000): the shared shell owns the app bar and
   *  navigation, so this screen renders no chrome of its own. */
  chromeless?: boolean;
  /** Host tree/footer for the unified shell when it owns the whole app. */
  unifiedShell?: UnifiedShellHost;
  /** A composer-home send queued by UnifiedRoot before this notebook mounted. */
  initialQuestion?: string | null;
  onInitialQuestionSent?: () => void;
  /** Root-owned Add Photo/File entry consumed by this mount's initial sheet state. */
  onInitialAddSourcesConsumed?: () => void;
  /** Root-owned THRD-0 creation, used by the shared shell's New chat control. */
  onNewThread?: (notebookId?: string | null) => void;
  /** Root-owned project creation, used by the shared shell's New project
   *  control (#3896). Without it the drawer honestly disables the control —
   *  which is what technicians saw inside every conversation. */
  onCreateProject?: () => void;
  /** Direct Sensor entry queued by the unified home/shell Scan action. */
  initialSensorStart?: "read-scan" | null;
  onInitialSensorStartConsumed?: () => void;
  backRef: MutableRefObject<(() => boolean) | null>;
  onExit: () => void;
  /** Sensor READ resolved a DIFFERENT machine: open its notebook (the same
   *  scan → notebook transition the Assets tab uses). Optional so existing
   *  mounts are unchanged; without it the technician stays here. */
  onOpenNotebook?: (notebookId: string) => void;
}) {
  const [detail, setDetail] = useState<Loadable<NotebookDetail>>({ state: "loading" });
  const [panel, setPanel] = useState<Panel>(openAddSources ? "sources" : "chat");
  const [sheetOpen, setSheetOpen] = useState(Boolean(openAddSources));
  // Sensor (LOOK / READ / REPLAY) — a transient instrument in the same Sheet
  // chrome, never a panel. Opens from the header or the Add-sources sheet.
  const [sensorOpen, setSensorOpen] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [passdownSource, setPassdownSource] = useState<{
    notebookId: string;
    binding: string | null;
    page: FixCitedPage;
  } | null>(null);
  const [sensorStart, setSensorStart] = useState<"menu" | "read-scan">("menu");
  // This session's last LOOK. Held HERE, not in the sheet, so closing Sensor
  // (to read the manual, to check a source) doesn't discard the observation
  // the technician just took. Deliberately NOT persisted: the observation text
  // is conversation context, and a Sensor store is out of scope in v0 (§2.4).
  // The photograph itself IS persisted — it is parked and linked server-side,
  // and shows in Photos below whatever happens to this state.
  const [lastLook, setLastLook] = useState<RememberedLook | null>(null);
  // A linked photo opened for viewing (same FilePreview door as a source).
  const [openPhoto, setOpenPhoto] = useState<NotebookPhoto | null>(null);
  // `requestId` is the clientRequestId of the answer shown, so a reload can
  // tell this phone's saved turn from a same-question one asked on web (#4639).
  const [liveTurns, setLiveTurns] = useState<{ q: string; a: ChatTurn; requestId?: string }[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  // In-flight turn (STRM-1); mirrored in a ref so the abort path can read the
  // last painted partial without a stale closure.
  const [pending, setPendingState] = useState<{ q: string; a: ChatTurn } | null>(null);
  const pendingRef = useRef<{ q: string; a: ChatTurn } | null>(null);
  const setPending = (p: { q: string; a: ChatTurn } | null) => {
    pendingRef.current = p;
    setPendingState(p);
  };
  const abortRef = useRef<AbortController | null>(null);
  const [failedSend, setFailedSend] = useState<PendingSend | null>(null);
  const [viewCitation, setViewCitation] = useState<ChatCitation | null>(null);
  const [passages, setPassages] = useState<Loadable<SourcePassage[]> | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  // Citation sheet for a photo-derived source: the photograph is primary and
  // the derived text/provenance collapses behind this toggle (084).
  const [showDetails, setShowDetails] = useState(false);
  const [openSource, setOpenSource] = useState<NotebookSource | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Ref, not state: a double-tap must be rejected synchronously, before
  // React commits `deleting` and disables the button.
  const deleteGuard = useRef(createSubmitGuard());
  const [attachSource, setAttachSource] = useState<NotebookSource | null>(null);
  // Overflow sheet: everything the one-row app bar no longer shows inline.
  const [overflowOpen, setOverflowOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Which conversation surface (PRD §12.4). `null` = still loading.
  const preferredChatSurface = useChatUiChoice(chatV2Available);
  const chatSurface = chromeless && unifiedShell ? "unified" : preferredChatSurface;
  const chatV2 = chatSurface === null ? null : chatSurface === "v2";
  const readyNotebook = detail.state === "ready" ? detail.data.notebook : null;
  const boundAsset = readyNotebook?.asset;
  const passdownBinding = boundAsset ? JSON.stringify([boundAsset.entityId, boundAsset.confirmedAt]) : null;
  const passdownPage = passdownSource?.notebookId === readyNotebook?.id && passdownSource?.binding === passdownBinding
    ? passdownSource?.page
    : null;
  const shiftPassdown = useShiftPassdown(
    chatSurface === "unified" ? readyNotebook?.id : null,
    readyNotebook?.displayName,
    (page) => {
      if (readyNotebook) setPassdownSource({ notebookId: readyNotebook.id, binding: passdownBinding, page });
    },
    passdownBinding,
  );

  const openSensor = (start: "menu" | "read-scan" = "menu") => {
    setSensorStart(start);
    setSensorOpen(true);
  };

  // Sheets/dialogs no longer appear here: every open transient surface
  // registers in lib/transient-layer.ts, and the app-level backButton listener
  // drains that stack BEFORE this handler runs (PRD §11 — one BACK model
  // instead of per-screen enumeration, which had already missed two surfaces).
  backRef.current = () => {
    if (chromeless) {
      onExit();
      return true;
    }
    return false; // let the tab pop back to home
  };

  const initialSensorConsumed = useRef(false);
  const initialAddSourcesConsumed = useRef(false);
  useEffect(() => {
    if (!openAddSources) {
      initialAddSourcesConsumed.current = false;
      return;
    }
    if (initialAddSourcesConsumed.current) return;
    initialAddSourcesConsumed.current = true;
    setPanel("sources");
    setSheetOpen(true);
    onInitialAddSourcesConsumed?.();
  }, [openAddSources, onInitialAddSourcesConsumed]);

  useEffect(() => {
    if (initialSensorStart !== "read-scan" || initialSensorConsumed.current) return;
    initialSensorConsumed.current = true;
    openSensor("read-scan");
    onInitialSensorStartConsumed?.();
  }, [initialSensorStart, onInitialSensorStartConsumed]);

  // #3990: a thread continued on web while the app was backgrounded is current
  // on return. Silent (no loading state), never over an in-flight answer (owed
  // and replayed once it settles, #4637), and only the newest load for this
  // view commits (#4638) — see unified/use-thread-sync.
  const resumeReload = () => {
    if (detail.state !== "ready") return;
    guardedLoad(fetchDetail, (next) => {
      if (next.state === "ready") commitDetail(next);
    }, { yieldToAnswer: true });
  };
  const guardedLoad = useThreadSync(`${id}|${threadId ?? ""}`, busy || pending !== null, resumeReload);
  // One fetch for the open view, shared by refresh and the resume reload so
  // their request options cannot drift apart.
  const fetchDetail = () => load(() => getNotebookDetail(id, { threadId }));
  // Every committed load reconciles the live turns it now persists: a newer
  // refresh can supersede a resume reload, so reconciling only on resume let a
  // phone turn render (and ride the next send's history) twice (#4638 F1).
  const commitDetail = (next: Loadable<NotebookDetail>) => {
    const previousRowIds = new Set(detail.state === "ready" ? detail.data.turns.map((t) => t.id) : []);
    setDetail(next);
    if (next.state === "ready") {
      setLiveTurns((live) => dropPersistedLiveTurns(previousRowIds, next.data.turns, live));
    }
  };
  const refresh = () => guardedLoad(fetchDetail, commitDetail);
  useEffect(() => {
    setDetail({ state: "loading" });
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, threadId]);

  // `detail` belongs in these deps. Without it, opening a machine that already
  // has history landed on the OLDEST turn: on mount the component is still in
  // its `loading` branch so `scrollRef.current` is null and this is a no-op,
  // and on the render where the thread finally appears none of the other deps
  // changed, so it never ran again. Measured at 412x915: scrollTop 0 of 4635.
  // ChatV2 sticks to the bottom, so this was also a surface-parity gap — and a
  // safety hard-stop is normally the LAST turn, i.e. exactly the thing that was
  // being hidden below the fold.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [detail, liveTurns, busy, panel, pending]);

  if (detail.state === "loading") return <Loading what="notebook" />;
  if (detail.state === "error")
    return (
      <div className="content">
        <button className="btn-link" onClick={onExit}>
          {/* The unified shell has no "Notebooks" tab to return to — onExit
              lands on the composer home. Only the classic host says "Notebooks". */}
          {chromeless ? "← Back" : "← Notebooks"}
        </button>
        <ErrorState error={detail.error} onRetry={refresh} />
      </div>
    );
  const { notebook, sources, turns } = detail.data;
  // Absent on a server that predates the `photos[]` array — no group renders.
  const photos = detail.data.photos ?? [];
  // One send path for the composer AND follow-up chips (CONV-4). With no
  // source attached the only honest answer is a general one, and the server
  // labels it as such; with sources present this stays the strict grounded
  // path — the mode is never sent as a fallback when retrieval comes back
  // empty. CONV-3: the recent thread rides along so a follow-up has memory.
  //
  // STRM-1: the answer paints as frames arrive (`pending` is the in-flight
  // turn; `onUpdate` replaces it per content frame). STRM-2: Stop aborts the
  // request; the partial text is kept with status "stopped" — no citations, no
  // follow-ups, because a stopped answer is not an answer. CMPS-2: a failed
  // send puts the question back in the composer and keeps the exact body for
  // Retry, so the retry is byte-identical rather than recomputed.
  const sendQuestion = async (
    raw: string,
    replay?: PendingSend,
    sensor?: SensorAskEvidence,
    scopeOverride?: readonly string[],
  ) => {
    const question = replay?.question ?? raw.trim();
    if (!question || busy || abortRef.current) return;
    // Confirmed sources ALWAYS ride the turn, bound machine or not (#3862): the
    // manual a project uploaded is the reason it exists, and the server grounds
    // on the scope, not on an asset binding. #3745 had gated this on
    // `notebook.asset` to spare a GENERAL question ("What is a VFD?") the
    // sources-miss abstention — that case is handled below instead: a grounded
    // turn that comes back `insufficient_evidence` is re-asked ONCE in general
    // mode, so the technician gets an answer either way and the abstention
    // stays on the record as the honest trail.
    // A manual attached in the unified composer uploads just before this send;
    // `scope` was computed before it existed. Its re-read scope wins.
    const effectiveScope = scopeOverride ? [...scopeOverride] : scope;
    const effectiveMode = effectiveScope.length === 0 ? "general" : undefined;
    const body: PendingSend = replay ?? {
      question,
      scope: effectiveScope,
      mode: effectiveMode,
      // A stopped turn is not an answer: it never enters the thread memory.
      history: buildChatHistory(
        turns,
        liveTurns.filter((t) => t.a.status !== "stopped"),
      ),
      clientRequestId: crypto.randomUUID(),
      // Sensor REPLAY (§4.4) / LOOK (S5 D3): the selected window and the
      // parked photo ride on the body so a Retry re-sends them byte-identically.
      ...(sensor?.machineEvidence ? { machineEvidence: sensor.machineEvidence } : {}),
      ...(sensor?.visualEvidence ? { visualEvidence: sensor.visualEvidence } : {}),
    };
    // A clean transport truncation stays visible until Retry. Replace that
    // local partial when replay begins; the server owns the same request id,
    // so the UI must not show two exchanges for one logical send.
    if (replay) {
      setLiveTurns((current) => {
        const last = current.at(-1);
        return last?.requestId === replay.clientRequestId && isTruncatedTurn(last.a) && last.a.safetyTrigger === undefined
          ? current.slice(0, -1)
          : current;
      });
    }
    const ctl = new AbortController();
    abortRef.current = ctl;
    // The request whose answer the live turn will show (#4639). #6169 R3 F6: its FULL
    // payload, because the general fallback below replaces the grounded request, and a
    // Retry of an interrupted turn must resend the request that was interrupted.
    let active: PendingSend = body;
    let requestId = active.clientRequestId;
    setQ("");
    setFailedSend(null);
    setBusy(true);
    setChatError(null);
    setPending({ q: question, a: EMPTY_TURN });
    try {
      const ask = (send: PendingSend) =>
        askNotebook(id, send.question, send.scope, {
          threadId,
          mode: send.mode,
          history: send.history,
          clientRequestId: send.clientRequestId,
          machineEvidence: send.machineEvidence,
          visualEvidence: send.visualEvidence,
          signal: ctl.signal,
          onUpdate: (partial) => setPending({ q: question, a: partial }),
        });
      let a = await ask(body);
      // A grounded turn the selected sources could not answer, on an UNBOUND
      // notebook only (the #3862/#3742 case: a general question with a manual
      // attached): re-ask once in general mode under its OWN request id (the
      // server fences idempotency on the exact payload, so a re-send with a
      // different mode must not collide with the abstained turn). A machine-
      // BOUND notebook keeps its abstention — an answer about that machine is
      // grounded or it is not. Never for a replay (Retry re-sends the identical
      // body) and never when the turn was already general.
      if (
        !replay &&
        !notebook.asset &&
        // A named drive setting is an OEM lookup even on an unbound notebook.
        // A second, ungrounded POST would persist another turn for this send.
        !driveRampParameter(question) &&
        body.mode === undefined &&
        !isTruncatedTurn(a) &&
        a.status === "insufficient_evidence" &&
        !ctl.signal.aborted
      ) {
        const general: PendingSend = { ...body, scope: [], mode: "general", clientRequestId: crypto.randomUUID() };
        active = general;
        requestId = general.clientRequestId;
        a = await ask(general);
      }
      if (isTruncatedTurn(a)) {
        const interrupted: ChatTurn = interruptedTurn(a);
        setLiveTurns((t) => [...t, { q: question, a: interrupted, requestId }]);
        if (a.safetyTrigger === undefined) {
          setFailedSend(active);
          setChatError("The answer was interrupted — retry the same request.");
        }
      } else {
        setLiveTurns((t) => [...t, { q: question, a, requestId }]);
      }
    } catch (e) {
      const partial = pendingRef.current?.a ?? EMPTY_TURN;
      if (ctl.signal.aborted) {
        setLiveTurns((t) => [
          ...t,
          { q: question, a: { ...partial, status: "stopped", citations: [], followups: undefined }, requestId },
        ]);
      } else if (partial.safetyTrigger !== undefined) {
        // A validated Safety STOP is terminal and may already be durable on the
        // server. Preserve only its warning + partial text; never restore the
        // composer or offer Retry, which could duplicate the persisted turn.
        setLiveTurns((t) => [
          ...t,
          {
            q: question,
            a: {
              answer: partial.answer,
              citations: [],
              status: "error",
              sawStatus: false,
              safetyTrigger: partial.safetyTrigger,
              ...(partial.identityDisputed ? { identityDisputed: true as const } : {}),
            },
            requestId,
          },
        ]);
      } else if (partial.safetyDirective !== undefined) {
        // #6169 R2 F4: the stream threw after the energized warning arrived, so the request was
        // sent. Keep the warning on an interrupted turn and offer the same-request retry, exactly
        // as a stream that ended without its status does.
        setLiveTurns((t) => [...t, { q: question, a: interruptedTurn(partial), requestId }]);
        setFailedSend(active);
        setChatError("The answer was interrupted — retry the same request.");
      } else {
        setQ(question);
        setFailedSend(active);
        setChatError(apiErrorCopy(e, "Your question wasn't sent — try again."));
      }
    } finally {
      abortRef.current = null;
      setPending(null);
      setBusy(false);
    }
  };
  const stopGeneration = () => abortRef.current?.abort();
  const canStopGeneration =
    busy && abortRef.current !== null && canCancelChatTransport();

  /**
   * ChatV2 attachment: photograph → the EXISTING LOOK path (parked + linked
   * server-side before vision, SHA-256 deduped by `clientKey`), then the same
   * `visualEvidence` rider Sensor uses. No second attachment system: the
   * bytes travel the one upload door, and the server re-derives the evidence
   * entry it echoes back — the client never asserts an observation.
   */
  const attachPhotoAndAsk = async () => {
    if (busy) return;
    const file = await pickPhoto("photo.jpg");
    if (!file) return; // backed out — draft untouched
    const question = q.trim() || "What am I looking at, and what should I check?";
    setChatError(null);
    setBusy(true);
    setPending({ q: question, a: { ...EMPTY_TURN, answer: "" } });
    try {
      const look = await lookAtPhoto(notebook.id, file, crypto.randomUUID(), question, threadId);
      refresh(); // the photo is now a linked file — refresh Photos
      setBusy(false);
      setPending(null);
      if (!look.fileId) {
        setChatError("The photo didn't upload — try again.");
        return;
      }
      await sendQuestion(question, undefined, {
        visualEvidence: {
          fileId: look.fileId,
          capturedAt: look.observation?.capturedAt ?? new Date().toISOString(),
        },
      });
    } catch (e) {
      setBusy(false);
      setPending(null);
      setQ(question); // the draft survives a failed attachment
      setChatError(apiErrorCopy(e, "The photo didn't upload — try again."));
    }
  };

  /**
   * ChatV2 camera capture (#3353): capture photo from native camera → the SAME
   * LOOK path as attachPhotoAndAsk. The only difference is capturePhoto (opens
   * viewfinder) vs pickPhoto (opens gallery).
   */
  const attachCameraAndAsk = async () => {
    if (busy) return;
    const file = await capturePhoto("photo.jpg");
    if (!file) return; // backed out — draft untouched
    const question = q.trim() || "What am I looking at, and what should I check?";
    setChatError(null);
    setBusy(true);
    setPending({ q: question, a: { ...EMPTY_TURN, answer: "" } });
    try {
      const look = await lookAtPhoto(notebook.id, file, crypto.randomUUID(), question, threadId);
      refresh(); // the photo is now a linked file — refresh Photos
      setBusy(false);
      setPending(null);
      if (!look.fileId) {
        setChatError("The photo didn't upload — try again.");
        return;
      }
      await sendQuestion(question, undefined, {
        visualEvidence: {
          fileId: look.fileId,
          capturedAt: look.observation?.capturedAt ?? new Date().toISOString(),
        },
      });
    } catch (e) {
      setBusy(false);
      setPending(null);
      setQ(question); // the draft survives a failed attachment
      setChatError(apiErrorCopy(e, "The photo didn't upload — try again."));
    }
  };

  /**
   * ChatV2 attachment: PDF → the EXISTING two-step source upload
   * (`uploadSourceToNotebook`), so the document becomes a CITABLE source in
   * this notebook's scope. Honest about the not-indexed case rather than
   * pretending the manual is searchable.
   */
  const attachPdfSource = async () => {
    if (busy) return;
    const file = await pickPdf();
    if (!file) return;
    setChatError(null);
    setBusy(true);
    setPending({ q: `Adding ${file.name}…`, a: EMPTY_TURN });
    try {
      const r = await uploadSourceToNotebook(notebook, file, { sourceRole: "manual" });
      refresh();
      if (!r.attached) setChatError(uploadSourceWarningCopy(r.warning));
    } catch (e) {
      setChatError(apiErrorCopy(e, "Upload failed — try again."));
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  // Chat scope is fail-closed: only CONFIRMED, materialized sources can ever
  // enter it, whatever the checkbox says about a candidate row.
  const scope = enabledDocIds(sources.filter(canBeChatSource));
  // One object, two doors (084): when the cited doc DERIVES from a canonical
  // file (the nameplate photograph behind the materialized text), the viewer
  // leads with that file. The derived text demotes to "Source details".
  // Canonical origin, server-resolved on the citation itself (085). The old
  // sources-list join stays only as a fallback for turns cached before the
  // server carried originFileId — it breaks whenever the cited doc's row was
  // superseded or never listed, which is exactly the defect 085 closed.
  const citedOriginFileId = viewCitation
    ? (viewCitation.originFileId ??
      sources.find((s) => s.docId === viewCitation.docId)?.originFileId ??
      null)
    : null;

  const openShiftPassdown = () => {
    const saved = turns.filter((turn) => turn.answerStatus === "answered").at(-1);
    const live = liveTurns.filter((turn) => turn.a.status === "answered").at(-1);
    const pictured = new Set([
      ...(live?.a.visualEvidence ?? visualObservationEntries(saved?.evidence)).map((photo) => photo.fileId),
      lastLook?.result.fileId,
    ]);
    const attachedPhotoIds = photos.filter((photo) => pictured.has(photo.fileId)).map((photo) => photo.fileId);
    shiftPassdown.openDraft({ symptom: live?.q ?? saved?.question, attachedPhotoIds });
  };

  const studioPanel = (
    <StudioPanel
      notebookId={id}
      scope={scope}
      // Generation uses the selected sources without injecting chat history.
      ask={(prompt) => askNotebook(id, prompt, scope, { threadId })}
      onCitation={setViewCitation}
    />
  );

  return (
    <>
      {/* ONE-ROW HEADER (chrome pass). This used to be four stacked rows —
          back link, title + two text buttons, a metadata line, and a 3-tab
          segmented control — about 240 px of a 915 px screen before the first
          message. A quarter of the viewport spent saying "you are in an app"
          rather than showing the conversation.

          Now: back · title · Sensor · overflow. Everything that was a tab
          (Sources, Studio) or a rare action (Delete) moved into the overflow
          sheet; the machine metadata moved to where it is actually useful —
          the empty state, before any turns exist. Sensor keeps its place
          because LOOK/READ/REPLAY is a working instrument for a technician,
          not chrome, and it keeps its `aria-label` so the existing sensor
          suites still find it. */}
      {!chromeless && (
      <div className="nb-appbar">
        <button className="nb-appbar-icon" aria-label="Back to notebooks" onClick={onExit}>
          ‹
        </button>
        <h3 className="nb-appbar-title">{notebookDisplayName(notebook.displayName)}</h3>
        <button
          className="nb-appbar-icon"
          aria-label="Open Sensor"
          onClick={() => openSensor()}
        >
          ⌕
        </button>
        <button
          className="nb-appbar-icon"
          aria-label="More options"
          data-testid="nb-overflow"
          onClick={() => setOverflowOpen(true)}
        >
          ⋯
        </button>
      </div>
      )}

      {/* Leaving Chat is now a deliberate trip, so the way back is explicit.
          Chat is the default and the 95% case, and it stays at one row. */}
      {panel !== "chat" && (
        <button className="nb-panel-back" onClick={() => setPanel("chat")}>
          ‹ Back to chat
        </button>
      )}

      {overflowOpen && (
        <Sheet label="Notebook options" onClose={() => setOverflowOpen(false)}>
          <div className="v2-attach-menu" data-testid="nb-overflow-menu">
            <h3>{notebookDisplayName(notebook.displayName)}</h3>
            <div className="meta" style={{ marginBottom: 8 }}>
              {sources.length} source{sources.length === 1 ? "" : "s"}
              {notebook.manufacturer ? ` · ${notebook.manufacturer}` : ""}
              {notebook.model ? ` ${notebook.model}` : ""}
            </div>
            <button
              className="v2-attach-item"
              onClick={() => {
                setOverflowOpen(false);
                setPanel("sources");
              }}
            >
              📄 Sources ({sources.length})
            </button>
            <button
              className="v2-attach-item"
              onClick={() => {
                setOverflowOpen(false);
                setPanel("studio");
              }}
            >
              ✨ Studio
            </button>
            <button
              className="v2-attach-item"
              aria-label="Delete notebook"
              style={{ color: "var(--fl-danger, #dc2626)" }}
              onClick={() => {
                setOverflowOpen(false);
                setDeleteError(null);
                setConfirmDelete(true);
              }}
            >
              🗑 Delete notebook
            </button>
          </div>
        </Sheet>
      )}

      {confirmDelete && (
        <>
        <BackDismiss onDismiss={() => !deleting && setConfirmDelete(false)} />
        <div
          role="alertdialog"
          aria-modal="true"
          aria-label="Delete notebook"
          className="sheet-backdrop"
          onClick={() => !deleting && setConfirmDelete(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 60,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "var(--fl-bg, #fff)",
              border: "1px solid var(--fl-line, #ddd)",
              borderRadius: "var(--fl-radius, 12px)",
              padding: 16,
              maxWidth: 360,
              width: "100%",
            }}
          >
            <h3 style={{ margin: 0 }}>Delete this notebook?</h3>
            <p className="meta" style={{ marginTop: 8 }}>
              {/* Name it explicitly — the technician must see WHICH notebook
                  is being destroyed, not merely that one is. */}
              <strong>{notebookDisplayName(notebook.displayName)}</strong> and its chat history will be
              permanently deleted. This cannot be undone.
            </p>
            <p className="meta" style={{ marginTop: 6 }}>
              Uploaded documents are kept — they may be attached to other notebooks.
            </p>
            {deleteError && (
              <p role="alert" className="meta" style={{ color: "var(--fl-danger, #dc2626)" }}>
                {deleteError}
              </p>
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
              <button className="btn-link" disabled={deleting} onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
              <button
                className="btn-primary"
                disabled={deleting}
                aria-busy={deleting}
                onClick={async () => {
                  await deleteGuard.current.run(async () => {
                    setDeleting(true);
                    setDeleteError(null);
                    try {
                      await deleteNotebook(id);
                      setConfirmDelete(false);
                      // onExit re-lists notebooks, so the deleted row leaves the
                      // UI immediately rather than on some later refresh.
                      onExit();
                    } catch (e) {
                      const status = (e as { status?: number } | null)?.status ?? 0;
                      setDeleteError(deleteFailureMessage(status));
                      setDeleting(false);
                    }
                  });
                }}
                style={{ background: "var(--fl-danger, #dc2626)" }}
              >
                {deleting ? "Deleting…" : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
        </>
      )}

      {panel === "sources" && (
        <div className="content bottompad" style={{ paddingTop: 0 }}>
          <button className="btn-primary" onClick={() => setSheetOpen(true)}>
            + Add sources
          </button>
          {sources.length > 0 && (
            <div className="meta" style={{ margin: "10px 0 2px" }}>
              The checkbox means: include this source in notebook chat. Only
              searchable, confirmed sources can be included — you can still open
              everything else.
            </div>
          )}
          {sources.length === 0 && (
            <Empty text="Saved sources will appear here. Add the machine's manual to get cited, machine-specific answers — you can ask general questions right now." />
          )}
          {sources.map((s) => {
            const chattable = canBeChatSource(s);
            return (
              <div key={s.docId || s.fileId || s.filename} className="source-row">
                {chattable ? (
                  <input
                    type="checkbox"
                    title="Include this source in notebook chat"
                    checked={s.enabledByDefault}
                    onChange={async (e) => {
                      const enabled = e.target.checked;
                      // Optimistic: flip locally NOW; server truth wins on error.
                      setDetail((d) =>
                        d.state === "ready"
                          ? {
                              state: "ready",
                              data: {
                                ...d.data,
                                sources: d.data.sources.map((x) =>
                                  x.docId === s.docId ? { ...x, enabledByDefault: enabled } : x,
                                ),
                              },
                            }
                          : d,
                      );
                      try {
                        await setSourceEnabled(id, s.docId, enabled);
                      } catch {
                        refresh();
                      }
                    }}
                  />
                ) : (
                  // No checkbox at all — the box means "include in chat", and
                  // this row cannot be included, so offering one would lie.
                  <span
                    aria-hidden
                    style={{ width: 22, textAlign: "center", color: "var(--fl-ink-muted)" }}
                  >
                    —
                  </span>
                )}
                <div className="grow">
                  <div className="title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    {/* Attachment-card affordance: a photo-derived source
                        shows an actual thumbnail of the photograph;
                        everything else keeps its conventional glyph. */}
                    {s.originFileId ? (
                      <SourceThumb fileId={s.originFileId} />
                    ) : (
                      <span aria-hidden>{s.sourceRole === "photo" ? "🖼" : "📄"}</span>
                    )}
                    <span>{s.filename ?? s.docId}</span>
                  </div>
                  <div className="meta">
                    {s.pages ? `${s.pages} pages · ` : ""}
                    {sourceKindLabel(s)}
                    {s.sourceRole && s.sourceRole !== "manual" ? ` · ${s.sourceRole}` : ""}
                  </div>
                </div>
                {/* Open is independent of the checkbox AND of detach. */}
                <button
                  className="detach row-action"
                  title="Open the original"
                  disabled={!s.fileId}
                  onClick={() => s.fileId && setOpenSource(s)}
                >
                  Open
                </button>
                <button
                  className="detach row-action"
                  title="Attach this file somewhere else too"
                  disabled={!s.fileId}
                  onClick={() => s.fileId && setAttachSource(s)}
                >
                  Attach to another…
                </button>
                <button
                  className="detach"
                  title="Detach from this notebook"
                  onClick={async () => {
                    // Mis-tap protection (punch list SRC-11).
                    if (
                      !window.confirm(
                        `Detach "${s.filename ?? "this source"}" from this notebook? The file stays in your workspace.`,
                      )
                    )
                      return;
                    await detachSource(id, s.docId).catch(() => {});
                    refresh();
                  }}
                >
                  Detach
                </button>
              </div>
            );
          })}
          <NotebookPhotos photos={photos} onOpen={setOpenPhoto} />
        </div>
      )}

      {/* ChatV2 (PRD 2026-08-30): the assistant-grade surface. Same send path,
          same scope, same citation viewer, same evidence cards — only the
          conversation shell changes. `null` while the preference loads, so
          the technician never sees one surface flash into the other. */}
      {panel === "chat" && chatV2 === true && (
        <ChatV2
          turns={turns}
          liveTurns={liveTurns}
          pending={pending}
          busy={busy}
          canStop={canStopGeneration}
          draft={q}
          onDraftChange={setQ}
          scopeCount={scope.length}
          chatError={chatError}
          canRetry={Boolean(failedSend) && !busy}
          handlers={{
            onSend: (text) => void sendQuestion(text),
            onStop: stopGeneration,
            onCitation: setViewCitation,
            onAttachPhoto: () => void attachPhotoAndAsk(),
            onAttachCamera: () => void attachCameraAndAsk(),
            onAttachFile: () => void attachPdfSource(),
            onRetry: () => failedSend && void sendQuestion("", failedSend),
          }}
        />
      )}
      {/* Unified FactoryLM shell (FLM-UI-4000 Phase 2, mobile lane): the same
          send path, scope, riders, uploads and citation viewer as ChatV2 — only
          the shell changes. Device-local choice under the same capability. */}
      {panel === "chat" && chatSurface === "unified" && (
        <UnifiedChat
          attachmentThreadId={threadId}
          turns={turns}
          liveTurns={liveTurns}
          pending={pending}
          busy={busy}
          canStop={canStopGeneration}
          canRetry={Boolean(failedSend) && !busy}
          chatError={chatError}
          handlers={{
            // The unified shell composes attachment evidence and hands it back
            // as the SAME rider Sensor already uses, so it rides this one send
            // path instead of a second one. Attachment picking/holding/upload
            // lives in the canonical adapter tree (src/unified/attachments.ts).
            onSend: (text, evidence, uploadedScope) => {
              void sendQuestion(text, undefined, evidence, uploadedScope);
              if (uploadedScope) refresh(); // later turns keep the new source
            },
            onStop: stopGeneration,
            onCitation: setViewCitation,
            onAttachPhoto: () => void attachPhotoAndAsk(),
            onAttachCamera: () => void attachCameraAndAsk(),
            onAttachFile: () => void attachPdfSource(),
            onRetry: () => failedSend && void sendQuestion("", failedSend),
            onScanMachine: async () => {
              openSensor("read-scan");
              return null;
            },
            onNewChat: () => onNewThread?.(id),
            ...(onCreateProject ? { onCreateProject } : {}),
          }}
          initialQuestion={initialQuestion}
          onInitialQuestionSent={onInitialQuestionSent}
          failedQuestion={failedSend?.question ?? null}
          groundingLine={() =>
            scope.length === 0
              ? "Ask general questions now, or scan a machine to ground the notebook."
              : "Answers cite this notebook's selected manuals."
          }
          suggestChips={() => QUICK_STARTS.map((text, index) => ({ id: `quick-${index}`, text }))}
          host={unifiedShell}
          headerActions={
            <>
              <button type="button" className="unified-notebook-action" onClick={() => openSensor()}>
                Sensor
              </button>
              <button type="button" className="unified-notebook-action" onClick={() => setStudioOpen(true)}>
                Studio
              </button>
              <button type="button" className="unified-notebook-action" onClick={openShiftPassdown}>
                Shift Passdown
              </button>
            </>
          }
          meta={{
            notebookId: notebook.id,
            threadId: `notebook-${notebook.id}:thread-${threadId ?? "legacy"}`,
            projectId: `project-${notebook.id}`,
            title: notebookDisplayName(notebook.displayName),
            asset: notebook.asset
              ? {
                  id: notebook.asset.entityId,
                  name:
                    [notebook.manufacturer, notebook.model].filter(Boolean).join(" ") ||
                    notebookDisplayName(notebook.displayName),
                }
              : null,
            identityConfirmed: notebook.identityStatus === "user_confirmed",
            // Light-review fix (PR #4195): independent of the asset-binding-
            // gated `identityConfirmed` above — the #4120 identity_proposal
            // confirm route settles manufacturer/model/identityStatus
            // directly and never binds an asset, so a stale proposal card
            // needs this field even when `identityConfirmed` is false.
            confirmedIdentity:
              (notebook.identityStatus === "user_confirmed" || notebook.identityStatus === "verified") &&
              notebook.manufacturer &&
              notebook.model
                ? { manufacturer: notebook.manufacturer, model: notebook.model }
                : null,
          }}
        />
      )}
      {panel === "chat" && chatSurface === "legacy" && (
        <>
          <div className="content" style={{ paddingTop: 0 }} ref={scrollRef}>
            {turns.length === 0 && liveTurns.length === 0 && (
              <>
                <Empty
                  text={
                    scope.length === 0
                      ? "Ask anything now — answers are general until this notebook has documents; then they're grounded and cited."
                      : "Ask this machine anything. Answers cite the manual."
                  }
                />
                {scope.length > 0 && (
                  <div className="chip-row" style={{ justifyContent: "center" }}>
                    {QUICK_STARTS.map((s) => (
                      <button key={s} className="chip" onClick={() => setQ(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
            {turns.map((t) => {
              // FLEET-003: terminal safety is READ from the persisted row's
              // `safety_stop` discriminator (with a narrow legacy fallback),
              // exactly as `basis` is. Before this, the classic screen dropped
              // it on the floor and a LOTO refusal reloaded here wearing full
              // answer chrome — citations, basis, evidence cards.
              const safety = terminalSafetyNotice(t);
              // #3893: non-terminal energized directive persisted on the row.
              // `safety` (terminal) stays null for it, so the `!safety` chrome
              // below renders in full — the directive is a warning-with-answer,
              // not a stop. Matches the ChatV2/live projection.
              const directive = directiveSafetyNotice(t) != null;
              return isStoppedTurn(t) ? (
                // STRM-2 stopped-turn contract on reload: `error` + partial
                // text is the turn the technician stopped. Same render as the
                // live "stopped" branch below — partial text, "Stopped"
                // caption, no citations, no basis, no follow-ups.
                <div key={t.id}>
                  <div className="msg-user">{t.question}</div>
                  {/* Same hardening as the adapter's stopped branch: not
                      reachable under today's server contract (a stopped turn
                      persists evidence=[]), kept so the two paths cannot
                      diverge if that contract ever changes. */}
                  {safety && <SafetyNotice />}
                  <AnswerMarkdown text={t.answerText!} citations={[]} />
                  {hasIdentityDispute(t.evidence) && <IdentityDisputeNotice />}
                  <div className="meta answer-stopped">Stopped</div>
                </div>
              ) : (
              <div key={t.id}>
                <div className="msg-user">{t.question}</div>
                {safety && <SafetyNotice />}
                {directive && <SafetyNotice terminal={false} />}
                <AnswerMarkdown
                  text={answerBody(
                    t.answerText,
                    t.answerStatus,
                    null,
                    visualObservationEntries(t.evidence).length > 0,
                  )}
                  citations={safety ? [] : citationsFromEvidence(t.evidence)}
                  onCitation={setViewCitation}
                />
                {/* 086 §3: read from the persisted row, like `basis` and the
                    safety marker — never inferred. Not success chrome, so it
                    is not gated on `safety`. */}
                {hasIdentityDispute(t.evidence) && <IdentityDisputeNotice />}
                {/* 084 (#3387): the basis survives reload because it is READ
                    from the persisted row — never inferred from zero
                    citations. Same rendering rule as the live turn below. */}
                {!safety && t.basis === "general_reasoning" && (
                  <div className="evidence-basis-general">
                    General guidance — not grounded in this machine's documents.
                  </div>
                )}
                {!safety && (
                  <>
                    <VisualEvidenceCards entries={visualObservationEntries(t.evidence)} />
                    <MachineEvidenceCards entries={machineEvidenceEntries(t.evidence)} basis={t.basis} />
                    <div>
                      {citationsFromEvidence(t.evidence).map((c) => (
                        <button
                          key={c.citationId}
                          className="cite-chip"
                          style={{ border: "none", cursor: "pointer" }}
                          onClick={() => setViewCitation(c)}
                        >
                          {c.citationId} · {c.sourceTitle}
                          {c.page ? ` p.${c.page}` : ""}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
              );
            })}
            {liveTurns.map((t, i) => {
              // FLEET-003: `safetyTrigger` is parsed by the one SSE parser
              // (lib/sse.ts) and was already on the turn — the classic screen
              // simply never read it. Sticky by design: it survives a stop or a
              // truncation, matching the adapter's rule for ChatV2.
              const safety = t.a.safetyTrigger !== undefined;
              // #3893: non-terminal energized directive on the live turn. Only
              // when there is no terminal stop; chrome below stays because it is
              // gated on `safety` (terminal), which is false for a directive.
              const directive = !safety && t.a.safetyDirective !== undefined;
              // ADR-0038 rule 6. The stream ended without the authoritative
              // `status` frame and the technician did NOT press Stop — a
              // server-side close, a dropped connection, a proxy cut. The read
              // loop ends with done:true exactly as a healthy stream does, so
              // nothing throws and `status` is simply "". Before this, such a
              // turn fell through to the ordinary branch and rendered WITH its
              // citation chips: a cut-off stream presented as a complete, cited
              // answer (PRD §10.9). ChatV2's adapter already refused to do that;
              // the classic screen is what still could.
              const truncated = isTruncatedTurn(t.a);
              const incomplete = truncated || t.a.status === "stopped";
              return (
              <div key={`live-${i}`}>
                <div className="msg-user">{t.q}</div>
                {safety && <SafetyNotice />}
                {directive && <SafetyNotice terminal={false} />}
                {incomplete ? (
                  <>
                    {t.a.answer.trim() && (
                      <AnswerMarkdown text={t.a.answer} citations={[]} />
                    )}
                    {/* A truncation is NOT the technician's action. Labelling
                        it "Stopped" blames them for a transport failure and
                        hides that content may be missing. */}
                    <div className="meta answer-stopped">
                      {truncated
                        ? safety
                          ? "Safety stop retained — isolate the machine before proceeding."
                          : "Incomplete — the connection ended before the answer finished. Ask again to retry."
                        : "Stopped"}
                    </div>
                  </>
                ) : (
                  <AnswerMarkdown
                    text={answerBody(
                      t.a.answer,
                      t.a.status,
                      t.a.statusMessage,
                      (t.a.visualEvidence?.length ?? 0) > 0,
                    )}
                    citations={safety ? [] : t.a.citations}
                    onCitation={setViewCitation}
                  />
                )}
                {t.a.identityDisputed && <IdentityDisputeNotice />}
                {/* Follow-up chips (CONV-4): server-derived, deterministic,
                    last turn only — tapping one sends it as the next turn.
                    Never on a safety turn: "ask me more" is success chrome. */}
                {!safety &&
                  !busy &&
                  i === liveTurns.length - 1 &&
                  t.a.status === "answered" &&
                  (t.a.followups?.length ?? 0) > 0 && (
                    <div className="chip-row" aria-label="Ask follow-up:">
                      {t.a.followups!.map((f) => (
                        <button key={f} className="chip" onClick={() => void sendQuestion(f)}>
                          {f}
                        </button>
                      ))}
                    </div>
                  )}
                {/* Evidence basis (spec 1.3). Rendered only for a general answer:
                    a grounded one already shows its citation chips, and a second
                    badge saying "grounded" would be noise. Silence here never
                    means "trust it" — an unlabelled answer shows its chips. */}
                {!safety && !incomplete && t.a.evidenceBasis === "general_reasoning" && (
                  <div className="evidence-basis-general">
                    {t.a.evidenceLabel || "General guidance — not grounded in this machine's documents."}
                  </div>
                )}
                {!safety && !incomplete && (
                  <>
                    <VisualEvidenceCards entries={t.a.visualEvidence ?? []} />
                    <MachineEvidenceCards entries={t.a.machineEvidence ?? []} basis={t.a.evidenceBasis} />
                  </>
                )}
                {!safety && !incomplete && (
                  <div>
                    {t.a.citations.map((c) => (
                      <button
                        key={c.citationId}
                        className="cite-chip"
                        style={{ border: "none", cursor: "pointer" }}
                        onClick={() => setViewCitation(c)}
                      >
                        {c.citationId} · {c.sourceTitle}
                        {c.page ? ` p.${c.page}` : ""}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              );
            })}
            {/* In-flight turn (STRM-1): the question posts immediately; the
                answer paints per content frame. No chips until the turn is
                final — citations arrive AFTER the content on the wire. */}
            {pending && (
              <div aria-live="polite" aria-busy="true">
                <div className="msg-user">{pending.q}</div>
                {/* A hard-stop safety frame lands before its first content byte,
                    so the in-flight turn must show the banner immediately. */}
                {pending.a.safetyTrigger !== undefined && <SafetyNotice />}
                {/* #3893: the energized directive rides the evidence frame (late,
                    after content), so it usually appears as the turn completes —
                    render the non-terminal warning the moment it arrives. */}
                {pending.a.safetyTrigger === undefined &&
                  pending.a.safetyDirective !== undefined && <SafetyNotice terminal={false} />}
                {/* 086 §3: the dispute marker is the FIRST frame on a disputed
                    wire — it must show while the answer is still streaming,
                    exactly as ChatV2's pendingMessages does. */}
                {pending.a.identityDisputed && <IdentityDisputeNotice />}
                {pending.a.answer ? (
                  <AnswerMarkdown text={pending.a.answer} citations={[]} />
                ) : (
                  <div className="empty">Searching your docs…</div>
                )}
              </div>
            )}
            {chatError != null && (
              <>
                <div className="empty">
                  <div className="error" role="alert">{chatError}</div>
                </div>
                {failedSend && !busy && (
                  <div className="chip-row">
                    <button
                      className="chip"
                      onClick={() => void sendQuestion("", failedSend)}
                    >
                      Retry
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
          <div className="composer">
            <textarea
              rows={1}
              enterKeyHint="send"
              aria-label="Ask a question"
              placeholder={
                scope.length === 0 ? "Ask anything — no manual loaded yet" : "Ask a question…"
              }
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                autoGrow(e.target, 20);
              }}
              onKeyDown={(e) => {
                if (
                  composerKeyAction({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    isComposing: e.nativeEvent.isComposing,
                    keyCode: e.keyCode,
                  }) === "send"
                ) {
                  e.preventDefault();
                  if (!busy && q.trim()) void sendQuestion(q);
                }
              }}
            />
            <span className="counter">
              {scope.length} source{scope.length === 1 ? "" : "s"}
            </span>
            {busy && canStopGeneration ? (
              <button className="btn-primary" aria-label="Stop generating" onClick={stopGeneration}>
                Stop
              </button>
            ) : busy ? (
              <button className="btn-primary" aria-label="Working" disabled>
                Working…
              </button>
            ) : (
              <button
                className="btn-primary"
                disabled={!q.trim()}
                onClick={() => void sendQuestion(q)}
              >
                Send
              </button>
            )}
          </div>
        </>
      )}

      {panel === "studio" && studioPanel}
      {studioOpen && (
        <Sheet label="Studio" onClose={() => setStudioOpen(false)}>
          <h3>Studio</h3>
          {studioPanel}
          <button type="button" onClick={() => setStudioOpen(false)}>Close</button>
        </Sheet>
      )}

      {shiftPassdown.surface}
      {passdownPage && (
        <Sheet label="Passdown source" onClose={() => setPassdownSource(null)}>
          <FilePreview
            fileId={passdownPage.fileId}
            filename={passdownPage.filename ?? "OEM manual"}
            page={passdownPage.page}
          />
          <button type="button" onClick={() => setPassdownSource(null)}>Close</button>
        </Sheet>
      )}

      {viewCitation && (
        <Sheet
          label="Citation"
          onClose={() => {
            setViewCitation(null);
            setPassages(null);
            setShowOriginal(false);
            setShowDetails(false);
          }}
        >
            <h3>
              [{viewCitation.citationId}] {viewCitation.sourceTitle}
              {viewCitation.page ? ` — p.${viewCitation.page}` : ""}
            </h3>
            {/* Photo-derived source: the ACTUAL photograph is the primary
                experience (tap it for full-screen pinch/zoom). The derived
                text, quote, and provenance live under "Source details". */}
            {citedOriginFileId && (
              <>
                <FilePreview fileId={citedOriginFileId} filename={viewCitation.sourceTitle} />
                {!showDetails && (
                  <button
                    className="btn-link"
                    style={{ marginTop: 10 }}
                    onClick={() => setShowDetails(true)}
                  >
                    Source details — why this was used
                  </button>
                )}
              </>
            )}
            {(!citedOriginFileId || showDetails) && (
              <>
            {passages === null && viewCitation.quote && (
              <div
                className="msg-answer"
                style={{
                  borderLeft: "2px solid var(--flm-citation-fg)",
                  paddingLeft: 12,
                  color: "var(--fl-ink-muted)",
                }}
              >
                “{viewCitation.quote.trim()}…”
              </div>
            )}
            {passages === null && !viewCitation.quote && (
              <div className="meta">
                The quote isn't stored for this older answer — open the full
                passage below.
              </div>
            )}
            {passages?.state === "loading" && <Loading what="passage" />}
            {passages?.state === "error" && <ErrorState error={passages.error} />}
            {passages?.state === "ready" && passages.data.length === 0 && (
              <Empty text="No passage text available for this page." />
            )}
            {passages?.state === "ready" &&
              passages.data.map((p, i) => (
                <div
                  key={i}
                  className="msg-answer"
                  style={{
                    borderLeft: "2px solid var(--flm-citation-fg)",
                    paddingLeft: 12,
                    marginBottom: 10,
                  }}
                >
                  {p.text}
                </div>
              ))}
            {passages === null && viewCitation.docId && (
              <button
                style={{ marginTop: 12 }}
                onClick={() => {
                  setPassages({ state: "loading" });
                  void load(() =>
                    getSourcePassage(id, viewCitation.docId!, viewCitation.page ?? null),
                  ).then(setPassages);
                }}
              >
                Show full passage
              </button>
            )}
            {/* The original bytes, fetched WITH the session (requestBinary) and
                rendered in-app. Never window.open: on native that would land
                on a login page and would mean handing the session cookie to an
                external browser. */}
            {viewCitation.fileId && !showOriginal && (
              <button style={{ marginTop: 12 }} onClick={() => setShowOriginal(true)}>
                Open original{viewCitation.page ? ` at cited page ${viewCitation.page}` : ""}
              </button>
            )}
            {viewCitation.fileId && showOriginal && (
              <div style={{ marginTop: 12 }}>
                <FilePreview
                  // "Open original" means the ORIGINAL: for a photo-derived
                  // doc that is the photograph, never the OCR sidecar (085 —
                  // same rule as the Sources sheet below).
                  fileId={citedOriginFileId ?? viewCitation.fileId}
                  filename={viewCitation.sourceTitle}
                  page={citedOriginFileId ? null : (viewCitation.page ?? null)}
                />
              </div>
            )}
            {!viewCitation.fileId && !citedOriginFileId && (
              <div className="meta" style={{ marginTop: 12 }}>
                This answer didn't record which file the passage came from, so
                the original can't be opened from here.
              </div>
            )}
              </>
            )}
            <div className="meta" style={{ marginTop: 10 }}>
              Cited from the source document
              {viewCitation.page ? ` at page ${viewCitation.page}` : ""}. Verify
              against the manual before acting.
            </div>
            <button
              style={{ marginTop: 12 }}
              onClick={() => {
                setViewCitation(null);
                setPassages(null);
                setShowOriginal(false);
                setShowDetails(false);
              }}
            >
              Close
            </button>
        </Sheet>
      )}

      {openSource?.fileId && (
        <Sheet label={openSource.filename ?? "Source"} onClose={() => setOpenSource(null)}>
            <h3>{openSource.filename ?? "Source"}</h3>
            <div className="meta" style={{ marginBottom: 10 }}>
              {sourceKindLabel(openSource)}
            </div>
            <FilePreview
              // One object, two doors (084): opening a photo-derived source
              // shows the photograph, same as tapping its citation.
              fileId={openSource.originFileId ?? openSource.fileId}
              filename={openSource.filename ?? "document"}
            />
            <button style={{ marginTop: 12 }} onClick={() => setOpenSource(null)}>
              Close
            </button>
        </Sheet>
      )}

      {openPhoto && (
        <Sheet label={openPhoto.filename ?? "Photo"} onClose={() => setOpenPhoto(null)}>
          <h3>{openPhoto.filename ?? "Photo"}</h3>
          <div className="meta" style={{ marginBottom: 10 }}>
            {photoTimingLabel(openPhoto.createdAt)}
          </div>
          {/* The SAME viewer a source uses — bytes fetched with the session
              (requestBinary), rendered in-app. No second viewer. */}
          <FilePreview
            fileId={openPhoto.fileId}
            filename={openPhoto.filename ?? "photo"}
            mimeType={openPhoto.mimeType}
          />
          <button style={{ marginTop: 12 }} onClick={() => setOpenPhoto(null)}>
            Close
          </button>
        </Sheet>
      )}

      {attachSource?.fileId && (
        <NotebookSourceAttachSheet
          source={attachSource}
          onClose={() => setAttachSource(null)}
          onAttached={() => {
            setAttachSource(null);
            refresh();
          }}
        />
      )}

      {sheetOpen && (
        <AddSourcesSheet
          notebook={notebook}
          attachedFileIds={sources.map((s) => s.fileId).filter((f): f is string => Boolean(f))}
          onClose={() => setSheetOpen(false)}
          onChanged={() => {
            refresh();
          }}
          onOpenSensor={() => {
            // One sheet at a time: the Add-sources sheet hands off to Sensor,
            // so BACK from Sensor lands on the notebook, not on a stale sheet.
            setSheetOpen(false);
            openSensor();
          }}
        />
      )}

      {sensorOpen && (
        <SensorSheet
          threadId={threadId}
          notebook={notebook}
          photos={photos}
          onClose={() => setSensorOpen(false)}
          onChanged={refresh}
          onOpenNotebook={(nid) => {
            setSensorOpen(false);
            onOpenNotebook?.(nid);
          }}
          onUploadInstead={() => {
            // Hand off to the Add-sources sheet (one sheet at a time), where
            // "Upload a PDF manual" is the existing door.
            setSensorOpen(false);
            setSheetOpen(true);
          }}
          lastLook={lastLook}
          onLook={setLastLook}
          initialMode={sensorStart === "read-scan" ? "read" : undefined}
          initialReadState={sensorStart === "read-scan" ? "scan" : undefined}
          onAsk={(question, evidence) => {
            // One conversation (§2.3): the observation goes through the same
            // send path as the composer — same scope, same history, same route.
            setSensorOpen(false);
            setPanel("chat");
            void sendQuestion(question, undefined, evidence);
          }}
        />
      )}
    </>
  );
}

/** Photographs LINKED to this notebook (`workspace_file_links`, role "photo")
 *  — what Sensor LOOK parks. They are files, not sources: no include
 *  checkbox, because they can never be chat scope. The group is what makes the
 *  LOOK card's "saved to this notebook's files" a checkable claim instead of
 *  copy with nothing behind it.
 *
 *  Nothing to show → nothing rendered: an empty "Photos (0)" heading would
 *  invite the technician to look for something that isn't there. */
function NotebookPhotos({
  photos,
  onOpen,
}: {
  photos: NotebookPhoto[];
  onOpen: (p: NotebookPhoto) => void;
}) {
  if (photos.length === 0) return null;
  return (
    <div data-testid="notebook-photos">
      <div className="meta" style={{ margin: "14px 0 2px" }}>
        Photos ({photos.length}) — phone photographs saved to this notebook&apos;s
        files. Not chat sources.
      </div>
      {photos.map((p) => (
        <div key={p.fileId} className="source-row" data-testid="notebook-photo-row">
          {/* No checkbox: the box means "include in chat", and a linked photo
              cannot be included — offering one would lie (same rule as a
              non-searchable source row). */}
          <span
            aria-hidden
            style={{ width: 22, textAlign: "center", color: "var(--fl-ink-muted)" }}
          >
            —
          </span>
          <SourceThumb fileId={p.fileId} />
          <div className="grow">
            <div className="title">{p.filename ?? "Photo"}</div>
            <div className="meta">{photoTimingLabel(p.createdAt)}</div>
          </div>
          <button
            className="detach row-action"
            title="Open the photo"
            onClick={() => onOpen(p)}
          >
            Open
          </button>
        </div>
      ))}
    </div>
  );
}

/** Sensor LOOK in the conversation (§4.5, S5 D3): the persisted
 *  `{kind:"visual_observation"}` entries render the saved photo's timestamp
 *  with its thumbnail via `SourceThumb`. The photo card provides context
 *  separately from citations and basis. */
function VisualEvidenceCards({ entries }: { entries: VisualObservationEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((e, i) => (
        <div
          key={`${e.fileId}-${i}`}
          className="card sensor-evidence"
          data-testid="visual-observation-card"
          style={{ display: "flex", gap: 10, alignItems: "flex-start" }}
        >
          <SourceThumb fileId={e.fileId} />
          <div className="grow">
            <div className="title">{visualCardTitle(e.capturedAt)}</div>
            <div className="meta">
              {e.provenance === "phone_photo" ? "Phone photo" : e.provenance} · saved to this
              notebook&apos;s files
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

/** Sensor REPLAY in the conversation (§4.5, D5): the persisted
 *  `{kind:"machine_evidence"}` entries render as a "Machine Replay · N observed
 *  changes around HH:MM:SS · <freshness>" card, and the machine bases
 *  (`live_machine_evidence` / `machine_history`) get a MUTED caption — amber is
 *  reserved for `general_reasoning`. Nothing here is inferred: no entry, no
 *  card; no machine basis, no caption. */
function MachineEvidenceCards({
  entries,
  basis,
}: {
  entries: MachineEvidenceEntry[];
  basis: string | null | undefined;
}) {
  const caption = basisCaption(basis);
  if (entries.length === 0 && !caption) return null;
  return (
    <>
      {entries.map((e, i) => (
        <div key={`${e.anchorAt}-${i}`} className="card sensor-evidence" data-testid="machine-replay-card">
          <div className="title">{replayCardTitle(e)}</div>
          <div className="meta">
            {e.pre} s before / {e.post} s after · Machine Memory
            {e.windowId ? " · fault window" : ""}
          </div>
        </div>
      ))}
      {caption && <div className="evidence-basis-machine">{caption}</div>}
    </>
  );
}

/** "Attach to another…" from a source row — the shared sheet, but its existing
 *  filings have to be fetched first so they render pre-checked. */
function NotebookSourceAttachSheet({
  source,
  onClose,
  onAttached,
}: {
  source: NotebookSource;
  onClose: () => void;
  onAttached: () => void;
}) {
  const [links, setLinks] = useState<Loadable<{ id: string; targetType: string; targetId: string }[]>>({
    state: "loading",
  });
  useEffect(() => {
    void load(() => getFile(source.fileId!).then((r) => r.links)).then(setLinks);
  }, [source.fileId]);

  if (links.state === "loading")
    return (
      <Sheet label="Attach source" onClose={onClose}>
          <Loading what="where this file is filed" />
      </Sheet>
    );
  if (links.state === "error")
    return (
      <Sheet label="Attach source" onClose={onClose}>
          <ErrorState error={links.error} />
          <button onClick={onClose}>Close</button>
      </Sheet>
    );
  return (
    <AttachFileSheet
      fileId={source.fileId!}
      filename={source.filename ?? "this file"}
      existingLinks={links.data}
      onClose={onClose}
      onAttached={onAttached}
    />
  );
}

function StudioPanel({
  notebookId,
  scope,
  ask,
  onCitation,
}: {
  notebookId: string;
  scope: string[];
  ask: (prompt: string) => Promise<ChatTurn>;
  onCitation: (c: ChatCitation) => void;
}) {
  const [outputs, setOutputs] = useState<Record<string, StudioOutput>>({});
  const [generating, setGenerating] = useState<string | null>(null);
  const [genError, setGenError] = useState<unknown>(null);

  useEffect(() => {
    void preferencesStore.get(STUDIO_KEY(notebookId)).then((raw) => {
      if (!raw) return;
      try {
        setOutputs(JSON.parse(raw) as Record<string, StudioOutput>);
      } catch {
        /* corrupt cache = empty */
      }
    });
  }, [notebookId]);

  const generate = async (tile: (typeof STUDIO_TILES)[number]) => {
    if (!tile.prompt || scope.length === 0 || generating) return;
    setGenerating(tile.t);
    setGenError(null);
    try {
      await withSessionLocalProducer(async () => {
        const a = await ask(tile.prompt!);
        const out: StudioOutput = {
          tile: tile.t,
          generatedAt: new Date().toISOString(),
          answer: answerBody(a.answer, a.status, a.statusMessage, (a.visualEvidence?.length ?? 0) > 0),
          citations: a.citations,
        };
        const next = { ...outputs, [tile.t]: out };
        setOutputs(next);
        await preferencesStore.set(STUDIO_KEY(notebookId), JSON.stringify(next));
      });
    } catch (e) {
      setGenError(e);
    } finally {
      setGenerating(null);
    }
  };

  return (
    <div className="content bottompad" style={{ paddingTop: 0 }}>
      <div className="meta">
        Reusable artifacts generated ONLY from this notebook's enabled sources,
        with citations. Stored on this device.
      </div>
      <div className="studio-grid">
        {STUDIO_TILES.map((tile) => {
          const runnable = Boolean(tile.prompt);
          const locked = scope.length === 0;
          return (
            <button
              type="button"
              key={tile.t}
              className="studio-tile"
              disabled={!runnable || locked || generating !== null}
              onClick={() => void generate(tile)}
            >
              <span className="t" style={{ display: "block" }}>{tile.t}</span>
              <span className="d" style={{ display: "block" }}>
                {locked
                  ? "Add sources first."
                  : !runnable
                    ? `${tile.d} — coming soon`
                    : generating === tile.t
                      ? "Generating from your sources…"
                      : outputs[tile.t]
                        ? "Tap to regenerate"
                        : tile.d}
              </span>
            </button>
          );
        })}
      </div>
      {genError != null && <ErrorState error={genError} />}
      {Object.values(outputs)
        .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))
        .map((o) => (
          <div key={o.tile} className="card" style={{ marginTop: 12 }}>
            <h3>{o.tile}</h3>
            <div className="meta" style={{ marginBottom: 6 }}>
              Generated {new Date(o.generatedAt).toLocaleString()}
            </div>
            {/* Same renderer as chat: the "Spec & parts table" prompt asks for
                a markdown table, so it now renders as one (RNDR-1). */}
            <AnswerMarkdown text={o.answer} citations={o.citations} onCitation={onCitation} />
            <div>
              {o.citations.map((c) => (
                <button
                  key={c.citationId}
                  className="cite-chip"
                  style={{ border: "none", cursor: "pointer" }}
                  onClick={() => onCitation(c)}
                >
                  {c.citationId} · {c.sourceTitle}
                  {c.page ? ` p.${c.page}` : ""}
                </button>
              ))}
            </div>
          </div>
        ))}
    </div>
  );
}

function AddSourcesSheet({
  notebook,
  attachedFileIds,
  onClose,
  onChanged,
  onOpenSensor,
}: {
  notebook: NotebookDetail["notebook"];
  attachedFileIds: string[];
  onClose: () => void;
  onChanged: () => void;
  /** Sensor entry point (contract §5 S1): one row beside the four source
   *  types, opening the LOOK / READ / REPLAY instrument. */
  onOpenSensor: () => void;
}) {
  const [mode, setMode] = useState<"menu" | "files" | "paste" | "nameplate">("menu");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  // On device the phone's own picker is used (#3353 — the WebView turned
  // capture="environment" into a chooser). The hidden inputs below stay for the
  // web build, which has no native picker to call.
  const cameraRef = useRef<HTMLInputElement | null>(null);

  /** Nameplate photo: phone picker on device, hidden input on web. */
  const openNameplatePicker = async () => {
    if (!canPickNatively()) return cameraRef.current?.click();
    const f = await captureNameplatePhoto();
    if (!f) return; // backed out
    setNote(null);
    setPhoto(f);
    setMode("nameplate");
  };

  /** PDF: phone document picker on device, hidden input on web. */
  const openPdfPicker = async () => {
    if (!canPickNatively()) return fileRef.current?.click();
    const f = await pickPdf();
    if (!f) return;
    await uploadPdf(f);
  };

  const uploadPdf = async (file: File | null) => {
    if (!file) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await uploadSourceToNotebook(notebook, file, { sourceRole: "manual" });
      if (r.attached) {
        setNote(r.duplicate ? "Already in your workspace — attached here." : "Source added. Ask away.");
        onChanged();
      } else {
        setNote(uploadSourceWarningCopy(r.warning));
      }
    } catch (e) {
      setNote(apiErrorCopy(e, "Upload failed — try again."));
    } finally {
      setBusy(false);
    }
  };

  // "From Files" is the FULL workspace — photos and stored-only files included,
  // each labelled with what it can actually do, not just parsed documents.
  const attachExisting = async (f: WorkspaceFile) => {
    setBusy(true);
    setNote(null);
    try {
      await attachFileToTargets(
        f.id,
        [
          {
            targetType: "equipment_notebook",
            targetId: notebook.id,
            role: f.mimeType.startsWith("image/") ? "photo" : "manual",
            matchState: "user_confirmed",
          },
        ],
        crypto.randomUUID(),
      );
      setNote(
        f.capability === "indexable"
          ? "Attached — it's a searchable source now."
          : `Attached as a ${fileCapabilityLabel(f.capability).toLowerCase()}.`,
      );
      onChanged();
      setMode("menu");
    } catch (e) {
      setNote(apiErrorCopy(e, "Couldn't attach that file."));
    } finally {
      setBusy(false);
    }
  };

  if (mode === "files")
    return (
      <PickWorkspaceFileSheet
        title="From Files"
        hint="Everything in your workspace — manuals, drawings, photos, and stored files."
        excludeFileIds={attachedFileIds}
        busy={busy}
        onClose={() => setMode("menu")}
        onPick={(f) => void attachExisting(f)}
      />
    );

  return (
    <Sheet label="Add sources" onClose={onClose}>
        {mode === "menu" && (
          <>
            <h3>Add sources</h3>
            <div className="meta" style={{ marginBottom: 10 }}>
              Answers are grounded ONLY in what you add here.
            </div>
            <button
              className="sheet-option"
              disabled={busy}
              onClick={() => void openPdfPicker()}
            >
              📄 {busy ? "Uploading…" : "Upload a PDF manual"}
            </button>
            <button
              className="sheet-option"
              disabled={busy}
              onClick={() => void openNameplatePicker()}
            >
              📷 Photograph a component nameplate
            </button>
            <button className="sheet-option" onClick={() => setMode("files")}>
              🗂 From Files
            </button>
            <button className="sheet-option" onClick={() => setMode("paste")}>
              📋 Paste text (error notes, nameplate data…)
            </button>
            <button className="sheet-option" onClick={onOpenSensor}>
              📡 Sensor — look, read, or replay this machine
            </button>
            {note && <div className="meta">{note}</div>}
            <button style={{ marginTop: 6 }} onClick={onClose}>
              Done
            </button>
          </>
        )}
        {mode === "paste" && (
          <>
            <h3>Paste text</h3>
            <div className="meta" style={{ marginBottom: 8 }}>
              Becomes a grounded, citable source — same pipeline as an uploaded
              document (private to your workspace).
            </div>
            <label>Name (optional)</label>
            <input
              value={pasteTitle}
              placeholder="e.g. Fault notes from the floor"
              onChange={(e) => setPasteTitle(e.target.value)}
            />
            <label>Text</label>
            <textarea
              value={pasteText}
              rows={7}
              placeholder="Paste the error text, nameplate data, or technician note…"
              onChange={(e) => setPasteText(e.target.value)}
            />
            <button
              className="btn-primary"
              style={{ marginTop: 10 }}
              disabled={busy || !pasteText.trim()}
              onClick={async () => {
                // A pasted note IS a text file — reuse the ONE upload pipeline
                // (writeTextChunksForNode downstream), no paste-specific fork.
                const base =
                  pasteTitle.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") ||
                  "pasted-note";
                const file = new File([pasteText], `${base}.txt`, { type: "text/plain" });
                setBusy(true);
                setNote(null);
                try {
                  // A pasted note is a NOTE, not a manual — say so on the wire.
                  const r = await uploadSourceToNotebook(notebook, file, {
                    sourceRole: "note",
                  });
                  if (r.attached) {
                    setNote(r.duplicate ? "Already in your workspace — attached here." : "Note added as a source.");
                    setPasteText("");
                    setPasteTitle("");
                    onChanged();
                    setMode("menu");
                  } else {
                    setNote(uploadSourceWarningCopy(r.warning));
                  }
                } catch (e) {
                  setNote(apiErrorCopy(e, "Couldn't save the note — try again."));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Saving…" : "Add as source"}
            </button>
            {!pasteText.trim() && (
              <div className="meta" style={{ marginTop: 6 }}>
                To add: paste some text.
              </div>
            )}
            {note && <div className="meta">{note}</div>}
            <button style={{ marginTop: 6 }} onClick={() => setMode("menu")}>
              ← Back
            </button>
          </>
        )}
        {mode === "nameplate" && photo && (
          <ComponentNameplateFlow
            notebookId={notebook.id}
            photo={photo}
            onDone={onChanged}
            onCancel={() => {
              setPhoto(null);
              setMode("menu");
            }}
            onUploadInstead={() => {
              setPhoto(null);
              setMode("menu");
              // Next tick: the picker must open after this flow unmounts, or the
              // input click is swallowed by the screen that is going away. The
              // native picker is its own activity, so it has no such problem —
              // but the deferral is harmless and keeps one code path.
              setTimeout(() => void openPdfPicker(), 0);
            }}
          />
        )}
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf"
          style={{ display: "none" }}
          onChange={(e) => {
            void uploadPdf(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            e.target.value = "";
            if (!f) return;
            setNote(null);
            setPhoto(f);
            setMode("nameplate");
          }}
        />
    </Sheet>
  );
}
