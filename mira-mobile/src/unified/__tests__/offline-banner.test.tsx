// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

const mocks = vi.hoisted(() => ({
  pendingCount: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
  getNotebookDetail: vi.fn(async () => ({ sources: [] })),
  fetchManualSearchStatus: vi.fn(async () => null),
}));

vi.mock("../../lib/offline-queue", () => ({
  pendingCount: (...args: unknown[]) => mocks.pendingCount(...args),
  preferencesStore: { get: vi.fn(), set: vi.fn(), remove: vi.fn(), keys: vi.fn() },
}));

vi.mock("../../api/resources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/resources")>();
  return {
    ...actual,
    getNotebookDetail: (...args: unknown[]) => mocks.getNotebookDetail(...(args as [])),
    fetchManualSearchStatus: (...args: unknown[]) => mocks.fetchManualSearchStatus(...(args as [])),
  };
});

import { UnifiedChat } from "../../screens/UnifiedChat";
import { computeMobileOfflineState } from "../offline-state";

const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");

function setNavigatorOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => value,
  });
}

function renderChat() {
  return render(
    <UnifiedChat
      turns={[]}
      liveTurns={[]}
      pending={null}
      busy={false}
      canStop={false}
      canRetry={false}
      chatError={null}
      meta={{
        notebookId: "nb-offline-1",
        title: "Drive A",
        tenantId: "tenant-1",
        identityConfirmed: true,
      }}
      handlers={{
        onSend: vi.fn(),
        onStop: vi.fn(),
        onRetry: vi.fn(),
        onCitation: vi.fn(),
      }}
    />,
  );
}

describe("mobile offline status in UnifiedChat", () => {
  beforeEach(() => {
    mocks.pendingCount.mockReset();
    mocks.pendingCount.mockResolvedValue(0);
    setNavigatorOnLine(true);
  });

  afterEach(() => {
    cleanup();
    if (originalOnLineDescriptor) {
      Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDescriptor);
    }
    delete (window.navigator as { onLine?: boolean }).onLine;
  });

  it("computes honest offline, syncing, and online states", () => {
    expect(computeMobileOfflineState({ online: true, pendingChanges: 0 })).toEqual({
      state: "online",
      pendingChanges: 0,
    });
    expect(computeMobileOfflineState({ online: false, pendingChanges: 0 })).toEqual({
      state: "offline",
      pendingChanges: 0,
      detail: "Live answers unavailable until reconnected.",
    });
    expect(computeMobileOfflineState({ online: false, pendingChanges: 2 })).toEqual({
      state: "offline",
      pendingChanges: 2,
      detail: "Queued work orders stay on this device until reconnected.",
    });
    expect(computeMobileOfflineState({ online: true, pendingChanges: 1 })).toEqual({
      state: "syncing",
      pendingChanges: 1,
      detail: "Queued work orders waiting to sync.",
    });
  });

  it("shows the composer offline banner when the device goes offline and clears it when back online", async () => {
    renderChat();

    await waitFor(() => expect(mocks.pendingCount).toHaveBeenCalled());
    expect(screen.queryByLabelText("Sync status")).toBeNull();

    act(() => {
      setNavigatorOnLine(false);
      window.dispatchEvent(new Event("offline"));
    });

    const banner = await screen.findByLabelText("Sync status");
    expect(banner.getAttribute("data-sync-state")).toBe("offline");
    expect(banner.textContent).toContain("Offline");
    expect(banner.textContent).toContain("Live answers unavailable until reconnected.");

    act(() => {
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => expect(screen.queryByLabelText("Sync status")).toBeNull());
  });

  it("surfaces queued offline work orders while online as syncing", async () => {
    mocks.pendingCount.mockResolvedValue(2);
    renderChat();

    const banner = await screen.findByLabelText("Sync status");
    expect(banner.getAttribute("data-sync-state")).toBe("syncing");
    expect(banner.textContent).toContain("Syncing · 2 pending");
  });

  it("renders an explicit unverified-guidance callout for general_reasoning turns inside UnifiedChat", async () => {
    render(
      <UnifiedChat
        turns={[
          {
            id: "turn-uncertain-1",
            question: "What torque should I use on the motor coupling?",
            answerText: "Typically check the OEM table for your frame size.",
            answerStatus: "complete",
            evidence: [],
            basis: "general_reasoning",
          } as never,
        ]}
        liveTurns={[]}
        pending={null}
        busy={false}
        canStop={false}
        canRetry={false}
        chatError={null}
        meta={{
          notebookId: "nb-offline-1",
          title: "Drive A",
          tenantId: "tenant-1",
          identityConfirmed: true,
        }}
        handlers={{
          onSend: vi.fn(),
          onStop: vi.fn(),
          onRetry: vi.fn(),
          onCitation: vi.fn(),
        }}
      />,
    );

    const callout = await screen.findByRole("note");
    expect(callout.getAttribute("data-part-type")).toBe("evidence_basis");
    expect(callout.getAttribute("data-basis-kind")).toBe("general_reasoning");
    expect(callout.getAttribute("data-uncertain")).toBe("true");
    expect(callout.textContent).toContain("Unverified guidance");
    expect(callout.textContent).toContain("General guidance — not grounded in this machine's documents.");
    expect(callout.textContent).toContain("Verify against the equipment manual before acting.");
  });
});
