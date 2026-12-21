// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const apiMock = vi.hoisted(() => ({
  listNotebooks: vi.fn(),
  createNotebook: vi.fn(),
  getAssetByTag: vi.fn(),
  openAssetNotebook: vi.fn(),
}));

vi.mock("../../api/resources", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/resources")>();
  return { ...real, ...apiMock };
});

vi.mock("../../screens/NotebookScreen", () => ({
  NotebookScreen: ({
    unifiedShell,
    onExit,
  }: {
    unifiedShell?: { headerActions?: React.ReactNode };
    onExit?: () => void;
  }) => (
    <div data-testid="mock-notebook-screen">
      <div data-testid="mock-notebook-header">{unifiedShell?.headerActions}</div>
      <button type="button" data-testid="mock-notebook-exit" onClick={onExit}>
        Exit Notebook
      </button>
    </div>
  ),
}));

import { UnifiedRoot } from "../../screens/UnifiedRoot";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  globalThis.localStorage?.clear();
});

const ME = {
  id: "user-1",
  email: "tech@factorylm.com",
  name: "Tech One",
  tenantId: "tenant-1",
  role: "technician" as const,
  capabilities: [] as string[],
};

const NOTEBOOKS = [
  {
    id: "nb-1",
    displayName: "CV-101 Conveyor",
    assetTag: "CV-101",
    assetName: "Main Conveyor",
    threads: [
      {
        id: "thrd-1",
        notebookId: "nb-1",
        title: "Belt slip check",
        createdAt: "2026-12-20T10:00:00Z",
        updatedAt: "2026-12-20T10:05:00Z",
        turnCount: 2,
        sharedLegacy: false,
      },
    ],
  },
];

describe("UnifiedRoot Service Manager header, Back navigation & #6602 Voice Companion preservation", () => {
  it("mounts red Call Service Manager button across Home, Notebook, and Project Root, handles Back, preserves settings, and keeps #6602 Voice Companion", async () => {
    apiMock.listNotebooks.mockResolvedValue(NOTEBOOKS);
    const backRef = { current: null as (() => boolean) | null };

    render(<UnifiedRoot me={ME} backRef={backRef} onSignOut={() => {}} />);

    // 1. Home screen has red Call Service Manager button
    await waitFor(() => {
      expect(screen.getByTestId("unified-home")).toBeTruthy();
    });
    const homeCallBtn = screen.getByTestId("osm-call-service-manager-btn");
    expect(homeCallBtn.className).toContain("osm-call-btn");

    // 2. #6602/#6603 MIRA Voice Companion button is still present and opens independently
    const companionBtns = screen.getAllByRole("button", { name: "MIRA Voice Companion" });
    expect(companionBtns.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(companionBtns[0]);
    await waitFor(() => {
      expect(screen.getByTestId("unified-voice-companion")).toBeTruthy();
    });
    expect(backRef.current?.()).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId("unified-home")).toBeTruthy();
    });

    // 3. Open Service Manager from red header button -> edit & save display name -> press hardware Back -> reopen preserves settings
    fireEvent.click(screen.getByTestId("osm-call-service-manager-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("osm-workspace")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const nameInput = screen.getByDisplayValue("Service Manager");
    fireEvent.change(nameInput, { target: { value: "Plant Floor Manager" } });
    fireEvent.click(screen.getByTestId("osm-save-settings-btn"));
    await waitFor(() => {
      expect(screen.getByText("Plant Floor Manager")).toBeTruthy();
    });

    // Hardware Back closes Service Manager (returns true, does NOT minimize app)
    expect(backRef.current?.()).toBe(true);
    await waitFor(() => {
      const ws = screen.getByTestId("osm-workspace");
      expect(ws.parentElement?.hasAttribute("hidden")).toBe(true);
    });

    // Reopen preserves saved title
    fireEvent.click(screen.getByTestId("osm-call-service-manager-btn"));
    await waitFor(() => {
      const ws = screen.getByTestId("osm-workspace");
      expect(ws.parentElement?.hasAttribute("hidden")).toBe(false);
    });
    expect(screen.getByText("Plant Floor Manager")).toBeTruthy();
    expect(backRef.current?.()).toBe(true);

    // 4. Open Notebook -> red button present in Notebook header -> Exit to Project Root -> red button present in Project Root header
    const [projectBtn] = screen.getAllByRole("button", { name: /Belt slip check/i });
    fireEvent.click(projectBtn);
    await waitFor(() => {
      expect(screen.getByTestId("mock-notebook-screen")).toBeTruthy();
    });
    expect(screen.getByTestId("mock-notebook-header").textContent).toContain("Call Service Manager");

    fireEvent.click(screen.getByTestId("mock-notebook-exit"));
    await waitFor(() => {
      expect(screen.getByTestId("unified-project-root")).toBeTruthy();
    });
    expect(screen.getByTestId("unified-project-root").textContent).toContain("Call Service Manager");
  });
});
