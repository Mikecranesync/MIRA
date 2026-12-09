import type { Attachment, PlatformAdapter, ShellAction, ShellState } from "@factorylm/interaction";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type FormEvent, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { AttachmentMenu } from "./AttachmentMenu";
import { PlusIcon } from "./icons";
import { Overlay } from "./Overlay";
import { openableUrl } from "./links";
import { ATTACHMENT_KIND_LABEL, machineName, type HostHooks } from "./parts";

import { withoutStatusCode } from "./SendError";

export interface ComposerProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
  readonly adapter: PlatformAdapter;
  readonly hooks?: HostHooks;
  /** The attachment sheet is the top-most layer (FactoryLMShell decides via topLayer). */
  readonly attachmentTrapsTab?: boolean;
  /** Host content at the top of the composer (e.g. the question target), inside its sticky area. */
  readonly accessory?: ReactNode;
  /** Receives this composer's send (true when it started), so Try again can go through it (#5746 r6 F7). */
  readonly submitRef?: MutableRefObject<(() => boolean) | null>;
}

export interface ComposerKeyEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  /** 229 is the IME-composition keyCode some engines report without `isComposing`. */
  readonly keyCode: number;
}

/** Enter sends; Shift+Enter inserts a newline; Enter during IME composition is left to the editor. */
export function composerKeyAction(event: ComposerKeyEvent): "send" | "newline" | "none" {
  if (event.key !== "Enter") return "none";
  if (event.isComposing || event.keyCode === 229) return "none";
  return event.shiftKey ? "newline" : "send";
}

/** Stop takes Send's place, so the second tap of a double-tap would cancel the new answer (#5923).
 * For this long after a send, pointer clicks on Stop are ignored; 600 ms covers a 450 ms second tap.
 * Guard concept from #4924 / draft #5195. */
const STOP_POINTER_GUARD_MS = 600;

/** When the tap happened, not when its handler ran: a busy page can deliver a double-tap's second
 * tap after the interval. A stamp not between `from` and now (zero, non-finite, future, older than
 * the send) counts as now. */
function tapTime(stamp: number, from: number): number {
  const now = performance.now();
  // Some engines stamp events with epoch milliseconds.
  const at = stamp > now ? stamp - performance.timeOrigin : stamp;
  return at >= from && at <= now ? at : now;
}

const OFFLINE_LABEL = { online: "Online", offline: "Offline", syncing: "Syncing", error: "Sync error" } as const;

interface PendingAttachment {
  readonly attachment: Attachment;
  readonly threadId: string;
  readonly machineId?: string;
  readonly machineLabel: string;
}

type AdapterOperation = "photo" | "file" | "scan" | "camera";

function describeFailure(operation: AdapterOperation, error: unknown): string {
  const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
  const verb = operation === "scan" ? "Machine scan" : operation === "camera" ? "Camera capture" : operation === "photo" ? "Photo capture" : "File attachment";
  return `${verb} failed${detail}. Try again.`;
}

export function Composer({ state, dispatch, adapter, hooks, attachmentTrapsTab = true, accessory, submitRef }: ComposerProps) {
  const [pending, setPending] = useState<readonly PendingAttachment[]>([]);
  const [busy, setBusy] = useState<AdapterOperation | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // Attachments still in the composer when it goes away (navigation, a host
  // swapping the shell) can never be sent or removed: release their bytes and
  // previews. A sent attachment has already left `pending`, so its preview —
  // which the host's outgoing message may still show — is not touched.
  const pendingRef = useRef(pending);
  const submitting = useRef(false);
  // One per submission. It follows the host's `busyOperationId`, across a thread change, once there
  // is one. Until then it holds to `threadId`, the thread Stop first appears on (not the one sent
  // from: a host may open the new conversation's thread as part of the send).
  const stopGuard = useRef<{ readonly from: number; readonly until: number; threadId?: string; operationId?: string } | null>(null);
  useLayoutEffect(() => {
    const guard = stopGuard.current;
    const operationId = hooks?.busyOperationId;
    if (!hooks?.busy) stopGuard.current = null;
    else if (!guard) return;
    else if (guard.operationId !== undefined) {
      if (operationId !== guard.operationId) stopGuard.current = null;
    } else {
      guard.threadId ??= state.thread.id;
      if (operationId === undefined) return;
      if (guard.threadId === state.thread.id) guard.operationId = operationId;
      else stopGuard.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a thread switch alone must not re-bind
  }, [hooks?.busy, hooks?.busyOperationId]);
  const composerThread = useRef(state.thread.id);
  const composerDraft = useRef(state.draft);
  useLayoutEffect(() => {
    composerThread.current = state.thread.id;
    composerDraft.current = state.draft;
  }, [state.thread.id, state.draft]);
  // Publish the composer's real height on the shell (#4620): it grows with the
  // sync banner, send errors, pending attachments and the safe-area inset, and a
  // followed sent turn must stop above it, not under it.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = formRef.current;
    const shell = form?.closest<HTMLElement>(".fl-shell");
    if (!form || !shell || typeof ResizeObserver === "undefined") return;
    // Measure the whole sticky dock when there is one (#5572): a send error
    // pinned above the form covers the conversation just like the form does.
    const box = form.closest<HTMLElement>(".fl-shell__dock") ?? form;
    const publish = () => shell.style.setProperty("--fl-composer-block-size", `${Math.ceil(box.getBoundingClientRect().height)}px`);
    const observer = new ResizeObserver(publish);
    observer.observe(box);
    publish();
    return () => { observer.disconnect(); shell.style.removeProperty("--fl-composer-block-size"); };
  }, []);
  // #4695: a server-rendered page shows this field before the app has started,
  // and a technician on a slow link starts typing into it. React keeps that text
  // through hydration but the state does not know it, so the next render of the
  // controlled field writes the state's draft back and the first words vanish
  // ("How do I clear…" was sent as "do I clear…"). Adopt whatever the field
  // already holds when it mounts. A client-only mount starts empty, so this is
  // a no-op there.
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const draftAtMount = useRef(state.draft);
  // Mount only: after mount the field and the state move together through onChange.
  useLayoutEffect(() => {
    const typed = fieldRef.current?.value ?? "";
    if (typed && typed !== draftAtMount.current) dispatch({ type: "set-draft", draft: typed });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately once, at mount (#4695)
  }, []);
  const onPendingAttachmentThreads = hooks?.onPendingAttachmentThreads;
  useEffect(() => () => onPendingAttachmentThreads?.(new Set()), [onPendingAttachmentThreads]);
  const updatePending = (next: typeof pending, editedThreadId?: string) => {
    pendingRef.current = next;
    setPending(next);
    onPendingAttachmentThreads?.(new Set(next.map((item) => item.threadId)), editedThreadId);
  };
  useEffect(() => () => {
    for (const item of pendingRef.current) adapter.release?.(item.attachment.id);
  }, [adapter]);
  // Previews that failed to decode (e.g. HEIC in Chrome) fall back to the name.
  const [brokenPreviews, setBrokenPreviews] = useState<ReadonlySet<string>>(() => new Set());
  const machine = machineName(state, state.activeContext.machineId);
  const native = state.profile.nativeDevice;

  // Pending attachments belong to the thread they were captured in; a loaded
  // thread never inherits another thread's pending evidence.
  const visiblePending = pending.filter((item) => item.threadId === state.thread.id);
  // A photo with no typed question is a real technician action ("what is
  // this?"), so an attachment alone may send. Without this the composer is a
  // dead end: the chip sits there and Send stays disabled forever. Gated on a
  // real host -- the fixture shell has no attachment pipeline to send into.
  const canSend = state.draft.trim().length > 0 || (visiblePending.length > 0 && Boolean(hooks?.onSend));

  const closeMenu = () => dispatch({ type: "set-attachment-menu-visible", visible: false });

  const run = <T,>(operation: AdapterOperation, call: () => Promise<T>, onResult: (value: T) => void) => {
    if (busy || submitting.current) return;
    closeMenu();
    setBusy(operation);
    setFailure(null);
    call().then(onResult, (error: unknown) => setFailure(describeFailure(operation, error)))
      .finally(() => setBusy(null));
  };

  const attach = (operation: "photo" | "file" | "camera", pick: () => Promise<Attachment | null>) => {
    const captured = {
      threadId: state.thread.id,
      machineId: state.activeContext.machineId,
      machineLabel: machine ?? "no machine",
    };
    run(operation, pick, (attachment) => {
      if (attachment) updatePending([...pendingRef.current, { attachment, ...captured }], captured.threadId);
    });
  };

  // Paste and drop take the same path as the picker, through the host's own
  // intake; a host without `adoptFiles` (mobile today) keeps the old behaviour.
  const adopt = (files: readonly File[]) => {
    if (!adapter.adoptFiles || files.length === 0 || state.profile.publicDemo) return false;
    const accepted = adapter.adoptFiles(files);
    const captured = { threadId: state.thread.id, machineId: state.activeContext.machineId, machineLabel: machine ?? "no machine" };
    if (accepted.length > 0) {
      updatePending([...pendingRef.current, ...accepted.map((attachment) => ({ attachment, ...captured }))], captured.threadId);
    }
    setFailure(accepted.length < files.length ? "That file type can't be attached. Attach a photo, PDF, or text file." : null);
    return true;
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    // Text paste is untouched; only a paste that carries files is taken over.
    if (files.length > 0 && adopt(files)) event.preventDefault();
  };
  const dragHasFiles = (event: DragEvent<HTMLFormElement>) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const onDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!adapter.adoptFiles || !dragHasFiles(event)) return;
    event.preventDefault();
    if (!dragOver) setDragOver(true);
  };
  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    setDragOver(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0 && adopt(files)) event.preventDefault();
  };

  const scan = () => run("scan", adapter.scanMachine, (machineId) => {
    if (machineId) dispatch({ type: "select-machine", machineId });
  });

  const send = (): boolean => {
    if (!canSend || hooks?.busy || submitting.current) return false;
    const submittedDraft = state.draft;
    const text = submittedDraft.trim();
    const submittedThread = state.thread.id;
    const sendToHost = hooks?.onComposerSend ?? hooks?.onSend;
    if (!sendToHost) {
      dispatch({ type: "mock-send" });
      dispatch({ type: "set-send-error", error: null });
      return true;
    }

    const sent = visiblePending;
    const accepted = () => {
      if (sent.length) {
        const handed = new Set(sent.map(item => item.attachment.id));
        // The ref also keeps an unmount in this tick from releasing bytes
        // that now belong to the host's outgoing message.
        updatePending(pendingRef.current.filter(item => !handed.has(item.attachment.id)));
      }
      if (composerThread.current !== submittedThread) return;
      if (composerDraft.current === submittedDraft) dispatch({ type: "set-draft", draft: "" });
      dispatch({ type: "set-send-error", error: null });
    };
    const rejected = (error: unknown) => {
      stopGuard.current = null;
      if (composerThread.current !== submittedThread) return;
      const message = error instanceof Error ? withoutStatusCode(error.message).trim() : "";
      dispatch({ type: "set-send-error", error: message || "Couldn't reach MIRA. Your message is saved." });
    };
    // Armed before the host is called: it may show Stop before its send returns.
    const armedAt = performance.now();
    stopGuard.current = { from: armedAt, until: armedAt + STOP_POINTER_GUARD_MS };
    try {
      const attachments = sent.map(item => item.attachment);
      const ready = hooks?.onComposerSend
        ? hooks.onComposerSend(text, attachments)
        : void sendToHost(text, attachments);
      if (ready) {
        submitting.current = true;
        void ready.then(accepted, rejected).finally(() => { submitting.current = false; });
      } else {
        accepted();
      }
    } catch (error) {
      rejected(error);
    }
    return true;
  };
  // #5746 r6 F7: the shell's Try again sends through this, the same path as Send.
  useEffect(() => {
    if (!submitRef) return;
    submitRef.current = send;
    return () => { if (submitRef.current === send) submitRef.current = null; };
  });

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    send();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = composerKeyAction({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
    });
    if (action !== "send") return;
    event.preventDefault();
    send();
  };

  return <form
    ref={formRef}
    className="fl-composer"
    aria-label="Composer"
    data-menu-open={state.attachmentMenuVisible}
    data-drag-over={dragOver || undefined}
    onSubmit={onSubmit}
    onDragOver={onDragOver}
    onDragLeave={() => setDragOver(false)}
    onDrop={onDrop}
  >
    {accessory}
    {state.offline.state !== "online" ? <p className="fl-composer__sync" role="status" aria-label="Sync status" aria-live="polite" aria-atomic="true" data-sync-state={state.offline.state}>
      {OFFLINE_LABEL[state.offline.state]} · {state.offline.pendingChanges} pending
      {state.offline.detail ? ` · ${state.offline.detail}` : ""}
    </p> : null}

    {failure ? <p className="fl-composer__failure" role="alert" aria-label="Attachment error">{failure}</p> : null}

    {visiblePending.length > 0 ? <ul className="fl-composer__pending" aria-label="Pending attachments">
      {visiblePending.map((item) => <li
        key={item.attachment.id}
        data-captured-machine-id={item.machineId ?? ""}
        data-context-mismatch={item.machineId !== state.activeContext.machineId}
      >
        {/* One element, not bare text nodes: the row is a flex container, and
            each loose text node would become its own flex item and stack. */}
        {(() => {
          const preview = brokenPreviews.has(item.attachment.id) ? null : openableUrl(item.attachment.previewUrl);
          return preview
            ? <img
              className="fl-composer__pending-thumb"
              src={preview}
              alt=""
              onError={() => setBrokenPreviews((current) => new Set(current).add(item.attachment.id))}
            />
            : <span className="fl-composer__pending-badge" aria-hidden="true">{ATTACHMENT_KIND_LABEL[item.attachment.kind]}</span>;
        })()}
        <span className="fl-composer__pending-label">
          <span className="fl-composer__pending-name">{item.attachment.name}</span>
          {item.machineId ? ` · captured for ${item.machineLabel}` : ""}
          {item.machineId !== state.activeContext.machineId ? " · not the active machine" : ""}
          {/* A real host sends what it is handed; only the fixture-only shell
              must admit that nothing leaves. Saying "not sent in this lab" on a
              device would be the shell lying about the host's behaviour. */}
          {hooks?.onSend ? "" : " · pending · not sent in this lab"}
        </span>
        {/* Attaching is a two-step commit — pick, then send — so the technician
            must be able to back out of the pick. Without this the wrong photo
            is unrecoverable short of reloading the thread. Removing only drops
            it from the composer; nothing was uploaded yet (upload happens on
            send), so there is no server-side state to undo. */}
        <button
          type="button"
          className="fl-composer__pending-remove"
          aria-label={`Remove ${item.attachment.name}`}
          disabled={hooks?.busy && submitting.current}
          onClick={() => {
            adapter.release?.(item.attachment.id);
            updatePending(pendingRef.current.filter((p) => p.attachment.id !== item.attachment.id), item.threadId);
          }}
        >×</button>
      </li>)}
    </ul> : null}

    <Overlay layer="attachment-menu" active={state.attachmentMenuVisible} modal trapsTab={attachmentTrapsTab}>
      {state.attachmentMenuVisible && state.profile.publicDemo ? <div
        className="fl-attachment-menu"
        role="dialog"
        aria-modal="true"
        aria-label="Attachment menu"
        data-demo-conversion="true"
      >
        {/* The public demo carries no uploads and no machine scan: a visitor's
            own file would be private tenant data, and a scan would fabricate a
            machine context nobody confirmed. The control still OPENS -- it
            converts instead of vanishing, so the visitor learns the product
            does this, just not anonymously. */}
        <p className="fl-attachment-menu__demo">
          Attachments and machine scans need a workspace of your own, so the file
          and the machine belong to you.
        </p>
        {typeof hooks?.onConvert === "function"
          ? <button
            type="button"
            className="fl-attachment-menu__item"
            data-intent="try-your-equipment"
            onClick={() => { hooks.onConvert?.("try-your-equipment"); closeMenu(); }}
          >Try with your equipment</button>
          : <p className="fl-attachment-menu__demo-hint">Sign-in is not wired up in this preview.</p>}
        <button type="button" className="fl-attachment-menu__close" aria-label="Close attachment menu" onClick={closeMenu}>Close</button>
      </div> : null}
      {state.attachmentMenuVisible && !state.profile.publicDemo ? <AttachmentMenu
        native={native}
        busy={busy !== null}
        onPhoto={() => attach("photo", adapter.attachPhoto)}
        onFile={() => attach("file", adapter.attachFile)}
        onCamera={() => attach("camera", adapter.attachCamera)}
        onScan={scan}
        onClose={() => dispatch({ type: "set-attachment-menu-visible", visible: false })}
      /> : null}
    </Overlay>

    <div className="fl-composer__row">
      <button
        type="button"
        className="fl-composer__icon"
        aria-label="Add attachment"
        aria-expanded={state.attachmentMenuVisible}
        aria-busy={busy !== null}
        onClick={() => dispatch({ type: "set-attachment-menu-visible", visible: !state.attachmentMenuVisible })}
      >
        <PlusIcon className="fl-composer__attach-glyph" /><span className="fl-composer__label">Attach</span>
      </button>
      <textarea
        ref={fieldRef}
        aria-label="Ask MIRA"
        // The prototype's full prompt on web; at phone width it wrapped to three lines
        // beside four controls, so the mobile profile keeps the short form.
        placeholder={state.profile.kind === "mobile" ? "Ask MIRA" : (machine ? "Ask MIRA about this machine…" : "Ask MIRA…")}
        rows={1}
        value={state.draft}
        onChange={(event) => dispatch({ type: "set-draft", draft: event.currentTarget.value })}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      {/* #5746 r7: separate elements (keys). One reused button became the submit button inside
          Stop's own click, and the browser's default click action then sent the draft again. */}
      {hooks?.busy && hooks.onStop
        ? <button key="stop" type="button" className="fl-composer__send" aria-label="Stop" onClick={(event) => {
            // A synchronous abort can render the Send control before the
            // browser finishes processing this click.
            event.preventDefault();
            // Some touch clicks reach the handler with detail 0. A pointer
            // type distinguishes those taps from keyboard/assistive activation.
            const pointerClick = event.detail !== 0 ||
              ("pointerType" in event.nativeEvent && Boolean(event.nativeEvent.pointerType));
            const guard = stopGuard.current;
            if (pointerClick && guard && tapTime(event.nativeEvent.timeStamp, guard.from) < guard.until
              && (guard.operationId !== undefined || guard.threadId === state.thread.id)) return;
            stopGuard.current = null;
            hooks.onStop?.();
          }}><span aria-hidden="true">■</span><span className="fl-composer__label">Stop</span></button>
        : <button key="send" type="submit" className="fl-composer__send" aria-label="Send" disabled={!canSend || Boolean(hooks?.busy)}><span aria-hidden="true">↑</span><span className="fl-composer__label">Send</span></button>}
    </div>
  </form>;
}
