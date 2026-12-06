// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHI4_MINI_Q4_MANIFEST, type ModelDownloadProgressEvent, type ModelStatus, type TokenEvent } from "../src/plugins/local-llm-contract";

const { llmMock, searchMock } = vi.hoisted(() => ({
  llmMock: {
    getDeviceMemory: vi.fn(),
    getModelStatus: vi.fn(),
    downloadModel: vi.fn(),
    deleteModel: vi.fn(),
    loadModel: vi.fn(),
    generateStream: vi.fn(),
    cancelGeneration: vi.fn(),
    unloadModel: vi.fn(),
    addListener: vi.fn(),
  },
  searchMock: vi.fn(),
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...core,
    Capacitor: { ...core.Capacitor, getPlatform: () => "android", isNativePlatform: () => true },
  };
});

vi.mock("../src/plugins/local-llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/plugins/local-llm")>(),
  LocalLLM: llmMock,
}));

vi.mock("../src/offline/pack-search", () => ({
  OFFLINE_PACK_SHA256: "a5ddf5d9aee4edf27ca3a7fcc4a84d03c9a7c8b446e55f1f9662b75f3a31ac31",
  searchBundledPack: searchMock,
}));

import { OfflineChat } from "../src/factorylm-ui/offline/OfflineChat";

let tokenHandlers: Array<(ev: TokenEvent) => void> = [];
let progressHandlers: Array<(ev: ModelDownloadProgressEvent) => void> = [];

beforeEach(() => {
  vi.resetAllMocks();
  tokenHandlers = [];
  progressHandlers = [];

  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  for (const method of ["scrollTo", "scrollIntoView"] as const) {
    if (!Element.prototype[method]) {
      Object.defineProperty(Element.prototype, method, { configurable: true, value: () => {} });
    }
  }

  searchMock.mockResolvedValue({
    kind: "lookup",
    items: [
      {
        doc_id: "powerflex_40",
        series: "PowerFlex 40",
        kind: "fault",
        code: "F2",
        title: "Auxiliary Input",
        body: "External auxiliary input trip.",
        excerpt: "External auxiliary input trip.",
        printed_page: null,
        pdf_page: null,
        provenance_tier: "shipped_pack",
        trust_tier: "shipped_mira_pack",
      },
    ],
  });

  llmMock.getDeviceMemory.mockResolvedValue({
    totalRamMb: 6144,
    availableRamMb: 2800,
    freeStorageMb: 40_000,
    recommendedMaxModelBytes: 2_600_000_000,
  });
  llmMock.getModelStatus.mockResolvedValue({
    installed: false,
    modelId: PHI4_MINI_Q4_MANIFEST.modelId,
    path: null,
    sizeBytes: 0,
    sha256Verified: false,
    loaded: false,
    residentRamMb: 0,
  } satisfies ModelStatus);
  llmMock.loadModel.mockResolvedValue({ loaded: true, residentRamMb: 2100, effectiveContextTokens: 2048 });
  llmMock.deleteModel.mockResolvedValue(undefined);
  llmMock.cancelGeneration.mockResolvedValue(undefined);
  llmMock.addListener.mockImplementation(async (eventName: string, cb: unknown) => {
    if (eventName === "token") tokenHandlers.push(cb as (ev: TokenEvent) => void);
    if (eventName === "downloadProgress") progressHandlers.push(cb as (ev: ModelDownloadProgressEvent) => void);
    return {
      remove: async () => {
        tokenHandlers = tokenHandlers.filter((h) => h !== cb);
        progressHandlers = progressHandlers.filter((h) => h !== cb);
      },
    };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("OfflineChat streaming, Stop cancellation, and Offline AI Model card", () => {
  it("streams live pending tokens and cancels native generation via Stop button", async () => {
    llmMock.getModelStatus.mockResolvedValue({
      installed: true,
      modelId: PHI4_MINI_Q4_MANIFEST.modelId,
      path: "/data/models/phi4.gguf",
      sizeBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
      sha256Verified: true,
      loaded: true,
      residentRamMb: 2100,
    } satisfies ModelStatus);

    let activeReqId = "";
    llmMock.generateStream.mockImplementation(async ({ requestId }: { requestId: string }) => {
      activeReqId = requestId;
      queueMicrotask(() => {
        for (const h of tokenHandlers) {
          h({ requestId, token: "Streaming partial explanation...", done: false });
        }
      });
      return { requestId };
    });

    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const input = await screen.findByRole("textbox", { name: "Ask MIRA" });
    fireEvent.change(input, { target: { value: "PowerFlex 40 F2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Streaming partial explanation...")).toBeTruthy();
    const stopBtn = await screen.findByRole("button", { name: "Stop" });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(llmMock.cancelGeneration).toHaveBeenCalledWith({ requestId: activeReqId });
    });
    expect(await screen.findByText(/Auxiliary Input/)).toBeTruthy();
  });

  it("renders Offline AI Model card in interactive sidebar and enforces device guard before Wi-Fi download", async () => {
    llmMock.getDeviceMemory.mockResolvedValueOnce({
      totalRamMb: 4096,
      availableRamMb: 1800,
      freeStorageMb: 40_000,
      recommendedMaxModelBytes: 2_600_000_000,
    });

    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const card = await screen.findByTestId("offline-model-card");
    const aside = card.closest("aside");
    expect(aside?.hasAttribute("inert")).toBe(false);

    const downloadBtn = within(card).getByRole("button", { name: "Download over Wi-Fi" });
    fireEvent.click(downloadBtn);
    expect(await within(card).findByText(/requires >=5500 MB RAM/i)).toBeTruthy();
    expect(llmMock.downloadModel).not.toHaveBeenCalled();

    // Now succeed on a 6 GB Tab S9 FE and show verifying + Delete button.
    llmMock.downloadModel.mockImplementationOnce(async () => {
      for (const h of progressHandlers) {
        h({
          modelId: PHI4_MINI_Q4_MANIFEST.modelId,
          bytesDownloaded: PHI4_MINI_Q4_MANIFEST.sizeBytes,
          totalBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
          phase: "verifying",
        });
      }
      return {
        installed: true,
        modelId: PHI4_MINI_Q4_MANIFEST.modelId,
        path: "/data/models/phi4.gguf",
        sizeBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
        sha256Verified: true,
        loaded: false,
        residentRamMb: 0,
      } satisfies ModelStatus;
    });

    fireEvent.click(within(card).getByRole("button", { name: "Download over Wi-Fi" }));
    expect(await within(card).findByText(/Ready \(SHA-256 verified\)/i)).toBeTruthy();

    llmMock.getModelStatus.mockResolvedValueOnce({
      installed: false,
      modelId: PHI4_MINI_Q4_MANIFEST.modelId,
      path: null,
      sizeBytes: 0,
      sha256Verified: false,
      loaded: false,
      residentRamMb: 0,
    });
    fireEvent.click(within(card).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(llmMock.deleteModel).toHaveBeenCalledWith({
        modelId: PHI4_MINI_Q4_MANIFEST.modelId,
      });
    });
    expect(await within(card).findByRole("button", { name: "Download over Wi-Fi" })).toBeTruthy();
  });
});
