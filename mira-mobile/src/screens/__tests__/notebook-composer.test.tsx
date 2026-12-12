// @vitest-environment jsdom
// NotebookScreen chat panel: STRM-1 (paints per update), STRM-2 (Stop keeps
// partial text, no citations / follow-ups), CMPS-1 (textarea + Enter sends),
// CMPS-2 (failure keeps the question; Retry re-sends the identical body).
//
// Run: cd mira-mobile && bunx vitest run src/screens/__tests__/notebook-composer

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The unified shell (used by the #3896 test) observes its layout; jsdom has no
// ResizeObserver, so stub it the way tests/unified-root.test.tsx does.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub;
if (!("scrollTo" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollTo", { value: () => {}, writable: true });
}
if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: () => {}, writable: true });
}
import { cleanup, fireEvent, render, screen, act, within } from "@testing-library/react";

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, convertFileSrc: (p: string) => p },
  CapacitorHttp: { request: vi.fn() },
  registerPlugin: () => ({}),
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    // These suites pin the CLASSIC chat surface, which still ships behind
    // More → "Chat style". ChatV2 is the default, so the preference is
    // returned explicitly here rather than relied upon — the ChatV2 contracts
    // are pinned separately in src/screens/__tests__/chat-v2.test.tsx and
    // src/chat-adapter/__tests__/.
    get: vi.fn(async ({ key }: { key: string }) =>
      key === "flm.chatui.v1" ? { value: "legacy" } : { value: null },
    ),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
}));

const { askNotebook, getNotebookDetail } = vi.hoisted(() => ({
  askNotebook: vi.fn(),
  getNotebookDetail: vi.fn(),
}));

vi.mock("../../api/resources", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/resources")>();
  return { ...real, askNotebook, getNotebookDetail };
});

import { NotebookScreen } from "../NotebookScreen";
import type { ChatTurn } from "../../lib/sse";

const detail = () => ({
  notebook: { id: "nb1", displayName: "CV-101", manufacturer: null, model: null },
  sources: [],
  turns: [],
});

function mount() {
  const backRef = { current: null as (() => boolean) | null };
  return render(<NotebookScreen id="nb1" backRef={backRef} onExit={() => {}} />);
}

async function composer() {
  return (await screen.findByRole("textbox", { name: "Ask a question" })) as HTMLTextAreaElement;
}

type AskOpts = { signal?: AbortSignal; onUpdate?: (t: ChatTurn) => void; history?: unknown; mode?: string };

beforeEach(() => {
  askNotebook.mockReset();
  getNotebookDetail.mockReset();
  getNotebookDetail.mockResolvedValue(detail());
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

describe("NotebookScreen composer", () => {
  it("is a textarea; Enter sends, Shift+Enter and composing Enter do not", async () => {
    askNotebook.mockResolvedValue({ answer: "ok", citations: [], status: "answered" });
    mount();
    const ta = await composer();
    expect(ta.tagName).toBe("TEXTAREA");
    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    fireEvent.change(ta, { target: { value: "why did it trip" } });
    fireEvent.keyDown(ta, { key: "Enter", shiftKey: true });
    expect(askNotebook).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229 });
    expect(askNotebook).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(askNotebook).toHaveBeenCalledTimes(1);
    expect(askNotebook.mock.calls[0][1]).toBe("why did it trip");
    await screen.findByText("ok");
  });

  it("CMPS-2: a failed send keeps the question in the composer; Retry re-sends the identical body", async () => {
    askNotebook.mockRejectedValueOnce(new Error("502"));
    askNotebook.mockResolvedValueOnce({ answer: "second time", citations: [], status: "answered" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "what is P06.01" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect((await composer()).value).toBe("what is P06.01");

    fireEvent.click(retry);
    await screen.findByText("second time");
    expect(askNotebook).toHaveBeenCalledTimes(2);
    const [a, b] = askNotebook.mock.calls as [unknown[], unknown[]];
    expect(b[0]).toBe(a[0]);
    expect(b[1]).toBe(a[1]);
    expect(b[2]).toEqual(a[2]);
    const oa = a[3] as AskOpts;
    const ob = b[3] as AskOpts;
    expect(ob.mode).toEqual(oa.mode);
    expect(ob.history).toEqual(oa.history);
    expect(JSON.stringify({ m: ob.mode, h: ob.history })).toBe(JSON.stringify({ m: oa.mode, h: oa.history }));
  });

  it("STRM-1: each onUpdate paints; STRM-2: Stop keeps partial text, marks Stopped, no chips/follow-ups", async () => {
    let opts!: AskOpts;
    askNotebook.mockImplementation((_id: string, _q: string, _s: string[], o: AskOpts) => {
      opts = o;
      return new Promise<ChatTurn>((_res, rej) => {
        o.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")));
      });
    });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "explain F004" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("button", { name: "Stop generating" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    act(() => opts.onUpdate?.({ answer: "F004 is ", citations: [], status: "" }));
    expect(screen.getByText("F004 is")).toBeTruthy();
    act(() =>
      opts.onUpdate?.({
        answer: "F004 is an under-voltage",
        citations: [{ citationId: "1", sourceTitle: "x" }],
        status: "",
        followups: ["should not show"],
      }),
    );
    expect(screen.getByText("F004 is an under-voltage")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    await screen.findByText("Stopped");
    expect(screen.getByText("F004 is an under-voltage")).toBeTruthy();
    expect(screen.queryByText("should not show")).toBeNull();
    expect(screen.queryByText(/1 · x/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Citation 1" })).toBeNull();
    // Composer is back to Send and the stopped question is NOT restored (it was not a failure).
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect((await composer()).value).toBe("");

    // The stopped turn is NOT an answer: the next send carries no memory of it.
    askNotebook.mockResolvedValueOnce({ answer: "next", citations: [], status: "answered" });
    fireEvent.change(await composer(), { target: { value: "next question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("next");
    const nextOpts = askNotebook.mock.calls.at(-1)?.[3] as AskOpts;
    expect(JSON.stringify(nextOpts.history ?? [])).not.toContain("under-voltage");
    expect(JSON.stringify(nextOpts.history ?? [])).not.toContain("explain F004");
  });

  it("STRM-2 reload: a persisted error+partial turn renders the partial with Stopped, no chips/basis, and is excluded from history", async () => {
    getNotebookDetail.mockResolvedValue({
      ...detail(),
      turns: [
        {
          id: "t1",
          question: "explain F004",
          answerStatus: "error",
          answerText: "F004 is an under-voltage",
          evidence: [{ citationId: "1", sourceTitle: "ghost", page: 3, docId: "d", fileId: "f" }],
          basis: "general_reasoning",
        },
        { id: "t2", question: "later q", answerStatus: "answered", answerText: "later a", evidence: [] },
      ],
    });
    askNotebook.mockResolvedValueOnce({ answer: "next", citations: [], status: "answered" });
    mount();
    await screen.findByText("Stopped");
    expect(screen.getByText("F004 is an under-voltage")).toBeTruthy();
    expect(screen.queryByText(/1 · ghost/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Citation 1" })).toBeNull();
    expect(screen.queryByText(/General guidance/)).toBeNull();
    expect(screen.queryByText(/Something went wrong/)).toBeNull();

    fireEvent.change(await composer(), { target: { value: "next question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("next");
    const h = JSON.stringify((askNotebook.mock.calls.at(-1)?.[3] as AskOpts).history ?? []);
    expect(h).not.toContain("under-voltage");
    expect(h).not.toContain("explain F004");
    expect(h).toContain("later q");
    expect(h).toContain("later a");
  });

  it("STRM-2 reload: a persisted error+null turn renders the existing error copy, never Stopped", async () => {
    getNotebookDetail.mockResolvedValue({
      ...detail(),
      turns: [{ id: "t1", question: "what tripped?", answerStatus: "error", answerText: null, evidence: [] }],
    });
    mount();
    await screen.findByText("Something went wrong answering that — try again.");
    expect(screen.queryByText("Stopped")).toBeNull();
  });

  it("#3862: no asset + a confirmed source → GROUNDED (scope:[docIds], no mode) — the manual an unbound project uploaded is never ignored", async () => {
    // #3745 forced every unbound notebook into general mode with an empty scope,
    // so a project created from the New-project form could never cite the manual
    // it had just been given (reproduced on prod 2026-09-19, #3862).
    getNotebookDetail.mockResolvedValue({
      notebook: { id: "nb1", displayName: "RA-CELL-001", manufacturer: null, model: null, asset: null },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    askNotebook.mockResolvedValue({
      answer: "AT-10: the arm reports a fault or loses Ready; the PLC stops the sequence [1].",
      citations: [{ citationId: "1", sourceTitle: "Manual.pdf", docId: "d1" }],
      status: "answered",
    });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "What is the pass criterion for the brownout test?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/the PLC stops the sequence/);
    expect(askNotebook).toHaveBeenCalledTimes(1);
    expect(askNotebook.mock.calls[0][2]).toEqual(["d1"]);
    expect((askNotebook.mock.calls[0][3] as AskOpts).mode).toBeUndefined();
  });

  it("#3862/#3742: no asset + a confirmed source + a GENERAL question → grounded first, then ONE general re-ask on insufficient_evidence under a fresh clientRequestId — the general answer is what renders", async () => {
    getNotebookDetail.mockResolvedValue({
      notebook: { id: "nb1", displayName: "RA-CELL-001", manufacturer: null, model: null, asset: null },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    askNotebook
      .mockResolvedValueOnce({ answer: "", citations: [], status: "insufficient_evidence" })
      .mockResolvedValueOnce({ answer: "A VFD is a Variable Frequency Drive", citations: [], status: "answered", basis: "general_reasoning" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "What is a VFD?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("A VFD is a Variable Frequency Drive");
    expect(askNotebook).toHaveBeenCalledTimes(2);
    const [first, second] = askNotebook.mock.calls as [unknown[], unknown[]];
    expect(first[2]).toEqual(["d1"]);
    expect((first[3] as AskOpts).mode).toBeUndefined();
    expect(second[2]).toEqual([]);
    expect((second[3] as AskOpts).mode).toBe("general");
    const id1 = (first[3] as { clientRequestId?: string }).clientRequestId;
    const id2 = (second[3] as { clientRequestId?: string }).clientRequestId;
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id2).not.toBe(id1);
    // The sources-miss copy is not what the technician sees for a general question.
    expect(screen.queryByText(/couldn't find anything about that in your sources/)).toBeNull();
  });

  it("#3862 opposite direction: asset + source + insufficient_evidence → exactly ONE call, the abstention renders (a bound machine never gets a General answer)", async () => {
    getNotebookDetail.mockResolvedValue({
      notebook: { id: "nb1", displayName: "CV-101", manufacturer: "Acme", model: "Conveyor", asset: { entityId: "e1" } },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    askNotebook.mockResolvedValue({ answer: "", citations: [], status: "insufficient_evidence" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "What is a VFD?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/couldn't find anything about that in your sources/);
    expect(askNotebook).toHaveBeenCalledTimes(1);
    expect(askNotebook.mock.calls[0][2]).toEqual(["d1"]);
    expect((askNotebook.mock.calls[0][3] as AskOpts).mode).toBeUndefined();
  });

  it("#3862: a Retry replays the identical grounded body — it never triggers the general re-ask", async () => {
    getNotebookDetail.mockResolvedValue({
      notebook: { id: "nb1", displayName: "RA-CELL-001", manufacturer: null, model: null, asset: null },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    // First send: the grounded ask fails at transport (retryable). Retry: the
    // replayed grounded body comes back insufficient_evidence — and must NOT
    // fan out into a general re-ask, because Retry re-sends the identical body.
    askNotebook
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ answer: "", citations: [], status: "insufficient_evidence" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "What is a VFD?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const retry = await screen.findByRole("button", { name: /retry/i });
    fireEvent.click(retry);
    await screen.findByText(/couldn't find anything about that in your sources/);
    expect(askNotebook).toHaveBeenCalledTimes(2);
    const [first, second] = askNotebook.mock.calls as [unknown[], unknown[]];
    expect((second[3] as { clientRequestId?: string }).clientRequestId).toBe((first[3] as { clientRequestId?: string }).clientRequestId);
    expect((second[3] as AskOpts).mode).toBeUndefined();
  });

  it("#3742: asset + sources enabled → mode:undefined, scope:[docIds] (grounded)", async () => {
    // When a machine IS selected (notebook.asset exists) AND sources are enabled,
    // mode should be omitted (undefined) and scope should contain the enabled docIds.
    getNotebookDetail.mockResolvedValue({
      notebook: {
        id: "nb1",
        displayName: "CV-101",
        manufacturer: "Acme",
        model: "Conveyor",
        asset: { entityId: "e1" },
      },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    askNotebook.mockResolvedValue({
      answer: "Check the belt tension",
      citations: [{ citationId: "1", sourceTitle: "Manual.pdf", docId: "d1" }],
      status: "answered",
    });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "How do I maintain the belt?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Check the belt tension");
    expect(askNotebook).toHaveBeenCalledTimes(1);
    const opts = askNotebook.mock.calls[0][3] as AskOpts;
    expect(opts.mode).toBeUndefined();
    const scopeArg = askNotebook.mock.calls[0][2] as string[];
    expect(scopeArg).toEqual(["d1"]);
  });

  it("#3742: no asset + no sources → mode:general, scope:[] (general)", async () => {
    // When NO machine and NO sources, mode should be "general" and scope empty.
    getNotebookDetail.mockResolvedValue({
      notebook: { id: "nb1", displayName: "Empty", manufacturer: null, model: null, asset: null },
      sources: [],
      turns: [],
    });
    askNotebook.mockResolvedValue({ answer: "General answer", citations: [], status: "answered" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "Help me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("General answer");
    expect(askNotebook).toHaveBeenCalledTimes(1);
    const opts = askNotebook.mock.calls[0][3] as AskOpts;
    expect(opts.mode).toBe("general");
    const scopeArg = askNotebook.mock.calls[0][2] as string[];
    expect(scopeArg).toEqual([]);
  });

  it("#3742: asset exists + no sources → mode:general, scope:[] (general)", async () => {
    // When a machine IS selected but NO sources are enabled, mode should be "general".
    getNotebookDetail.mockResolvedValue({
      notebook: {
        id: "nb1",
        displayName: "CV-101",
        manufacturer: "Acme",
        model: "Conveyor",
        asset: { entityId: "e1" },
      },
      sources: [
        { docId: "d1", filename: "Manual.pdf", enabledByDefault: false, status: "ok", matchState: "user_confirmed" },
      ],
      turns: [],
    });
    askNotebook.mockResolvedValue({ answer: "General answer", citations: [], status: "answered" });
    mount();
    const ta = await composer();
    fireEvent.change(ta, { target: { value: "What is torque?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("General answer");
    expect(askNotebook).toHaveBeenCalledTimes(1);
    const opts = askNotebook.mock.calls[0][3] as AskOpts;
    expect(opts.mode).toBe("general");
    const scopeArg = askNotebook.mock.calls[0][2] as string[];
    expect(scopeArg).toEqual([]);
  });

  // Unified-only cutover: the detail-load error boundary is reachable in the
  // unified shell (e.g. offline), where "Notebooks" is a retired tab — onExit
  // lands on the composer home. It must not surface classic vocabulary.
  it("detail-error boundary says '← Back' in the unified (chromeless) shell, not '← Notebooks'", async () => {
    getNotebookDetail.mockReset();
    getNotebookDetail.mockRejectedValue(new Error("offline"));
    const backRef = { current: null as (() => boolean) | null };
    render(<NotebookScreen id="nb1" backRef={backRef} onExit={() => {}} chromeless />);
    expect(await screen.findByRole("button", { name: "← Back" })).toBeTruthy();
    expect(screen.queryByText("← Notebooks")).toBeNull();
  });

  // #3896: inside a conversation the shell's drawer showed "New project" as
  // disabled ("Not available in this workspace yet.") because this screen never
  // forwarded the root's hook. Only HOME could create a project.
  it("unified shell: drawer New project calls the root's onCreateProject (#3896)", async () => {
    getNotebookDetail.mockReset();
    getNotebookDetail.mockResolvedValue(detail());
    const onCreateProject = vi.fn();
    const backRef = { current: null as (() => boolean) | null };
    render(
      <NotebookScreen
        id="nb1"
        backRef={backRef}
        onExit={() => {}}
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
        onCreateProject={onCreateProject}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open navigation" }));
    const newProject = screen.getAllByRole("button", { name: "New project" })[0] as HTMLButtonElement;
    expect(newProject.disabled).toBe(false);
    fireEvent.click(newProject);
    expect(onCreateProject).toHaveBeenCalledTimes(1);
  });

  it("opens Sensor, the cited Studio generator, and Shift Passdown from the native notebook bar", async () => {
    getNotebookDetail.mockResolvedValue({
      ...detail(),
      sources: [{ docId: "oem-doc", status: "materialized", enabledByDefault: true, matchState: "verified" }],
      turns: [{ id: "turn-1", question: "The drive trips on startup", answerStatus: "answered", answerText: "Check the fault history." }],
    });
    askNotebook.mockResolvedValue({
      answer: "| Spec | Value |\n| --- | --- |\n| GS10 model | GS11N [1] |",
      citations: [{ citationId: "1", sourceTitle: "GS10 manual", page: 139 }],
      status: "answered",
    });
    render(
      <NotebookScreen
        id="nb1"
        threadId="thread-one"
        backRef={{ current: null }}
        onExit={() => {}}
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
      />,
    );

    const bar = within(await screen.findByRole("banner"));
    fireEvent.click(bar.getByRole("button", { name: "Sensor" }));
    const sensor = screen.getByRole("dialog", { name: "Sensor" });
    expect(within(sensor).getByRole("button", { name: /^LOOK/ })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.click(bar.getByRole("button", { name: "Studio" }));
    const studio = screen.getByRole("dialog", { name: "Studio" });
    fireEvent.click(within(studio).getByRole("button", { name: /Spec & parts table/ }));
    const table = await within(studio).findByRole("table");
    expect(within(table).getByRole("cell", { name: /GS11N/ })).toBeTruthy();
    expect(within(studio).getByRole("button", { name: /1 · GS10 manual/ })).toBeTruthy();
    expect(askNotebook).toHaveBeenCalledOnce();
    expect(askNotebook).toHaveBeenCalledWith("nb1", expect.stringContaining("citing each row"), ["oem-doc"], { mode: "studio" });
    fireEvent.click(within(studio).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Studio" })).toBeNull();

    fireEvent.click(bar.getByRole("button", { name: "Shift Passdown" }));
    const passdown = screen.getByRole("dialog", { name: "Approve shift passdown" });
    expect(within(passdown).getByRole("textbox", { name: /Problem \/ symptom/ })).toHaveProperty("value", "The drive trips on startup");
    expect(within(passdown).getByRole("button", { name: "Approve & save passdown" })).toHaveProperty("disabled", true);
    fireEvent.click(within(passdown).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Approve shift passdown" })).toBeNull();
  });

  it("B13 R2 F1: classic NotebookScreen retains original div Studio tiles and { threadId } while unified uses CanonicalStudioPanel", async () => {
    getNotebookDetail.mockResolvedValue({
      ...detail(),
      sources: [{ docId: "oem-doc", status: "materialized", enabledByDefault: true, matchState: "verified" }],
      turns: [],
    });
    askNotebook.mockResolvedValue({
      answer: "| Spec | Value |\n| --- | --- |\n| Torque | 12 Nm [1] |",
      citations: [{ citationId: "1", sourceTitle: "GS10 manual", page: 44 }],
      status: "answered",
    });

    // 1. Classic NotebookScreen: original <div> tiles + { threadId } request wiring.
    const classic = render(
      <NotebookScreen
        id="nb1"
        threadId="thread-one"
        backRef={{ current: null }}
        onExit={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    fireEvent.click(screen.getByRole("button", { name: /Studio/ }));
    expect(screen.queryByRole("button", { name: /Spec & parts table/ })).toBeNull();
    const classicTileTitle = screen.getByText("Spec & parts table");
    expect(classicTileTitle.closest("button")).toBeNull();
    fireEvent.click(classicTileTitle);
    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getByText(/grounded in your sources/)).toBeTruthy();
    expect(askNotebook).toHaveBeenLastCalledWith("nb1", expect.stringContaining("citing each row"), ["oem-doc"], { threadId: "thread-one" });
    classic.unmount();

    // 2. Unified NotebookScreen: CanonicalStudioPanel <button> tiles + { mode: "studio" }.
    askNotebook.mockClear();
    render(
      <NotebookScreen
        id="nb1"
        threadId="thread-one"
        backRef={{ current: null }}
        onExit={() => {}}
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
      />,
    );
    const bar = within(await screen.findByRole("banner"));
    fireEvent.click(bar.getByRole("button", { name: "Studio" }));
    const studioDialog = screen.getByRole("dialog", { name: "Studio" });
    fireEvent.click(within(studioDialog).getByRole("button", { name: /Spec & parts table/ }));
    expect(await within(studioDialog).findByRole("table")).toBeTruthy();
    expect(askNotebook).toHaveBeenLastCalledWith("nb1", expect.stringContaining("citing each row"), ["oem-doc"], { mode: "studio" });
  });

  it("B13 R2 F6: ignores an earlier machine's answer when opening Shift Passdown after a rebind to confirmed machine B", async () => {
    getNotebookDetail.mockResolvedValue({
      ...detail(),
      notebook: {
        ...detail().notebook,
        displayName: "Pump B",
        asset: { entityId: "asset-B", name: "Pump B", confirmedAt: "2026-12-10T00:00:00Z" },
      },
      photos: [{ fileId: "photo-old-a", filename: "old-machine.jpg", mimeType: "image/jpeg", sizeBytes: 1200, createdAt: null, linkedAt: null }],
      turns: [
        {
          id: "turn-from-a",
          question: "Old question for Machine A",
          answerStatus: "answered",
          answerText: "Machine A answer.",
          equipmentEntityId: "asset-A",
          evidence: [{ kind: "visual_observation", fileId: "photo-old-a", filename: "old-machine.jpg", reading: "F004" }],
        },
      ],
    });
    render(
      <NotebookScreen
        id="nb1"
        threadId="thread-one"
        backRef={{ current: null }}
        onExit={() => {}}
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
      />,
    );

    const bar = within(await screen.findByRole("banner"));
    fireEvent.click(bar.getByRole("button", { name: "Shift Passdown" }));
    const passdown = screen.getByRole("dialog", { name: "Approve shift passdown" });
    // Symptom must NOT pull Machine A's question, no old photo attached, and not linked to turn-from-a.
    expect(within(passdown).getByRole("textbox", { name: /Problem \/ symptom/ })).toHaveProperty("value", "Shift work on Pump B");
    expect(within(passdown).queryByText(/Job photos attached/)).toBeNull();
    expect(within(passdown).queryByText(/Linked to latest answer/)).toBeNull();
  });

  it("detail-error boundary keeps '← Notebooks' in the classic host", async () => {
    getNotebookDetail.mockReset();
    getNotebookDetail.mockRejectedValue(new Error("offline"));
    const backRef = { current: null as (() => boolean) | null };
    render(<NotebookScreen id="nb1" backRef={backRef} onExit={() => {}} />);
    expect(await screen.findByRole("button", { name: "← Notebooks" })).toBeTruthy();
  });
});


describe("notebook Sources navigation requests", () => {
  it("opens Sources again after the previous request was consumed and closed", async () => {
    const consumed = vi.fn();
    const props = { id: "nb1", backRef: { current: null }, onExit: () => {}, onInitialAddSourcesConsumed: consumed };
    const view = render(<NotebookScreen {...props} openAddSources={false} />);
    await composer();
    view.rerender(<NotebookScreen {...props} openAddSources />);
    expect(await screen.findByRole("dialog", { name: "Add sources" })).toBeTruthy();
    expect(consumed).toHaveBeenCalledTimes(1);
    view.rerender(<NotebookScreen {...props} openAddSources={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "Add sources" })).toBeNull();
    view.rerender(<NotebookScreen {...props} openAddSources />);
    expect(await screen.findByRole("dialog", { name: "Add sources" })).toBeTruthy();
    expect(consumed).toHaveBeenCalledTimes(2);
  });
});
