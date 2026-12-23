// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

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

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, convertFileSrc: (p: string) => p },
  CapacitorHttp: { request: vi.fn() },
  registerPlugin: () => ({}),
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: vi.fn(async () => ({ value: null })),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
}));

const { request, askNotebook, getNotebookDetail, composeMock } = vi.hoisted(() => ({
  request: vi.fn(),
  askNotebook: vi.fn(),
  getNotebookDetail: vi.fn(),
  composeMock: vi.fn(),
}));

vi.mock("../../api/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/client")>();
  return { ...real, request };
});
vi.mock("../../api/resources", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/resources")>();
  return { ...real, askNotebook, getNotebookDetail };
});
vi.mock("../../unified/attachments", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../unified/attachments")>();
  return {
    ...real,
    useUnifiedAttachments: () => ({
      attachPhoto: vi.fn(),
      attachCamera: vi.fn(),
      attachFile: vi.fn(),
      compose: composeMock,
      effectiveQuestion: (text: string) => text,
      stashForHandoff: vi.fn(),
      hasCarried: () => true,
      hasRetained: () => false,
    }),
  };
});

import { fetchManualSearchStatus } from "../../api/manual-search-status";
import { UnifiedChat } from "../../screens/UnifiedChat";
import { NotebookScreen } from "../../screens/NotebookScreen";

afterEach(() => {
  cleanup();
  request.mockReset();
  askNotebook.mockReset();
  getNotebookDetail.mockReset();
  composeMock.mockReset();
});

describe("HOME synthetic notebookId guard & header Voice action", () => {
  it("never calls GET /api/equipment-notebooks/home/ from fetchManualSearchStatus or UnifiedChat HOME mount", async () => {
    expect(await fetchManualSearchStatus("home")).toBeNull();
    expect(request).not.toHaveBeenCalled();

    const onOpenVoice = vi.fn();
    render(
      <UnifiedChat
        turns={[]}
        liveTurns={[]}
        pending={null}
        busy={false}
        canStop={false}
        canRetry={false}
        chatError={null}
        handlers={{ onSend: vi.fn(), onStop: () => {}, onCitation: () => {} }}
        host={{
          projects: [],
          machines: [],
          onOpenItem: () => {},
          headerActions: (
            <button type="button" className="fl-theme-toggle" onClick={onOpenVoice} aria-label="MIRA Voice Companion">
              Voice
            </button>
          ),
        }}
        attachmentNotebookId={null}
        meta={{
          notebookId: "home",
          threadId: "home",
          projectId: "project-home",
          title: "FactoryLM",
          asset: null,
          identityConfirmed: false,
        }}
      />,
    );

    const voiceBtn = screen.getByRole("button", { name: "MIRA Voice Companion" });
    expect(voiceBtn.textContent).toBe("Voice");
    fireEvent.click(voiceBtn);
    expect(onOpenVoice).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(request).not.toHaveBeenCalled();
      expect(getNotebookDetail).not.toHaveBeenCalled();
    });
  });
});

describe("NotebookScreen photo grounded-to-general fallback preservation", () => {
  const notebookDetail = {
    notebook: { id: "nb-photo", displayName: "QA PDF Upload Journey", manufacturer: null, model: null, asset: null },
    sources: [{ docId: "abb-doc", filename: "abb-acs150.pdf", enabledByDefault: true, status: "ok", matchState: "user_confirmed" }],
    turns: [],
    threads: [],
    photos: [],
  };

  it("keeps the substantive grounded vision read when the general fallback returns an unactionable abstain", async () => {
    getNotebookDetail.mockResolvedValue(notebookDetail);
    request.mockResolvedValue({ status: 200, data: { manualSearch: null }, text: "" });
    composeMock.mockResolvedValue({
      question: "Can you find me the manual",
      rider: { visualEvidence: { fileId: "file-festo-1", capturedAt: "2026-12-19T23:27:52Z" } },
    });
    askNotebook
      .mockResolvedValueOnce({
        answer: "I can't find the Festo DNC-125-100-PPV-A manual in the loaded ABB ACS150 documents.",
        citations: [],
        status: "insufficient_evidence",
      })
      .mockResolvedValueOnce({
        answer: "What manufacturer and model or order number are printed on the equipment label?",
        citations: [],
        status: "insufficient_evidence",
      });

    const backRef = { current: null as (() => boolean) | null };
    render(
      <NotebookScreen
        id="nb-photo"
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
        backRef={backRef}
        onExit={() => {}}
      />,
    );

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Can you find me the manual" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    await screen.findByText(/Festo DNC-125-100-PPV-A/i);
    expect(askNotebook).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/What manufacturer and model or order number are printed/i)).toBeNull();
  });

  it("adopts the general fallback when it proposes an identity / starts manual acquisition", async () => {
    getNotebookDetail.mockResolvedValue(notebookDetail);
    request.mockResolvedValue({ status: 200, data: { manualSearch: null }, text: "" });
    composeMock.mockResolvedValue({
      question: "Can you find me the manual for this?",
      rider: { visualEvidence: { fileId: "file-siemens-1", capturedAt: "2026-12-19T23:30:26Z" } },
    });
    askNotebook
      .mockResolvedValueOnce({
        answer: "Only ABB ACS150 manuals are loaded here.",
        citations: [],
        status: "insufficient_evidence",
      })
      .mockResolvedValueOnce({
        answer: "Looking for the official documentation for the SIEMENS 3RH2131-2UB40.",
        citations: [],
        status: "insufficient_evidence",
        unknownFrames: [{ kind: "identity_proposal", manufacturer: "SIEMENS", model: "3RH2131-2UB40" }],
      });

    const backRef = { current: null as (() => boolean) | null };
    render(
      <NotebookScreen
        id="nb-photo"
        chromeless
        unifiedShell={{ projects: [], machines: [], onOpenItem: () => {} }}
        backRef={backRef}
        onExit={() => {}}
      />,
    );

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Can you find me the manual for this?" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    await screen.findByText(/Looking for the official documentation for the SIEMENS 3RH2131-2UB40/i);
    expect(askNotebook).toHaveBeenCalledTimes(2);
  });
});
