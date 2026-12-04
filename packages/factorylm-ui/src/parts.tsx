import type {
  Attachment,
  ConfirmIdentityResult,
  ConversionIntent,
  ProjectNode,
  ContextSnapshot,
  IdentityProposal,
  InteractionPart,
  InteractionTurn,
  Lifecycle,
  ProgressStage,
  PlatformAdapter,
  ShellAction,
  ShellState,
  SourceReference,
} from "@factorylm/interaction";
import { IdentityAlreadyConfirmedError } from "@factorylm/interaction";
import { useEffect, useRef, useState, type Dispatch, type ReactNode } from "react";
import { openableUrl } from "./links";
import { PhotoThumb } from "./PhotoViewer";

/** Optional host hooks. When absent the shell stays fixture-only (reducer mock actions). */
export interface HostHooks {
  /**
   * The host's real send path; the shell clears its draft after calling it.
   *
   * `attachments` carries whatever the composer is holding for this thread, in
   * capture order, and is empty when there is none. It is REQUIRED rather than
   * optional so a host cannot silently drop a technician's evidence by writing
   * a one-argument handler and never noticing.
   */
  // Explicit retry intent lets attachment-owning hosts re-arm retained bytes
  // even when the failed send never created a turn id. Ordinary sends omit it.
  readonly onSend?: (text: string, attachments: readonly Attachment[], opts?: { retry?: boolean }) => void;
  /** Accept a composer submission asynchronously while its scope loads.
   * Rejection leaves the text and attachments in the composer. */
  readonly onComposerSend?: (text: string, attachments: readonly Attachment[]) => void | Promise<void>;
  /** Stop the in-flight answer; shown only while `busy`. */
  readonly onStop?: () => void;
  /** Names the open conversation's busy send; unchanged if the host moves that send to a new thread. */
  readonly busyOperationId?: string;
  /**
   * Retry the host's failed send. Retry is OFFERED only when this is provided:
   * without a host to re-send, a Retry button would flip to "Retry requested"
   * and do nothing (product-honesty defect, Codex review of #3643).
   */
  readonly onRetry?: (turnId: string) => void;
  /** Conversation-owned send recovery. Null suppresses generic draft retry. */
  readonly onRetrySendError?: (() => void) | null;
  readonly retrySendErrorDisabledReason?: string;
  readonly onDismissSendError?: () => void;
  readonly onPendingAttachmentThreads?: (threadIds: ReadonlySet<string>, editedThreadId?: string) => void;
  /**
   * Convert a visitor who reached for a capability the public demo does not
   * carry (attachments, scans, saved Projects). Offered ONLY when the host
   * provides it -- same discipline as onNewChat/onCreateProject: without a host
   * to convert to, the shell states the limit plainly rather than rendering a
   * button that goes nowhere.
   *
   * Read only on a `publicDemo` profile; other surfaces own these capabilities
   * outright and never need the conversion path.
   */
  readonly onConvert?: (intent: ConversionIntent) => void;
  /** Open the host's own citation viewer instead of the built-in source viewer. */
  readonly onSource?: (source: SourceReference) => void;
  /**
   * Start a host-owned thread. The action is enabled only when the host
   * provides this; without it (the disconnected lab) the control is honestly disabled with a
   * visible reason — never a dead button (#3649 scope 4).
   */
  readonly onNewChat?: () => void;
  /**
   * Create a new project. The action is enabled only when the host provides this;
   * without it the control is honestly disabled with a visible reason.
   */
  readonly onCreateProject?: () => void;
  /**
   * Copy the answer. The host implements the copy sink; the shell renders the
   * control only when this is provided. Copy text carries sources and page numbers.
   */
  readonly onCopy?: (turnId: string) => void;
  /**
   * Regenerate the answer. The host re-sends the original question; the shell renders
   * the control only when this is provided.
   */
  readonly onRegenerate?: (turnId: string) => void;
  /**
   * Feedback on the answer. The host records a thumbs-up or thumbs-down; the shell
   * renders the control only when this is provided.
   */
  readonly onFeedback?: (turnId: string, direction: "up" | "down") => void;
  /**
   * Read the answer aloud (hands-busy technicians). The host owns the speech
   * engine and passes this only where the platform can speak; a second press on
   * the same answer stops it. See `answer-actions.ts`.
   */
  readonly onReadAloud?: (turnId: string) => void;
  /**
   * Record what fixed the machine, filed under the question this answer
   * replied to. The host collects the fix and persists it; the next answer on
   * this machine is grounded on it. Rendered only when provided.
   */
  readonly onRecordFix?: (turnId: string) => void;
  /**
   * Whether this answer can be recorded against. The server files a fix under
   * the machine the answer was served for, so an answer with no saved server
   * turn yet offers no button. Absent means every answered turn qualifies.
   */
  readonly canRecordFix?: (turnId: string) => boolean;
  /**
   * Open the host's real machine scanner. This keeps the shell's Scan affordance
   * routed through the existing native scanner instead of a reducer-only mock.
   */
  readonly onScanMachine?: () => Promise<string | null> | string | null;
  /**
   * The one line under the first-run greeting saying what this conversation can
   * answer from. The shell's default claims only what any notebook can do; a host
   * that knows its scope (machine bound, sources loaded) should say so truthfully.
   */
  readonly groundingLine?: () => string | undefined;
  /**
   * Suggest initial questions for first-run. The host provides up to three
   * suggested questions that send on tap; absent = no suggestions rendered.
   */
  readonly suggestChips?: () => readonly { id: string; text: string }[] | undefined;
  /**
   * Render a turn's text part. The package renders plain text; a host whose
   * text carries markdown and inline citation marks (mobile AnswerMarkdown)
   * supplies its own renderer here so the same text reads the same on every
   * surface. Absent = plain paragraph.
   */
  readonly renderText?: (text: string, turn: InteractionTurn) => ReactNode;
  /**
   * Confirm a machine MIRA proposed from free text (#4120/#4175): "Use its
   * manuals". The host PATCHes the notebook's identity server-side and
   * resolves with the server's outcome — never a client-side guess. Rendered
   * only when provided; without a host to confirm against, the button is
   * honestly disabled (same discipline as `onNewChat`/`onCreateProject`).
   */
  readonly onConfirmIdentity?: (proposal: IdentityProposal) => Promise<ConfirmIdentityResult>;
  /**
   * Reject a proposed identity: "Not this". Purely a local dismissal — the
   * contract is "no identity write" (T2 acceptance #2), so this is OPTIONAL
   * telemetry for the host, never a precondition for the button: "Not this"
   * always works, even without a host.
   */
  readonly onRejectIdentity?: (proposal: IdentityProposal) => void;
  /**
   * Keep a photo attached in this conversation as a source on its machine, so
   * a later conversation on the same machine can use it without the photo
   * being sent again. Returns refresh_pending if saved but scope is stale; rejects on
   * failure. The technician confirms the photo belongs to this machine; what
   * MIRA read from it stays unconfirmed. Rendered only when provided.
   */
  readonly onKeepPhoto?: (fileId: string, reviewed?: { observationId: string; text: string; confirmed: true }) => Promise<void | "refresh_pending">;
  /** Native hosts fetch original bytes through their authenticated file viewer. */
  readonly renderPhoto?: (fileId: string) => ReactNode;
  readonly onReviewPhoto?: (fileId: string) => Promise<{ observationId: string; text: string; reviewed: boolean }>;
  /** Re-read sources after a successful Keep; never writes the photo again. */
  readonly onRefreshPhotoScope?: () => Promise<boolean>;
  /** Whether this photo is already one of the machine's sources. */
  readonly isPhotoKept?: (fileId: string) => boolean;
  readonly busy?: boolean;
  /**
   * The message the host is showing because a question was refused after its
   * target moved (#5557). While the send error equals it, the banner is a
   * target review, not a failure: no Try again (the question needs a fresh
   * Send after review), and the title does not claim MIRA was unreachable.
   */
  readonly targetReview?: string;
}

export interface PartRendererProps {
  readonly part: InteractionPart;
  readonly turn: InteractionTurn;
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
  readonly adapter: PlatformAdapter;
  readonly hooks?: HostHooks;
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled interaction part: ${JSON.stringify(value)}`);
}

/**
 * Human labels for every lifecycle.
 *
 * This was `lifecycle.charAt(0).toUpperCase() + lifecycle.slice(1)`, which is
 * fine for single-word members and produces **"Safety_stop"** for the one that
 * matters most — a raw identifier shown to a technician at the exact moment
 * MIRA has declined to answer on safety grounds.
 *
 * An explicit map instead, so every member gets a deliberate word rather than
 * a mechanical transformation that happens to work for nine of ten. The
 * `Record<Lifecycle, string>` type makes the map exhaustive at COMPILE time:
 * adding a union member without a label here is a build error, not a string
 * with an underscore in it.
 */
const LIFECYCLE_LABEL: Record<Lifecycle, string> = {
  accepted: "Accepted",
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  stopping: "Stopping",
  completed: "Completed",
  stopped: "Stopped",
  failed: "Failed",
  cancelled: "Cancelled",
  // Not "Stopped". A person stopping an answer and MIRA refusing to give one
  // are different events, and the technician needs to know which happened.
  safety_stop: "Safety stop",
};

const PROGRESS_LABEL: Record<ProgressStage, string> = {
  // Every stage also runs on general turns (no machine, no uploaded manuals), and the search can be
  // the manufacturer library, so no label claims ownership or a source (#4687 live staging check).
  finding_equipment: "Checking which machine this is about…",
  searching_documentation: "Searching the manuals…",
  generating_answer: "Writing the answer…",
  checking_answer: "Checking the answer…",
};

/** #4687 — plain words for a server stage; never the wire identifier. */
export function progressLabel(stage: ProgressStage): string {
  return PROGRESS_LABEL[stage];
}

export function lifecycleLabel(lifecycle: Lifecycle): string {
  return LIFECYCLE_LABEL[lifecycle];
}

/**
 * Whether a groundedness part renders, given the lifecycle of the turn it sits on.
 *
 * `PartRenderer` consulted `turn.lifecycle` in exactly one place — the Retry
 * button — so `source`, `evidence_basis` and `followups` rendered on any turn at
 * all. `toTurn` (mira-mobile/src/unified/to-interaction.ts) maps parts and
 * lifecycle independently, so a turn that FAILED still arrives carrying every
 * citation and basis pill it had accumulated: see the fixture at
 * `mira-mobile/src/unified/__tests__/to-interaction.test.ts:78`, an assistant
 * message with `lifecycle: "failed"` whose parts include `basis`, `source` and
 * `followups`. Rendered as-is, that is a full groundedness display attached to
 * an answer that does not exist.
 *
 * The two rules are deliberately different, because the two things mean
 * different things:
 *
 * - **Provenance** (`source`, `evidence_basis`) describes content that is on
 *   screen. It survives a stop — a turn the technician interrupted still shows
 *   the partial answer, and the citations are that text's provenance, so
 *   suppressing them would strip attribution from words still being read. Only
 *   `failed` leaves nothing for provenance to describe.
 * - **An invitation** (`followups`) belongs only to a turn that finished.
 *   "What next?" under an answer that stopped, failed, or is still streaming is
 *   offering to continue from a place the conversation never reached.
 *
 * Note this keys on the lifecycle and never on whether parts are absent. A
 * `completed` turn that legitimately has no sources must render normally; the
 * gate exists to suppress a claim the turn cannot support, not to demand one.
 *
 * ON `safety_stop` (#3691, not yet in this union — decided here in advance so
 * that when it lands the behaviour is a choice rather than a leftover of
 * `!== "failed"`). It means MIRA REFUSED on safety grounds — distinct from
 * `stopped` (a person interrupted) and `failed` (it broke). Both rules land
 * the right way, and both matter more here than anywhere else:
 *
 * - **Follow-ups are hidden**, and this is the single most important case for
 *   that rule. "What next?" underneath a refusal to guide an unsafe step is an
 *   invitation to continue toward the hazard MIRA just declined to walk into.
 * - **Provenance is kept.** A safety refusal that cites the procedure it is
 *   refusing on behalf of is more trustworthy than a bare one, and this is the
 *   last turn in the product where a technician should have to take MIRA's
 *   word for it. Suppressing the citation here would strip attribution from
 *   the most safety-critical turn the surface can render.
 *
 * The test for this arrives with the rebase onto #3691 — it cannot be written
 * before the union member exists without casting a lie past the compiler.
 */
export function showsGroundedness(
  part: "source" | "evidence_basis" | "followups",
  lifecycle: Lifecycle,
): boolean {
  if (part === "followups") return lifecycle === "completed";
  return lifecycle !== "failed";
}

export function machineName(state: ShellState, machineId: string | undefined): string | undefined {
  if (!machineId) return undefined;
  return state.machines.find((machine) => machine.id === machineId)?.name ?? machineId;
}

/** A turn or run carries its own context line only when it differs from the current context
 *  (machine, identity, evidence authorization, project or folder) — the chip at the top already
 *  says where we are. Authorization is a scope change too: an answer recorded while evidence was
 *  authorized must keep saying so after authorization is revoked (Codex P1, #3651). */
export function contextDiffers(state: ShellState, snapshot: ContextSnapshot): boolean {
  const now = state.activeContext;
  return snapshot.machineId !== now.machineId
    || snapshot.machineIdentity !== now.machineIdentity
    || snapshot.evidenceAuthorization !== now.evidenceAuthorization
    || (snapshot.projectId ?? undefined) !== (now.projectId ?? undefined)
    || (snapshot.folderId ?? undefined) !== (now.folderId ?? undefined);
}

/** Mono only for the code-like token in a locator ("Chapter 8, F30001" → the F30001). */
function locatorWithCode(locator: string) {
  const parts = locator.split(/(\b[A-Z]{1,3}\d{3,}\b)/);
  return parts.map((piece, index) => (index % 2 === 1 ? <code key={index}>{piece}</code> : piece));
}

function folderLabel(nodes: readonly ProjectNode[], folderId: string): string | undefined {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (node.id === folderId) return node.label;
    const nested = folderLabel(node.children, folderId);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The visible text of a recorded context. Names every field that differs from the CURRENT
 * context (machine, identity, evidence, project, folder) so a history line says what
 * differs, and handles a machine-less scope: "No machine · evidence … · project …".
 */
export function describeContext(state: ShellState, context: ContextSnapshot): string {
  const now = state.activeContext;
  const machine = machineName(state, context.machineId);
  const parts: string[] = [];
  if (machine) {
    parts.push(machine, `identity ${context.machineIdentity.replace("_", " ")}`);
  } else {
    parts.push("No machine");
  }
  parts.push(`evidence ${context.evidenceAuthorization.replace(/_/g, " ")}`);
  const project = context.projectId ? state.projects.find((candidate) => candidate.id === context.projectId) : undefined;
  if (context.projectId && context.projectId !== now.projectId) parts.push(`project ${project?.name ?? context.projectId}`);
  if (context.folderId && context.folderId !== now.folderId) {
    parts.push(`folder ${(project ? folderLabel(project.children, context.folderId) : undefined) ?? context.folderId}`);
  }
  return parts.join(" · ");
}

const SOURCE_KIND_LABEL = {
  oem_documentation: "OEM",
  workspace_file: "FILE",
  machine_history: "HIST",
} as const;

export const ATTACHMENT_KIND_LABEL = { photo: "IMG", pdf: "PDF", file: "FILE" } as const;

function Card({ type, label, title, children, className, extra }: {
  readonly type: InteractionPart["type"];
  readonly label: string;
  readonly title?: string;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly extra?: Record<string, string | undefined>;
}) {
  return <div className={`fl-part fl-card${className ? ` ${className}` : ""}`} data-part-type={type} {...extra}>
    <p className="fl-card__label">{label}</p>
    {title ? <p className="fl-card__title">{title}</p> : null}
    {children}
  </div>;
}

function ArtifactPart({ part, adapter }: { readonly part: Extract<InteractionPart, { type: "artifact" }>; readonly adapter: PlatformAdapter }) {
  const [outcome, setOutcome] = useState<"shared" | "cancelled" | "failed" | null>(null);
  const [busy, setBusy] = useState(false);
  const { artifact } = part;
  const share = () => {
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    adapter.shareArtifact(artifact.id)
      .then((result) => setOutcome(result), () => setOutcome("failed"))
      .finally(() => setBusy(false));
  };
  return <Card type="artifact" label={`Artifact · ${artifact.kind.replace("_", " ")}`} title={artifact.title}>
    <div className="fl-card__actions">
      <button type="button" aria-label={`Share ${artifact.title}`} aria-busy={busy} disabled={busy} onClick={share}>
        Share
      </button>
      {outcome === "failed"
        ? <span role="alert" className="fl-card__meta">Share failed. Try again.</span>
        : outcome
          ? <span role="status" className="fl-card__meta">{outcome === "shared" ? "Shared" : "Share cancelled"}</span>
          : null}
    </div>
  </Card>;
}

/** #6104 r1 F2: ticks by host tickKey + identity + offered number, for the page's lifetime. */
const rememberedTicks = new Map<string, boolean>();

/**
 * "Is this an {manufacturer} {model}?" — the confirm card for a machine MIRA
 * proposed from free text (#4120/#4175). Two buttons:
 *  - "Use its manuals" calls `hooks.onConfirmIdentity`, which sets the
 *    notebook's identity server-side; migration 104 promotes a matching
 *    candidate manual ONLY if its applicability was already verified. The
 *    card then shows the server's own outcome — never a guess.
 *  - "Not this" is a pure local dismissal (no identity write, ever); it
 *    always works, with or without a host, and only optionally tells the
 *    host via `onRejectIdentity` (telemetry, not a precondition).
 * Buttons are plain `<button>` inside `.fl-card__actions`, so the shell's
 * `.fl-shell button` rule (min 44px) applies without bespoke CSS.
 *
 * Light-review fix (PR #4195, "a stale proposal can overwrite a later
 * confirmed identity"): a persisted turn keeps the SAME proposal forever
 * (`to-interaction.ts`'s own `persistedMeta` header), so a card from BEFORE a
 * later, different confirm would otherwise still offer a live "Use its
 * manuals" — clicking it would silently rewrite the notebook back to the
 * earlier machine. Two independent layers close this:
 *  - `part.priorOutcome` (adapter-computed from the notebook's CURRENT
 *    confirmed identity, never the renderer's own guess) seeds `outcome`
 *    terminal on mount, so a stale/settled card never shows live buttons in
 *    the first place.
 *  - Even if a live confirm somehow fires anyway (a race the adapter missed),
 *    the server's own 409 `identity_already_confirmed` surfaces here as
 *    `IdentityAlreadyConfirmedError` — a distinct TERMINAL outcome
 *    ("superseded"), never the generic retryable "Could not confirm."
 */
function IdentityProposalPart({
  part,
  hooks,
}: {
  readonly part: Extract<InteractionPart, { type: "identity_proposal" }>;
  readonly hooks?: HostHooks;
}) {
  const [outcome, setOutcome] = useState<"confirmed" | "rejected" | "failed" | "superseded" | null>(
    part.priorOutcome === "confirmed" ? "confirmed" : part.priorOutcome === "superseded" ? "superseded" : null,
  );
  // The card can stay mounted while the notebook's identity changes (another
  // card in the same thread was confirmed). The seed above runs only on
  // mount, so follow a later adapter flag too; never overwrite an outcome
  // this card already reached itself.
  useEffect(() => {
    if (part.priorOutcome !== "confirmed" && part.priorOutcome !== "superseded") return;
    const next = part.priorOutcome;
    setOutcome((current) => (current === "confirmed" || current === "rejected" || current === "superseded" ? current : next));
  }, [part.priorOutcome]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ConfirmIdentityResult | null>(null);
  // Set only on a LIVE 409 refusal (see header); the adapter-seeded
  // "superseded" case above has no server message and falls back below.
  const [refusal, setRefusal] = useState<string | null>(null);
  // #6085: the offered order number starts unticked; only a ticked box is sent. #6104 r1 F2: a
  // choice belongs to one send's offer (host tickKey, identity, number), not to this component:
  // the assistant surface keeps components by position, so another send's card can take this one's
  // slot (it starts unticked), and the saved copy can land in another slot (it is still ticked).
  const choiceKey = [part.tickKey ?? "", part.manufacturer, part.model, part.offeredNumber ?? ""].join("\u0000");
  const tickMemoryKey = part.tickKey && part.offeredNumber ? choiceKey : null;
  const [tick, setTick] = useState<{ readonly choiceKey: string; readonly ticked: boolean } | null>(null);
  const numberTicked = tick?.choiceKey === choiceKey
    ? tick.ticked
    : tickMemoryKey ? rememberedTicks.get(tickMemoryKey) ?? false : false;
  const setNumberTicked = (ticked: boolean) => {
    if (tickMemoryKey) rememberedTicks.set(tickMemoryKey, ticked);
    setTick({ choiceKey, ticked });
  };
  const proposal: IdentityProposal = {
    manufacturer: part.manufacturer,
    model: part.model,
    ...(part.catalogNumber ? { catalogNumber: part.catalogNumber } : {}),
  };
  const name = `${part.manufacturer} ${part.model}`;
  // "confirmed"/"rejected"/"superseded" are terminal — the card has already
  // told the truth and stays that way. "failed" is NOT terminal (Codex F2,
  // MEDIUM): a transient network error must leave both actions in place so
  // the technician can retry (or dismiss) instead of being stuck on a dead
  // card.
  const settled = outcome === "confirmed" || outcome === "rejected" || outcome === "superseded";
  const confirm = () => {
    if (busy || settled || !hooks?.onConfirmIdentity) return;
    setBusy(true);
    hooks
      .onConfirmIdentity(part.offeredNumber && numberTicked ? { ...proposal, confirmedNumber: part.offeredNumber } : proposal)
      .then((r) => { setResult(r); setOutcome("confirmed"); })
      .catch((err) => {
        if (err instanceof IdentityAlreadyConfirmedError) {
          setRefusal(err.message);
          setOutcome("superseded");
        } else {
          setOutcome("failed");
        }
      })
      .finally(() => setBusy(false));
  };
  const reject = () => {
    if (busy || settled) return;
    hooks?.onRejectIdentity?.(proposal);
    setOutcome("rejected");
  };
  return <Card type="identity_proposal" label="Machine identity" title={`Is this a ${name}?`}>
    {!settled ? <>
      {outcome === "failed" ? <p role="alert" className="fl-card__meta">Could not confirm. Try again.</p> : null}
      {part.offeredNumber ? <label className="fl-card__meta">
        <input
          type="checkbox"
          checked={numberTicked}
          disabled={busy}
          onChange={(e) => setNumberTicked(e.currentTarget.checked)}
        />{" "}
        {part.offeredNumber} is this machine&apos;s number
      </label> : null}
      <div className="fl-card__actions">
        <button
          type="button"
          aria-busy={busy}
          disabled={busy || !hooks?.onConfirmIdentity}
          title={hooks?.onConfirmIdentity ? undefined : "Confirming isn't available on this surface yet"}
          onClick={confirm}
        >
          Use its manuals
        </button>
        <button type="button" disabled={busy} onClick={reject}>Not this</button>
      </div>
    </> : outcome === "confirmed" ? <p role="status" className="fl-card__meta">
      {result?.message ?? (result?.manualReady ? "Confirmed — its manual is ready to answer from." : "Confirmed.")}
    </p> : outcome === "superseded" ? <p role="status" className="fl-card__meta">
      {refusal ?? "A different machine is now confirmed for this notebook."}
    </p> : <p className="fl-card__meta">Not this machine.</p>}
  </Card>;
}

function VisualObservationPart({
  part,
  hooks,
}: {
  readonly part: Extract<InteractionPart, { type: "visual_observation" }>;
  readonly hooks?: HostHooks;
}) {
  const { observation } = part;
  const keptByHost = hooks?.isPhotoKept?.(observation.fileId) ?? false;
  const readPhoto = hooks?.onReviewPhoto;
  const [state, setState] = useState<"idle" | "busy" | "kept" | "failed" | "refresh_pending" | "refreshing">(
    keptByHost ? "kept" : "idle",
  );
  const [review, setReview] = useState<{ observationId: string; text: string } | null>(null);
  const [savedReviewStatus, setSavedReviewStatus] = useState<"loading" | "reviewed" | "unconfirmed" | "unavailable">(
    keptByHost ? readPhoto ? "loading" : "unavailable" : "unconfirmed",
  );
  const reviewGeneration = useRef(0);
  const reviewRequestGeneration = useRef(0);
  const [acknowledged, setAcknowledged] = useState(false);
  const failedReview = useRef<{ observationId: string; text: string } | null>(null);
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null);
  // Restore persisted trust, not the transient editor. An edit/save supersedes
  // this read so a delayed response cannot overwrite a newer technician review.
  useEffect(() => {
    const generation = ++reviewGeneration.current;
    let current = true;
    if (!keptByHost) return;
    if (!readPhoto) { setSavedReviewStatus("unavailable"); return; }
    setSavedReviewStatus("loading");
    readPhoto(observation.fileId).then(
      (reading) => {
        if (current && generation === reviewGeneration.current) {
          setSavedReviewStatus(reading.reviewed === true ? "reviewed" : "unconfirmed");
        }
      },
      () => {
        if (current && generation === reviewGeneration.current) setSavedReviewStatus("unavailable");
      },
    );
    return () => { current = false; };
  }, [keptByHost, observation.fileId, readPhoto]);
  const beginReview = () => {
    if (!hooks?.onReviewPhoto || state === "busy") return;
    // Host discovery may start a background restoration while this request is
    // active. It can invalidate saved status, never the editor's completion.
    const generation = ++reviewRequestGeneration.current;
    ++reviewGeneration.current;
    setState("busy");
    hooks.onReviewPhoto(observation.fileId).then((reading) => {
      if (generation !== reviewRequestGeneration.current) return;
      ++reviewGeneration.current;
      failedReview.current = null;
      setRecoveryMessage(null);
      setSavedReviewStatus(reading.reviewed === true ? "reviewed" : "unconfirmed");
      setReview({ observationId: reading.observationId, text: reading.text });
      setAcknowledged(false);
      setState("idle");
    }, () => {
      if (generation !== reviewRequestGeneration.current) return;
      ++reviewGeneration.current;
      setState("failed");
    });
  };
  // The host learns about sources after mount (the notebook reloads), so follow
  // it; never step back from a keep this card made itself.
  useEffect(() => {
    if (keptByHost) setState((current) =>
      current === "refresh_pending" || current === "refreshing" || current === "busy" ? current : "kept");
  }, [keptByHost]);
  const keep = async () => {
    if (!hooks?.onKeepPhoto || state === "busy" || state === "kept") return;
    if (!review && hooks.onReviewPhoto) { beginReview(); return; }
    if (review && (!acknowledged || !review.text.trim())) return;
    ++reviewGeneration.current;
    setState("busy");
    try {
      if (review && failedReview.current && hooks.onReviewPhoto) {
        const current = await hooks.onReviewPhoto(observation.fileId);
        if (current.observationId !== review.observationId) {
          // Recover only our own committed text, never rebase over a different
          // writer. The POST still enforces the exact active observation ID.
          if (!current.reviewed || current.text !== failedReview.current.text.trim()) {
            setRecoveryMessage("The saved reading changed. Your edits are still here; reopen the review to compare the latest reading before replacing it.");
            setState("failed");
            return;
          }
          setReview({ ...review, observationId: current.observationId });
          failedReview.current = null;
          setAcknowledged(false);
          setRecoveryMessage("Saved reading recovered. Your edits are still here; check them against the photo and acknowledge again before saving.");
          setState("failed");
          return;
        }
      }
      failedReview.current = review;
      setRecoveryMessage(null);
      const result = await hooks.onKeepPhoto(observation.fileId, review ? { ...review, confirmed: true } : undefined);
      // Supersede status reads that started while this save was in flight.
      ++reviewGeneration.current;
      failedReview.current = null;
      setSavedReviewStatus(review ? "reviewed" : "unconfirmed");
      setState(result === "refresh_pending" ? "refresh_pending" : "kept");
    } catch {
      setState("failed");
    }
  };
  const refresh = () => {
    if (!hooks?.onRefreshPhotoScope || state === "refreshing") return;
    setState("refreshing");
    hooks.onRefreshPhotoScope().then(
      (ok) => setState(ok ? "kept" : "refresh_pending"),
      () => setState("refresh_pending"),
    );
  };
  // The photo itself, when the host says where it lives: a thumbnail that
  // opens the full-size image in an in-app (native <dialog>) viewer. The raw file id
  // is only printed when there is no picture to show instead.
  const preview = openableUrl(observation.previewUrl);
  const reviewLabel = savedReviewStatus === "reviewed" ? "Technician-reviewed reading."
    : savedReviewStatus === "unconfirmed" ? "What MIRA read from it is still unconfirmed."
    : savedReviewStatus === "loading" ? "Checking saved review status."
    : "Review status unavailable.";
  return <Card type="visual_observation" label="IMG · Photo observation" extra={{ "data-verified": String(observation.verified), "data-file-id": observation.fileId }}>
    {preview ? <PhotoThumb className="fl-photo" src={preview} alt={`Photo captured ${observation.capturedAt}`} /> : review && hooks?.renderPhoto ? hooks.renderPhoto(observation.fileId) : null}
    <dl className="fl-card__facts">
      {preview ? null : <div><dt>File</dt><dd>{observation.fileId}</dd></div>}
      <div><dt>Captured</dt><dd>{observation.capturedAt}</dd></div>
      <div><dt>Provenance</dt><dd>{observation.provenance.replace("_", " ")}</dd></div>
      <div><dt>Verified</dt><dd>{observation.verified ? "yes" : "no"}</dd></div>
    </dl>
    {hooks?.onKeepPhoto ? review && state !== "kept" && state !== "refresh_pending" && state !== "refreshing"
      ? <div className="fl-card__facts">
        <p>Compare this reading with the original photo. Correct identifiers and mark anything you cannot verify as uncertain.</p>
        <textarea aria-label="Photo reading" rows={8} maxLength={20000} value={review.text} disabled={state === "busy"}
          onChange={(event) => { setReview({ ...review, text: event.target.value }); setAcknowledged(false); }} />
        <label><input type="checkbox" checked={acknowledged} disabled={state === "busy"} onChange={(event) => setAcknowledged(event.target.checked)} /> I checked this reading against the photo.</label>
        {state === "failed" ? <p role="alert">{recoveryMessage ?? "Could not save the reviewed reading. Your edits are still here; try again."}</p> : null}
        <button type="button" disabled={state === "busy" || !acknowledged || !review.text.trim()} onClick={keep}>Save reviewed reading</button>
        <button type="button" disabled={state === "busy"} onClick={() => { setReview(null); setAcknowledged(false); setState(state === "failed" ? "idle" : keptByHost ? "kept" : "idle"); }}>Cancel review</button>
      </div>
      : state === "kept"
      ? <p role="status" className="fl-card__meta">Kept on this machine. New conversations here can use it. {reviewLabel}</p>
      : state === "refresh_pending" || state === "refreshing"
        ? <>
          <p role="alert" className="fl-card__meta">Photo saved, but sources could not refresh. Refresh sources before asking about it. {reviewLabel}</p>
          {hooks.onRefreshPhotoScope
            ? <button type="button" disabled={state === "refreshing"} aria-busy={state === "refreshing"} onClick={refresh}>Refresh sources</button>
            : <p className="fl-card__meta">Reopen this machine to refresh its sources.</p>}
        </>
      : <>
        {state === "failed" ? <p role="alert" className="fl-card__meta">Could not keep this photo. Try again.</p> : null}
        <div className="fl-card__actions">
          <button type="button" aria-busy={state === "busy"} disabled={state === "busy"} onClick={keep}>Keep on this machine</button>
        </div>
      </> : null}
    {state === "kept" && hooks?.onReviewPhoto ? <button type="button" onClick={beginReview}>Review reading</button> : null}
  </Card>;
}

function ManualSearchStatusPart({ part }: { readonly part: Extract<InteractionPart, { type: "manual_search_status" }> }) {
  const manualUrl = !part.running && part.manualUrl?.startsWith("https://") ? openableUrl(part.manualUrl) : null;
  return <p className="fl-part fl-status" role="status" data-part-type="manual_search_status">
    {part.running
      ? `Searching ${part.manufacturer}'s documentation for ${part.model}…`
      : part.message ?? `Finished searching for the ${part.manufacturer} ${part.model} manual.`}
    {manualUrl && <> <a className="fl-manual-link" href={manualUrl} target="_blank" rel="noopener noreferrer">Open website to find the manual ↗</a></>}
  </p>;
}

export function PartRenderer({ part, turn, state, dispatch, adapter, hooks }: PartRendererProps) {
  switch (part.type) {
    case "text":
      return <div className="fl-part fl-part--text" data-part-type="text">
        {hooks?.renderText ? hooks.renderText(part.text, turn) : part.text}
      </div>;

    case "attachment": {
      const { attachment } = part;
      const preview = openableUrl(attachment.previewUrl);
      // A picture the host can show (the user's own photo): the thumbnail is
      // the attachment, as in any chat app. Otherwise the original name row.
      if (preview) return <div className="fl-part fl-attachment fl-attachment--photo" data-part-type="attachment" data-attachment-status={attachment.status}>
        <PhotoThumb className="fl-photo" src={preview} alt={attachment.name} />
      </div>;
      return <div className="fl-part fl-attachment" data-part-type="attachment" data-attachment-status={attachment.status}>
        <span className="fl-attachment__kind">{ATTACHMENT_KIND_LABEL[attachment.kind]}</span>
        <span className="fl-attachment__name">{attachment.name}</span>
        <span className="fl-attachment__status">{attachment.status}</span>
      </div>;
    }

    case "source": {
      if (!showsGroundedness("source", turn.lifecycle)) return null;
      const { source } = part;
      return <button
        type="button"
        className="fl-part fl-source"
        data-part-type="source"
        data-source-id={source.id}
        aria-pressed={state.selectedSource?.id === source.id}
        onClick={() => (hooks?.onSource ? hooks.onSource(source) : dispatch({ type: "select-source", sourceId: source.id }))}
      >
        <span className="fl-source__kind">{SOURCE_KIND_LABEL[source.kind]}</span>
        <span className="fl-source__title">{source.title}</span>
        <span className="fl-source__locator">{locatorWithCode(source.locator)}</span>
      </button>;
    }

    case "evidence_basis": {
      if (!showsGroundedness("evidence_basis", turn.lifecycle)) return null;
      const { basis } = part;
      return <span
        className={`fl-part fl-pill${basis.authorized ? " fl-pill--primary" : ""}`}
        data-part-type="evidence_basis"
        data-basis-kind={basis.kind}
        data-authorized={basis.authorized}
      >
        ● {basis.label}{basis.authorized ? " · authorized" : ""}
      </span>;
    }

    case "machine_evidence": {
      const { evidence } = part;
      const label = evidence.source === "live" ? "LIVE" : "RECORDED";
      return <Card
        type="machine_evidence"
        label={`${label} machine evidence`}
        extra={{ "data-evidence-source": evidence.source, "data-freshness": evidence.freshness }}
      >
        <dl className="fl-card__facts">
          <div><dt>Asset</dt><dd>{evidence.assetId}</dd></div>
          <div><dt>Window</dt><dd>−{evidence.preSeconds} s / +{evidence.postSeconds} s around {evidence.anchorAt}</dd></div>
          <div><dt>Rows</dt><dd>{evidence.rowCount}</dd></div>
          <div><dt>Freshness</dt><dd>{evidence.freshness}</dd></div>
          {evidence.reason ? <div><dt>Reason</dt><dd>{evidence.reason}</dd></div> : null}
        </dl>
      </Card>;
    }

    case "visual_observation":
      return <VisualObservationPart
        key={JSON.stringify([state.activeContext.tenantId, state.activeContext.projectId, state.activeContext.machineId, state.thread.id, part.observation.fileId])}
        part={part} hooks={hooks}
      />;

    case "safety_notice": {
      const { notice } = part;
      return <div className="fl-part fl-safety" role={notice.severity === "stop" ? "alert" : "note"} data-part-type="safety_notice" data-severity={notice.severity}>
        <span className="fl-safety__glyph" aria-hidden="true">⚠</span>
        <div>
          <p className="fl-safety__title">{notice.severity === "stop" ? "Stop" : "Warning"}</p>
          <p>{notice.message}</p>
        </div>
      </div>;
    }

    case "tool_call":
    case "tool_result": {
      const { tool } = part;
      return <Card
        type={part.type}
        label={part.type === "tool_call" ? "Tool call" : "Tool result"}
        title={tool.name}
        extra={{ "data-lifecycle": tool.lifecycle }}
      >
        <p className="fl-card__meta">{lifecycleLabel(tool.lifecycle)}</p>
        <p>{tool.summary}</p>
      </Card>;
    }

    case "approval_request": {
      const { approval } = part;
      return <Card type="approval_request" label="Approval" title={approval.title} extra={{ "data-approval-status": approval.status }}>
        <p>{approval.rationale}</p>
        <p className="fl-card__meta">{approval.status}</p>
      </Card>;
    }

    case "plan": {
      const { plan } = part;
      return <Card type="plan" label="Diagnostic plan" title={plan.title} extra={{ "data-plan-status": plan.status }}>
        <p>{plan.goal}</p>
        <p className="fl-card__meta">{plan.status.replace("_", " ")}</p>
      </Card>;
    }

    case "plan_step": {
      const { step } = part;
      return <div className="fl-part fl-step" data-part-type="plan_step" data-step-status={step.status}>
        <span className="fl-step__check" aria-hidden="true">{step.status === "completed" ? "✓" : ""}</span>
        <span><b>{step.title}</b> <span className="fl-card__meta">{step.status.replace("_", " ")}</span></span>
      </div>;
    }

    case "observation": {
      const { observation } = part;
      return <Card type="observation" label="Observation">
        <p>{observation.text}</p>
        <p className="fl-card__meta">{observation.recordedAt}</p>
      </Card>;
    }

    case "hypothesis": {
      const { hypothesis } = part;
      return <Card type="hypothesis" label="Hypothesis" extra={{ "data-hypothesis-status": hypothesis.status }}>
        <p>{hypothesis.statement}</p>
        <p className="fl-card__meta">{hypothesis.status}</p>
      </Card>;
    }

    case "finding": {
      const { finding } = part;
      const label = finding.status === "verified"
        ? "Verified finding"
        : finding.status === "rejected" ? "Rejected finding" : "Candidate finding";
      return <Card type="finding" label={label} extra={{ "data-finding-status": finding.status }}>
        <p>{finding.statement}</p>
      </Card>;
    }

    case "artifact":
      return <ArtifactPart part={part} adapter={adapter} />;

    case "context_change":
      // Same predicate as the turn/run lines: a change that equals the current
      // context is not news — the chip already says it.
      if (!contextDiffers(state, part.change)) return null;
      return <p className="fl-part fl-context-change" data-part-type="context_change" data-context-line="part">
        Context: {describeContext(state, part.change)}
      </p>;

    case "progress":
      return <p className="fl-part fl-progress" role="status" aria-live="polite" data-part-type="progress" data-stage={part.stage}>
        {progressLabel(part.stage)}
      </p>;

    case "status":
      return <p className="fl-part fl-status" role="status" data-part-type="status" data-lifecycle={part.status}>
        {lifecycleLabel(part.status)}
      </p>;

    case "usage":
      return <p className="fl-part fl-usage" data-part-type="usage">
        {part.usage.inputTokens} in · {part.usage.outputTokens} out tokens
      </p>;

    case "error": {
      const { error } = part;
      const onRetry = hooks?.onRetry;
      return <div className="fl-part fl-error" role="alert" data-part-type="error" data-error-code={error.code}>
        <p>{error.message}</p>
        {error.retryable && turn.lifecycle === "failed" && typeof onRetry === "function" ? <button
          type="button"
          disabled={Boolean(hooks?.busy)}
          onClick={() => onRetry(turn.id)}
        >
          Retry
        </button> : null}
      </div>;
    }

    case "followups":
      if (!showsGroundedness("followups", turn.lifecycle)) return null;
      return <ul className="fl-part fl-followups" data-part-type="followups" aria-label="Suggested follow-ups">
        {part.suggestions.map((suggestion) => <li key={suggestion}>
          <button type="button" onClick={() => dispatch({ type: "set-draft", draft: suggestion })}>{suggestion}</button>
        </li>)}
      </ul>;

    case "identity_dispute":
      return <p className="fl-part fl-identity-dispute" role="status" data-part-type="identity_dispute">
        Machine identity not confirmed for this turn: the asset claimed did not match the notebook's confirmed
        binding, so no machine history was used and nothing here is stated as machine-specific fact.
      </p>;

    case "identity_proposal":
      return <IdentityProposalPart part={part} hooks={hooks} />;

    case "manual_search_status":
      return <ManualSearchStatusPart part={part} />;

    case "unknown": {
      // NotebookTraceFrame is transport metadata, preserved on the part for
      // support. It is not an answer or a technician-facing disclosure.
      const raw = part.raw;
      if (typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "trace"
        && "turnId" in raw && typeof raw.turnId === "string"
        && "traceId" in raw && (raw.traceId === null || typeof raw.traceId === "string")) return null;
      return <details className="fl-part fl-unknown" data-part-type="unknown">
        <summary>Unrecognized part (preserved for inspection)</summary>
        <pre>{JSON.stringify(part.raw, null, 2)}</pre>
      </details>;
    }

    default:
      return assertNever(part);
  }
}
