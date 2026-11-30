// @vitest-environment jsdom
// #6169 R3 (PR #6229 review 3), the mobile send path end to end.
//
// F4 (SAFETY): the Hub sends the NFPA 70E directive before its status frame. If the NEXT body read
//   REJECTS (a network error rather than a clean end of stream), the screen's catch branch only
//   knows what `askNotebook` published through `onUpdate`. The directive was never published, so
//   the warning vanished and the screen said the question was not sent.
// F6: after an unbound notebook's grounded abstention, the screen re-asks once in general mode
//   under a NEW request id. If that fallback is interrupted, Retry must resend the FALLBACK (its id,
//   general mode, empty scope), not the first grounded request, and the replayed answer must
//   replace the interrupted turn it belongs to.
//
// Run: cd mira-mobile && npx vitest run src/unified/__tests__/interrupted-send-6229
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub;
if (!("scrollTo" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollTo", { value: () => {}, writable: true });
}

const { askNotebook, getNotebookDetail, realAsk } = vi.hoisted(() => ({
  askNotebook: vi.fn(),
  getNotebookDetail: vi.fn(),
  realAsk: { fn: null as null | ((...a: unknown[]) => Promise<unknown>) },
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, convertFileSrc: (p: string) => p },
  CapacitorHttp: { request: vi.fn() },
  // The BuildConfig bridge the real transport needs before it will send (client.ts fails closed).
  registerPlugin: (name: string) =>
    name === "BuildConfig"
      ? {
          getApiBase: async () => ({ apiBase: "https://app.factorylm.com" }),
          getDeepLinkConfig: async () => ({ host: "app.factorylm.com", scheme: "factorylm" }),
        }
      : {},
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: { get: vi.fn(async () => ({ value: null })), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
}));
vi.mock("../../api/resources", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/resources")>();
  realAsk.fn = real.askNotebook as never;
  return { ...real, askNotebook, getNotebookDetail };
});

import { NotebookScreen } from "../../screens/NotebookScreen";
import { ENERGIZED_ELECTRICAL_HAZARD, type ChatTurn } from "../../lib/sse";

const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const HAZARD_FRAME = frame({ kind: "evidence", hazardEntries: [{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }] });
const HUB_MESSAGE = "I could not produce a clean reply this time. Please ask again.";

/** A body that delivers `chunks`, then makes the next read REJECT (not a clean end of stream). */
function rejectingAfter(...chunks: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (i < chunks.length) ctl.enqueue(enc.encode(chunks[i++]));
      else ctl.error(new TypeError("network connection was lost"));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const detail = (sources: unknown[] = []) => ({
  notebook: { id: "nb1", displayName: "Panel P-4", manufacturer: null, model: null },
  sources,
  turns: [],
});
const SOURCE = { docId: "d1", fileId: "f1", filename: "520-UM001.pdf", status: "ready", enabledByDefault: true, matchState: "user_confirmed", pages: 40, originFileId: null, sourceRole: null };

function mount(available: boolean) {
  const backRef = { current: null as (() => boolean) | null };
  return render(<NotebookScreen id="nb1" backRef={backRef} onExit={() => {}} chatV2Available={available} />);
}
async function ask(question: string) {
  const input = (await screen.findByRole("textbox", { name: "Ask a question" })) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: question } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
}
const directives = () => document.querySelectorAll('[data-testid="safety-notice"][data-variant="directive"]');
type AskOpts = { onUpdate?: (t: ChatTurn) => void; clientRequestId?: string; mode?: string };

beforeEach(() => {
  askNotebook.mockReset();
  getNotebookDetail.mockReset();
  getNotebookDetail.mockResolvedValue(detail());
  Element.prototype.scrollTo = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("#6169 R3 F4: askNotebook publishes the directive before a read rejects", () => {
  it("the real askNotebook calls onUpdate with the directive, then rejects", async () => {
    const updates: ChatTurn[] = [];
    const fetchMock = vi.fn(async () => rejectingAfter(frame({ kind: "sources", citations: [] }), HAZARD_FRAME));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      realAsk.fn!("nb1", "Clamp meter on L1 at 480 V?", [], { clientRequestId: "r-1", onUpdate: (t: ChatTurn) => updates.push(t) }),
    ).rejects.toThrow(/network connection was lost/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the stream really ran; not a config failure
    expect(updates.at(-1)?.safetyDirective).toBe(ENERGIZED_ELECTRICAL_HAZARD);
  });
});

const SURFACES: [string, boolean][] = [
  ["classic", false],
  ["ChatV2", true],
];

describe.each(SURFACES)("#6169 R3 F4 on the screen (%s): a read that rejects after the warning", (_n, available) => {
  it("keeps one warning, makes no claim, and retries the SAME request", async () => {
    askNotebook.mockImplementation(async (_id: string, _m: string, _s: unknown, opts: AskOpts) => {
      opts.onUpdate?.({ answer: "", citations: [], status: "", safetyDirective: ENERGIZED_ELECTRICAL_HAZARD });
      throw new TypeError("network connection was lost");
    });
    mount(available);
    await ask("Clamp meter on L1 at 480 V with the cabinet open?");
    await waitFor(() => expect(directives()).toHaveLength(1));
    expect(screen.queryByText(/wasn't sent/i)).toBeNull();
    const firstId = askNotebook.mock.calls[0][3].clientRequestId;
    const retry = await screen.findByRole("button", { name: "Retry" });
    await act(async () => fireEvent.click(retry));
    await waitFor(() => expect(askNotebook).toHaveBeenCalledTimes(2));
    expect(askNotebook.mock.calls[1][3].clientRequestId).toBe(firstId);
  });

  it("control: a read that rejects with no warning still says the question was not sent", async () => {
    askNotebook.mockImplementation(async () => {
      throw new TypeError("network connection was lost");
    });
    mount(available);
    await ask("What is P01.12?");
    expect(await screen.findByText(/wasn't sent/i)).toBeTruthy();
    expect(directives()).toHaveLength(0);
  });
});

// The fallback can be interrupted two ways: its body read rejects after the warning, or its stream
// ends cleanly before the status frame. Retry must resend the fallback in both.
const FALLBACK_CUTS: [string, (opts: AskOpts) => Promise<ChatTurn>][] = [
  ["the read rejects after the warning", async (opts) => {
    opts.onUpdate?.({ answer: "", citations: [], status: "", safetyDirective: ENERGIZED_ELECTRICAL_HAZARD });
    throw new TypeError("network connection was lost");
  }],
  ["the stream ends before status", async () => ({ answer: "", citations: [], status: "", sawStatus: false, safetyDirective: ENERGIZED_ELECTRICAL_HAZARD })],
];

describe.each(SURFACES)("#6169 R3 F6 (%s): Retry after an interrupted general fallback", (_n, available) => {
  it.each(FALLBACK_CUTS)("%s: resends the fallback (its id, general mode, empty scope) and its replay replaces the interrupted turn", async (_c, cut) => {
    getNotebookDetail.mockResolvedValue(detail([SOURCE]));
    askNotebook
      .mockImplementationOnce(async () => ({ answer: "The manual does not cover this.", citations: [], status: "insufficient_evidence" }))
      .mockImplementationOnce(async (_id: string, _m: string, _s: unknown, opts: AskOpts) => cut(opts))
      .mockImplementationOnce(async () => ({
        answer: "",
        citations: [],
        status: "error",
        statusMessage: HUB_MESSAGE,
        safetyDirective: ENERGIZED_ELECTRICAL_HAZARD,
      }));
    mount(available);
    await ask("Clamp meter on L1 at 480 V with the cabinet open?");
    await waitFor(() => expect(askNotebook).toHaveBeenCalledTimes(2));
    const [grounded, general] = [askNotebook.mock.calls[0], askNotebook.mock.calls[1]];
    expect(grounded[2]).toEqual(["d1"]);
    expect(general[3].mode).toBe("general");
    expect(general[3].clientRequestId).not.toBe(grounded[3].clientRequestId);
    await waitFor(() => expect(directives()).toHaveLength(1));

    const retry = await screen.findByRole("button", { name: "Retry" });
    await act(async () => fireEvent.click(retry));
    await waitFor(() => expect(askNotebook).toHaveBeenCalledTimes(3));
    const replay = askNotebook.mock.calls[2];
    expect(replay[3].clientRequestId).toBe(general[3].clientRequestId);
    expect(replay[3].mode).toBe("general");
    expect(replay[2]).toEqual([]);
    // The replayed answer took the interrupted turn's place: one exchange, one warning.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
    await waitFor(() => expect(screen.getAllByText("Clamp meter on L1 at 480 V with the cabinet open?")).toHaveLength(1));
    expect(directives()).toHaveLength(1);
  });
});
