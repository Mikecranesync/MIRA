// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, request, type ApiResponse } from "../../api/client";
import { useShiftPassdown, type FixCitedPage } from "./ShiftPassdown";

vi.mock("../../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api/client")>(),
  request: vi.fn(),
}));

const mockRequest = vi.mocked(request);
const notebookId = "notebook-a";
const fixesPath = `/api/equipment-notebooks/${notebookId}/fixes/`;
const symptom = "Belt slips under load";
const fix = "Adjusted the tension and watched the next run.";
const citedPage: FixCitedPage = {
  fileId: "oem-file-id",
  page: 9,
  filename: "CV-101 manual",
  printedLabel: "p. 3",
  provenance: "page_opened",
};
const savedFix = {
  id: "fix-id",
  symptom,
  fix,
  verificationStatus: "pending_verification",
  verificationNote: "Check again at full load.",
  evidence: { citedPages: [citedPage], photoFileIds: [] },
};

afterEach(() => {
  cleanup();
  mockRequest.mockReset();
});

function response(data: unknown, status = 200): ApiResponse {
  return { status, data, text: JSON.stringify(data) };
}

function Notebook({
  binding = "cv-101",
  expectedAssetEntityId = "asset-a",
  onOpenPage = () => {},
}: {
  binding?: string;
  expectedAssetEntityId?: string | null;
  onOpenPage?: (page: FixCitedPage) => void;
}) {
  const { openDraft, surface } = useShiftPassdown(
    notebookId,
    "CV-101",
    onOpenPage,
    binding,
    expectedAssetEntityId,
  );
  return (
    <>
      <button type="button" onClick={() => openDraft({ symptom, attachedPhotoIds: ["photo-a", "photo-a"] })}>
        Record shift passdown
      </button>
      {surface}
    </>
  );
}

function beginDraft() {
  fireEvent.click(screen.getByRole("button", { name: "Record shift passdown" }));
  return screen.getByRole("dialog", { name: "Approve shift passdown" });
}

function editSummary() {
  fireEvent.change(screen.getByLabelText("What fixed it / shift handoff summary"), { target: { value: fix } });
}

function approve() {
  fireEvent.click(screen.getByRole("button", { name: "Approve & save passdown" }));
}

describe("native shift passdown", () => {
  it("opens one deterministic draft and sends one approved record despite repeated submits", async () => {
    let finish!: (value: ApiResponse) => void;
    mockRequest.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    mockRequest.mockResolvedValueOnce(response({ fixes: [savedFix], nextCursor: null, assetConfirmed: true }));

    render(<Notebook />);
    const dialog = beginDraft();
    beginDraft();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect((within(dialog).getByLabelText("Problem / symptom") as HTMLInputElement).value).toBe(symptom);
    // B13 F6: attachment count stays in the evidence display, never pre-filling the repair summary.
    expect((within(dialog).getByLabelText("What fixed it / shift handoff summary") as HTMLTextAreaElement).value).toBe("");
    expect(within(dialog).getByText("Job photos attached (1)")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Approve & save passdown" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(dialog.querySelector("form")!);
    expect((within(dialog).getByLabelText("Verification status") as HTMLSelectElement).value).toBe("unverified");
    expect(mockRequest).not.toHaveBeenCalled();

    editSummary();
    fireEvent.change(screen.getByLabelText("Verification status"), { target: { value: "pending_verification" } });
    const form = dialog.querySelector("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockRequest).toHaveBeenCalledWith(fixesPath, {
      method: "POST",
      idempotencyKey: expect.any(String),
      json: expect.objectContaining({
        clientRequestId: expect.any(String),
        sourceTurnId: null,
        recordMode: "direct_passdown",
        expectedAssetEntityId: "asset-a",
        symptom,
        fix,
        evidence: { citedPages: [], photoFileIds: ["photo-a"] },
        verificationStatus: "pending_verification",
        draftCorrections: [
          { field: "fix", draftValue: "", approvedValue: fix },
          { field: "verificationStatus", draftValue: "unverified", approvedValue: "pending_verification" },
        ],
      }),
    });

    await act(async () => finish(response({ fix: savedFix }, 201)));
    expect(screen.getByText("Shift passdown saved.")).toBeTruthy();
    expect(screen.getByText(fix)).toBeTruthy();
    expect(mockRequest).toHaveBeenLastCalledWith(`${fixesPath}?scope=asset`);
  });

  it("keeps the same request id after a lost response and accepts an idempotent replay", async () => {
    mockRequest.mockRejectedValueOnce(new ApiError("network", null, "response lost"));
    mockRequest.mockResolvedValueOnce(response({ fix: savedFix }));
    mockRequest.mockResolvedValueOnce(response({ fixes: [savedFix], assetConfirmed: true }));

    render(<Notebook />);
    beginDraft();
    editSummary();
    approve();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Shift passdown saved.")).toBeNull();
    approve();
    expect(await screen.findByText("Shift passdown saved.")).toBeTruthy();
    expect(mockRequest.mock.calls[0]).toEqual(mockRequest.mock.calls[1]);
  });

  it("keeps a draft after an unconfirmed-machine refusal and withholds saved fixes when access is denied", async () => {
    mockRequest.mockRejectedValueOnce(new ApiError("client", 409, "asset_not_confirmed"));
    mockRequest.mockRejectedValueOnce(new ApiError("forbidden", 403, "forbidden"));

    render(<Notebook />);
    beginDraft();
    editSummary();
    approve();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Confirm which machine/);
    expect(screen.queryByText("Shift passdown saved.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Saved passdowns" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/);
    expect(screen.queryByRole("list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to passdown draft" }));
    expect((screen.getByLabelText("What fixed it / shift handoff summary") as HTMLTextAreaElement).value).toBe(fix);
  });

  it("drops an old binding's save completion and never reports it in the new scope", async () => {
    let finish!: (value: ApiResponse) => void;
    mockRequest.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

    const mounted = render(<Notebook />);
    beginDraft();
    editSummary();
    approve();
    mounted.rerender(<Notebook binding="cv-102" />);
    beginDraft();
    await act(async () => finish(response({ fix: savedFix }, 201)));

    expect(screen.getByRole("dialog", { name: "Approve shift passdown" })).toBeTruthy();
    expect(screen.queryByText("Shift passdown saved.")).toBeNull();
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it("can pick up the cited OEM file and exact PDF page using only the saved record", async () => {
    mockRequest.mockResolvedValueOnce(response({ fixes: [savedFix], assetConfirmed: true }));
    const openPage = vi.fn();

    render(<Notebook onOpenPage={openPage} />);
    beginDraft();
    fireEvent.click(screen.getByRole("button", { name: "Saved passdowns" }));
    fireEvent.click(await screen.findByRole("button", { name: "CV-101 manual · p. 3" }));
    expect(openPage).toHaveBeenCalledWith(expect.objectContaining({ fileId: citedPage.fileId, page: 9 }));
    await waitFor(() => expect(mockRequest).toHaveBeenCalledTimes(1));
  });

  it("B13 F3: sends the draft-open expectedAssetEntityId and surfaces a server asset_binding_changed refusal", async () => {
    mockRequest.mockRejectedValueOnce(new ApiError("client", 409, "asset_binding_changed"));

    render(<Notebook expectedAssetEntityId="asset-a" />);
    beginDraft();
    editSummary();
    approve();

    expect((await screen.findByRole("alert")).textContent).toMatch(/machine changed/i);
    expect(screen.queryByText("Shift passdown saved.")).toBeNull();
    expect(mockRequest).toHaveBeenCalledWith(
      fixesPath,
      expect.objectContaining({
        json: expect.objectContaining({ expectedAssetEntityId: "asset-a" }),
      }),
    );
  });
});
