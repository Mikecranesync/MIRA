// @vitest-environment jsdom
// Sensor v0 S3 — READ in the notebook (contract §4.2):
//   • identity chip reflects the notebook's binding as the SERVER returns it:
//     a scan (qr/nfc) stays unconfirmed (amber); a signed-in typed tag is
//     confirmed by that user (green) — mira-hub bindNotebookAsset's rule. The
//     phone never asserts either; it renders `asset.confirmedAt`.
//   • "Scan FactoryLM QR" mounts the EXISTING ScanView with a Sensor cancel
//     label; a typed tag binds this notebook in place (manual_entry)
//   • BACK unwinds viewfinder → Sensor sheet → notebook
//   • "Photograph a nameplate" invokes the EXISTING ComponentNameplateFlow
//
// Run: cd mira-mobile && bunx vitest run src/screens/__tests__/sensor-read

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";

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
// The camera never starts in jsdom; manual entry is the door under test.
vi.mock("qr-scanner", () => ({
  default: class {
    static hasCamera = async () => false;
    start = async () => {};
    stop() {}
    destroy() {}
  },
}));

const { askNotebook, getNotebookDetail, getAssetByTag, bindNotebookAsset, openAssetNotebook, recognizeComponentNameplate } =
  vi.hoisted(() => ({
    askNotebook: vi.fn(),
    getNotebookDetail: vi.fn(),
    getAssetByTag: vi.fn(),
    bindNotebookAsset: vi.fn(),
    openAssetNotebook: vi.fn(),
    recognizeComponentNameplate: vi.fn(),
  }));

vi.mock("../../api/resources", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api/resources")>();
  return { ...real, askNotebook, getNotebookDetail, getAssetByTag, bindNotebookAsset, openAssetNotebook, recognizeComponentNameplate };
});

import { NotebookScreen } from "../NotebookScreen";
import { closeTopTransientLayer, _resetTransientLayersForTest } from "../../lib/transient-layer";

const unbound = () => ({
  notebook: { id: "nb1", displayName: "Bench notes", manufacturer: null, model: null, asset: null },
  sources: [],
  turns: [],
});
const boundByTyping = () => ({
  notebook: {
    id: "nb1",
    displayName: "Discharge Conveyor",
    manufacturer: null,
    model: null,
    // What the Hub actually returns for a signed-in manual_entry bind:
    // confirmedBy = the session user, confirmedAt = now() (equipment-notebooks.ts:506-514).
    asset: { entityId: "asset-1", selectedVia: "manual_entry", confirmedBy: "user-1", confirmedAt: "2026-08-28T01:00:00.000Z" },
  },
  sources: [],
  turns: [],
});
const boundByScan = () => ({
  notebook: {
    id: "nb1",
    displayName: "Discharge Conveyor",
    manufacturer: null,
    model: null,
    asset: { entityId: "asset-1", selectedVia: "qr", confirmedBy: null, confirmedAt: null },
  },
  sources: [],
  turns: [],
});

function mount(onOpenNotebook = vi.fn()) {
  const backRef = { current: null as (() => boolean) | null };
  render(<NotebookScreen id="nb1" backRef={backRef} onExit={() => {}} onOpenNotebook={onOpenNotebook} />);
  return onOpenNotebook;
}

async function openRead() {
  fireEvent.click(await screen.findByRole("button", { name: "Open Sensor" }));
  fireEvent.click(await screen.findByRole("button", { name: "READ" }));
}

beforeEach(() => {
  for (const m of [askNotebook, getNotebookDetail, getAssetByTag, bindNotebookAsset, openAssetNotebook, recognizeComponentNameplate]) m.mockReset();
  getNotebookDetail.mockResolvedValue(unbound());
  Element.prototype.scrollTo = vi.fn();
  _resetTransientLayersForTest();
});
afterEach(cleanup);

describe("Sensor READ (S3)", () => {
  it("a typed tag upgrades THIS notebook (L1→L2); the chip + note follow the server's confirmedAt (green for a signed-in typed tag)", async () => {
    getAssetByTag.mockResolvedValue({ id: "asset-1", tag: "CV-101", name: "Discharge Conveyor" });
    bindNotebookAsset.mockResolvedValue(boundByTyping().notebook);
    mount();
    await openRead();
    expect(screen.getByTestId("asset-chip").getAttribute("data-tone")).toBe("unbound");

    fireEvent.click(screen.getByRole("button", { name: /Scan FactoryLM QR/ }));
    const scan = await screen.findByRole("dialog", { name: "Scan FactoryLM QR" });
    // The existing ScanView, re-labelled for where Cancel really goes.
    expect(scan.textContent).toContain("← Sensor");
    getNotebookDetail.mockResolvedValue(boundByTyping());
    fireEvent.change(screen.getByPlaceholderText("e.g. ALLE-MMDHMQV0"), { target: { value: "CV-101" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));

    await waitFor(() => expect(bindNotebookAsset).toHaveBeenCalledWith("nb1", "asset-1", "manual_entry"));
    // Stayed in this notebook: no navigation to another machine's notebook.
    expect(openAssetNotebook).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("asset-chip").getAttribute("data-tone")).toBe("confirmed"));
    expect(screen.getByTestId("asset-chip").textContent).toMatch(/Confirmed — selected from the typed in/);
    const note = (await screen.findByRole("status")).textContent ?? "";
    expect(note).toMatch(/now this notebook's machine — confirmed, selected from the typed tag/);
    expect(note).not.toMatch(/not yet confirmed/);
  });

  it("a bind the server leaves UNCONFIRMED renders amber and the note says so (never contradicts the chip)", async () => {
    getAssetByTag.mockResolvedValue({ id: "asset-1", tag: "CV-101", name: "Discharge Conveyor" });
    // e.g. a scan, or a server that did not confirm this selection.
    bindNotebookAsset.mockResolvedValue(boundByScan().notebook);
    mount();
    await openRead();
    fireEvent.click(screen.getByRole("button", { name: /Scan FactoryLM QR/ }));
    await screen.findByRole("dialog", { name: "Scan FactoryLM QR" });
    getNotebookDetail.mockResolvedValue(boundByScan());
    fireEvent.change(screen.getByPlaceholderText("e.g. ALLE-MMDHMQV0"), { target: { value: "CV-101" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(screen.getByTestId("asset-chip").getAttribute("data-tone")).toBe("unconfirmed"));
    expect(screen.getByTestId("asset-chip").textContent).toMatch(/not yet confirmed/);
    expect((await screen.findByRole("status")).textContent).toMatch(/selected from the typed tag, not yet confirmed/);
  });

  it("scanning a DIFFERENT machine from a bound notebook opens that notebook", async () => {
    getNotebookDetail.mockResolvedValue(boundByTyping());
    getAssetByTag.mockResolvedValue({ id: "asset-2", tag: "CV-102", name: "Infeed" });
    openAssetNotebook.mockResolvedValue({ id: "nb-2", displayName: "Infeed" });
    const onOpen = mount();
    await openRead();
    fireEvent.click(screen.getByRole("button", { name: /Scan FactoryLM QR/ }));
    fireEvent.change(await screen.findByPlaceholderText("e.g. ALLE-MMDHMQV0"), { target: { value: "CV-102" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("nb-2"));
    expect(bindNotebookAsset).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Sensor" })).toBeNull();
  });

  // BACK from inside a mode used to close the WHOLE sheet, discarding the
  // panel the technician was working in (a LOOK card, a resolved scan note).
  // The mode is now its own transient layer, so the ladder unwinds one rung
  // per press: viewfinder → mode picker → Sensor sheet → notebook.
  it("BACK unwinds viewfinder → mode picker → Sensor sheet → notebook, one layer per press", async () => {
    mount();
    await openRead();
    fireEvent.click(screen.getByRole("button", { name: /Scan FactoryLM QR/ }));
    await screen.findByRole("dialog", { name: "Scan FactoryLM QR" });
    await act(async () => {
      expect(closeTopTransientLayer()).toBe(true);
    });
    expect(screen.queryByRole("dialog", { name: "Scan FactoryLM QR" })).toBeNull();
    // Still inside READ — the viewfinder closed, not the mode.
    expect(screen.getByRole("heading", { name: "READ" })).toBeTruthy();
    await act(async () => {
      expect(closeTopTransientLayer()).toBe(true);
    });
    // Back at the mode picker, sheet still open.
    expect(screen.getByRole("dialog", { name: "Sensor" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "LOOK" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "READ" })).toBeNull();
    await act(async () => {
      expect(closeTopTransientLayer()).toBe(true);
    });
    expect(screen.queryByRole("dialog", { name: "Sensor" })).toBeNull();
    expect(closeTopTransientLayer()).toBe(false);
  });

  it("Photograph a nameplate invokes the existing ComponentNameplateFlow for this notebook", async () => {
    recognizeComponentNameplate.mockResolvedValue({
      fileId: "f-np",
      candidate: { manufacturer: "Harrington", model: "UMS3-0335" },
      rawObservation: null,
      confidence: 0.8,
      attachment: null,
    });
    mount();
    await openRead();
    const input = screen.getByLabelText("Nameplate photo") as HTMLInputElement;
    const file = new File([new Uint8Array([0xff, 0xd8])], "plate.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByRole("heading", { name: "Component nameplate" });
    await waitFor(() => expect(recognizeComponentNameplate).toHaveBeenCalledWith("nb1", file));
    // The flow's own identity form appears — nothing re-implemented here.
    await screen.findByRole("button", { name: "Find the manual for this component" });
  });

  it("can mount directly into the existing QR scanner for a shell Scan action", async () => {
    render(
      <NotebookScreen
        id="nb1"
        backRef={{ current: null }}
        onExit={() => {}}
        onOpenNotebook={() => {}}
        initialSensorStart="read-scan"
      />,
    );

    expect(await screen.findByRole("dialog", { name: "Scan FactoryLM QR" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "READ" })).toBeTruthy();
  });

  // #4187: the Pixel walk's shell "Add attachment → Scan machine" action
  // mounts Sensor directly into the viewfinder (initialSensorStart="read-scan",
  // mode and read-state set in the SAME render, unlike the click-through path
  // above). BACK from that entry must unwind one rung at a time — viewfinder
  // → READ mode (where "Photograph a nameplate" lives) → Sensor mode picker
  // → notebook — never straight out of the sheet.
  it("BACK from the shell's direct Scan-machine entry unwinds one rung at a time, not out of the sheet", async () => {
    render(
      <NotebookScreen
        id="nb1"
        backRef={{ current: null }}
        onExit={() => {}}
        onOpenNotebook={() => {}}
        initialSensorStart="read-scan"
      />,
    );
    await screen.findByRole("dialog", { name: "Scan FactoryLM QR" });

    await act(async () => {
      expect(closeTopTransientLayer()).toBe(true);
    });
    // Viewfinder closed — still inside READ, where "Photograph a nameplate" is.
    expect(screen.queryByRole("dialog", { name: "Scan FactoryLM QR" })).toBeNull();
    expect(screen.getByRole("heading", { name: "READ" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Photograph a nameplate/ })).toBeTruthy();

    await act(async () => {
      expect(closeTopTransientLayer()).toBe(true);
    });
    // Back at the mode picker, sheet still open.
    expect(screen.getByRole("dialog", { name: "Sensor" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "LOOK" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "READ" })).toBeNull();
  });

  // Regression for Staging V&V failure on fc03b06ff (run 51943982957):
  // When Commit 2 (mode + scan BackDismiss mount) exceeds React 18 Scheduler's
  // 5ms frame yield budget under CI CPU contention, React yields between DOM
  // commit and passive useEffect flush. MutationObserver (and hardware BACK)
  // fires in that window: with useEffect, Sheet.onClose was still on top of
  // the stack and closed the whole sheet; with useLayoutEffect, nested
  // BackDismiss layers are already registered before the yield.
  it("registers nested BackDismiss synchronously in useLayoutEffect before React yields to MutationObserver", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const closed: string[] = [];

    const { BackDismiss, Sheet } = await import("../Sheet");

    function SlowScanView() {
      // Cross React Scheduler's 5ms frameInterval so shouldYieldToHost() yields
      // between DOM commit and passive useEffect flush (same window hit under
      // parallel CI worker contention).
      const deadline = performance.now() + 10;
      while (performance.now() < deadline) {
        // intentional busy-wait to cross scheduler's 5ms yield threshold
      }
      return (
        <div role="dialog" aria-label="Scan FactoryLM QR">
          <BackDismiss onDismiss={() => closed.push("scan")} />
        </div>
      );
    }

    function Harness() {
      const [mode, setMode] = useState<string | null>(null);
      useEffect(() => {
        // Mirror SensorSheet's Commit 1 -> Commit 2 promotion.
        setMode("read");
      }, []);
      return (
        <Sheet label="Sensor" onClose={() => closed.push("sheet")}>
          {mode !== null && (
            <>
              <BackDismiss onDismiss={() => closed.push("mode")} />
              <SlowScanView />
            </>
          )}
        </Sheet>
      );
    }

    let pressedBackOnCommit = false;
    const observer = new MutationObserver(() => {
      if (pressedBackOnCommit) return;
      if (container.querySelector('[role="dialog"][aria-label="Scan FactoryLM QR"]')) {
        pressedBackOnCommit = true;
        observer.disconnect();
        expect(closeTopTransientLayer()).toBe(true);
      }
    });
    observer.observe(container, { childList: true, subtree: true });

    try {
      // Render without act() so React 18 Scheduler runs its real yield loop
      // (identical to async getNotebookDetail resolution during findByRole).
      root.render(<Harness />);
      await waitFor(() => expect(pressedBackOnCommit).toBe(true));

      // BACK on the MutationObserver microtask must unwind ONLY "scan",
      // never the outer "sheet".
      expect(closed).toEqual(["scan"]);
    } finally {
      observer.disconnect();
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
