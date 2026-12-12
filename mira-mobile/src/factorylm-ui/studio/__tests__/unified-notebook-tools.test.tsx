// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { request, type ApiResponse } from "../../../api/client";
import { askNotebook } from "../../../api/resources";
import { useUnifiedNotebookTools } from "../UnifiedNotebookTools";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../api/client")>(),
  request: vi.fn(),
}));

vi.mock("../../../api/resources", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../api/resources")>(),
  askNotebook: vi.fn(),
}));

const mockRequest = vi.mocked(request);
const mockAskNotebook = vi.mocked(askNotebook);

afterEach(() => {
  cleanup();
  mockRequest.mockReset();
  mockAskNotebook.mockReset();
});

function response(data: unknown, status = 200): ApiResponse {
  return { status, data, text: JSON.stringify(data) };
}

function Harness({
  onOpenSensor = () => {},
  renderStudio,
  studioScope = ["oem-doc"],
}: {
  onOpenSensor?: () => void;
  renderStudio?: () => JSX.Element;
  studioScope?: string[];
}) {
  const { headerActions, surfaces } = useUnifiedNotebookTools({
    enabled: true,
    notebookId: "nb-1",
    machineName: "CV-101",
    assetBinding: JSON.stringify(["asset-a", "2026-12-08T00:00:00Z"]),
    expectedAssetEntityId: "asset-a",
    studioScope,
    onOpenSensor,
    getPassdownInput: () => ({ symptom: "Motor trips F004", attachedPhotoIds: ["photo-1"] }),
    renderStudio,
    renderSourcePreview: (page) => (
      <div data-testid="passdown-preview">
        {page.filename} · p. {page.page}
      </div>
    ),
  });
  return (
    <>
      <header>{headerActions}</header>
      {surfaces}
    </>
  );
}

describe("B13 F1 — canonical UnifiedNotebookTools adapter", () => {
  it("owns the Studio dialog and Passdown source preview dialog outside frozen NotebookScreen", async () => {
    const onOpenSensor = vi.fn();
    mockRequest.mockResolvedValueOnce(
      response({
        fixes: [
          {
            id: "fix-1",
            symptom: "Motor trips F004",
            fix: "Tightened terminal L2.",
            verificationStatus: "verified",
            evidence: {
              citedPages: [
                { fileId: "file-manual", page: 14, filename: "GS10.pdf", printedLabel: "p. 14", provenance: "page_opened" },
              ],
              photoFileIds: [],
            },
          },
        ],
        nextCursor: null,
        assetConfirmed: true,
      }),
    );

    render(<Harness onOpenSensor={onOpenSensor} renderStudio={() => <div data-testid="studio-body">Studio capability</div>} />);

    fireEvent.click(screen.getByRole("button", { name: "Sensor" }));
    expect(onOpenSensor).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Studio" }));
    const studioDialog = screen.getByRole("dialog", { name: "Studio" });
    expect(within(studioDialog).getByTestId("studio-body")).toBeTruthy();
    fireEvent.click(within(studioDialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Studio" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Shift Passdown" }));
    fireEvent.click(screen.getByRole("button", { name: "Saved passdowns" }));
    fireEvent.click(await screen.findByRole("button", { name: "GS10.pdf · p. 14" }));

    const sourceDialog = screen.getByRole("dialog", { name: "Passdown source" });
    expect(within(sourceDialog).getByTestId("passdown-preview").textContent).toContain("GS10.pdf · p. 14");
    fireEvent.click(within(sourceDialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Passdown source" })).toBeNull();
  });

  it("renders CanonicalStudioPanel with button tiles and isolated { mode: 'studio' } requests by default", async () => {
    mockAskNotebook.mockResolvedValueOnce({
      answer: "| Spec | Value |\n| --- | --- |\n| Voltage | 480V [1] |",
      citations: [{ citationId: "1", sourceTitle: "GS10 manual", page: 12 }],
      status: "answered",
    });

    render(<Harness studioScope={["oem-doc"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Studio" }));
    const studioDialog = screen.getByRole("dialog", { name: "Studio" });
    const specTile = within(studioDialog).getByRole("button", { name: /Spec & parts table/ }) as HTMLButtonElement;
    const soonTile = within(studioDialog).getByRole("button", { name: /Shift briefing/ }) as HTMLButtonElement;
    expect(specTile.disabled).toBe(false);
    expect(soonTile.disabled).toBe(true);

    fireEvent.click(specTile);
    expect(await within(studioDialog).findByRole("table")).toBeTruthy();
    expect(mockAskNotebook).toHaveBeenCalledWith(
      "nb-1",
      expect.stringContaining("citing each row"),
      ["oem-doc"],
      { mode: "studio" },
    );
  });

  it("keeps Studio and Passdown source modal state/dialogs and studio mode wiring out of frozen NotebookScreen.tsx", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, "../../../screens/NotebookScreen.tsx"), "utf8");
    expect(source).not.toContain('label="Studio"');
    expect(source).not.toContain('label="Passdown source"');
    expect(source).not.toContain("setStudioOpen");
    expect(source).not.toContain("setPassdownSource");
    expect(source).not.toContain('mode: "studio"');
  });
});
