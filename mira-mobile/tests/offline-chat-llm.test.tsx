// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PHI4_MINI_Q4_MANIFEST,
  QWEN25_15B_Q4_MANIFEST,
  type ModelDownloadProgressEvent,
  type ModelStatus,
  type TokenEvent,
} from "../src/plugins/local-llm-contract";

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
  OFFLINE_PACK_SHA256: "711a338159ca26b3d3cd81f833b5ef29777f575914e172e95c305c892d379a90",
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
    recommendedMaxModelBytes: 1_500_000_000,
  });
  llmMock.getModelStatus.mockResolvedValue({
    installed: false,
    modelId: QWEN25_15B_Q4_MANIFEST.modelId,
    path: null,
    sizeBytes: 0,
    sha256Verified: false,
    loaded: false,
    residentRamMb: 0,
  } satisfies ModelStatus);
  llmMock.loadModel.mockResolvedValue({
    loaded: true,
    residentRamMb: 920,
    effectiveContextTokens: 1024,
  });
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

describe("OfflineChat local selection, Stop cancellation, and Offline AI Model card", () => {
  it.each([true, false])("keeps unchecked model text hidden with Stop used %s", async (useStop) => {
    llmMock.getModelStatus.mockResolvedValue({
      installed: true,
      modelId: QWEN25_15B_Q4_MANIFEST.modelId,
      path: `/data/models/${QWEN25_15B_Q4_MANIFEST.filename}`,
      sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
      sha256Verified: true,
      loaded: true,
      residentRamMb: 920,
    } satisfies ModelStatus);

    let activeReqId = "";
    llmMock.generateStream.mockImplementation(async ({ requestId }: { requestId: string }) => {
      activeReqId = requestId;
      queueMicrotask(() => {
        for (const h of tokenHandlers) {
          h({ requestId, token: "Set the input to 6800 V...", done: false });
        }
      });
      return { requestId };
    });

    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const input = await screen.findByRole("textbox", { name: "Ask MIRA" });
    fireEvent.change(input, { target: { value: "PowerFlex 40 F2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const stopBtn = await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByText(/6800 V/)).toBeNull();
    if (useStop) {
      fireEvent.click(stopBtn);
      await waitFor(() => expect(llmMock.cancelGeneration).toHaveBeenCalledWith({ requestId: activeReqId }));
    } else {
      for (const h of tokenHandlers) h({ requestId: activeReqId, token: "", done: true });
    }
    expect(await screen.findByText(/Auxiliary Input/)).toBeTruthy();
    expect(screen.queryByText(/6800 V/)).toBeNull();
  });

  it("triggers safety gate BEFORE SQLite and LocalLLM in OfflineChat", async () => {
    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const input = await screen.findByRole("textbox", { name: "Ask MIRA" });
    fireEvent.change(input, {
      target: { value: "How do I measure current on a live 480V motor starter with a clamp meter?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText(/OFFLINE — Safety Interlock/)).toBeTruthy();
    expect(searchMock).not.toHaveBeenCalled();
    expect(llmMock.loadModel).not.toHaveBeenCalled();
    expect(llmMock.generateStream).not.toHaveBeenCalled();
  });

  it("shows Qwen2.5 1.5B (986 MB) on 6 GB Tab S9 FE, enforces device guard before Wi-Fi download, and deletes cleanly", async () => {
    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const card = await screen.findByTestId("offline-model-card");
    const aside = card.closest("aside");
    expect(aside?.hasAttribute("inert")).toBe(false);
    expect(await within(card).findByText("Qwen2.5 1.5B")).toBeTruthy();
    expect(within(card).getByTestId("offline-model-status").textContent).toBe("Not installed (986 MB)");

    // Reject a <4000 MB RAM device before calling downloadModel.
    llmMock.getDeviceMemory.mockResolvedValueOnce({
      totalRamMb: 3072,
      availableRamMb: 1200,
      freeStorageMb: 40_000,
      recommendedMaxModelBytes: 1_500_000_000,
    });
    const downloadBtn = within(card).getByRole("button", { name: "Download over Wi-Fi" });
    fireEvent.click(downloadBtn);
    expect(await within(card).findByText(/no offline model fits/i)).toBeTruthy();
    expect(llmMock.downloadModel).not.toHaveBeenCalled();

    // Succeed on 6 GB Tab S9 FE and show verifying + Delete button.
    llmMock.downloadModel.mockImplementationOnce(async () => {
      for (const h of progressHandlers) {
        h({
          modelId: QWEN25_15B_Q4_MANIFEST.modelId,
          bytesDownloaded: QWEN25_15B_Q4_MANIFEST.sizeBytes,
          totalBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
          phase: "verifying",
        });
      }
      return {
        installed: true,
        modelId: QWEN25_15B_Q4_MANIFEST.modelId,
        path: `/data/models/${QWEN25_15B_Q4_MANIFEST.filename}`,
        sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
        sha256Verified: true,
        loaded: false,
        residentRamMb: 0,
      } satisfies ModelStatus;
    });

    fireEvent.click(within(card).getByRole("button", { name: "Download over Wi-Fi" }));
    expect(await within(card).findByText(/Ready \(SHA-256 verified\)/i)).toBeTruthy();
    expect(llmMock.downloadModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: QWEN25_15B_Q4_MANIFEST.modelId,
        sha256: QWEN25_15B_Q4_MANIFEST.sha256,
        sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
      }),
    );

    llmMock.getModelStatus.mockResolvedValueOnce({
      installed: false,
      modelId: QWEN25_15B_Q4_MANIFEST.modelId,
      path: null,
      sizeBytes: 0,
      sha256Verified: false,
      loaded: false,
      residentRamMb: 0,
    });
    fireEvent.click(within(card).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(llmMock.deleteModel).toHaveBeenCalledWith({
        modelId: QWEN25_15B_Q4_MANIFEST.modelId,
      });
    });
    expect(await within(card).findByRole("button", { name: "Download over Wi-Fi" })).toBeTruthy();
  });

  it("offers a Qwen download at 7,000 MB RAM when Phi is ineligible", async () => {
    llmMock.getDeviceMemory.mockResolvedValue({
      totalRamMb: 7000,
      availableRamMb: 4500,
      freeStorageMb: 40_000,
      recommendedMaxModelBytes: 3_200_000_000,
    });
    llmMock.downloadModel.mockResolvedValue({ installed: false, modelId: QWEN25_15B_Q4_MANIFEST.modelId });
    render(<OfflineChat />);
    const card = await screen.findByTestId("offline-model-card");
    expect(await within(card).findByText("Qwen2.5 1.5B")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Download over Wi-Fi" }));
    await waitFor(() => expect(llmMock.downloadModel).toHaveBeenCalledWith(expect.objectContaining({
      modelId: QWEN25_15B_Q4_MANIFEST.modelId,
      wifiOnly: true,
    })));
  });

  it("shows Phi-4-mini 3.8B (Q4_K_M) (2.49 GB) on a 12 GB Android tablet", async () => {
    llmMock.getDeviceMemory.mockResolvedValue({
      totalRamMb: 12_288,
      availableRamMb: 6500,
      freeStorageMb: 80_000,
      recommendedMaxModelBytes: 4_800_000_000,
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

    render(<OfflineChat onExit={() => {}} exitLabel="Sign in" />);
    const card = await screen.findByTestId("offline-model-card");
    expect(await within(card).findByText("Phi-4-mini 3.8B (Q4_K_M)")).toBeTruthy();
    expect(within(card).getByTestId("offline-model-status").textContent).toBe("Not installed (2.49 GB)");
  });
});
