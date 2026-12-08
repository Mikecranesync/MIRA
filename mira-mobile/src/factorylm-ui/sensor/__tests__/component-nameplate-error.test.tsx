// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@capacitor/preferences", () => ({
  Preferences: { get: async () => ({ value: null }) },
}));

vi.mock("../../../screens/common", () => {
  throw new Error("The classic screen renderer is unavailable");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps the Sensor adapter independent of classic error presentation", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, "../ComponentNameplateFlow.tsx"), "utf8");
  const classicImports = source.match(/["'](?:\.\.\/)+(?:screens\/[^"']*|lib\/api-error-copy)["']/g);
  expect(classicImports ?? []).toEqual([]);
});

it("shows a recognition transport error when the classic renderer is unavailable", async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError("raw transport detail"));
  vi.stubGlobal("fetch", fetch);
  const { ComponentNameplateFlow } = await import("../ComponentNameplateFlow");

  render(
    <ComponentNameplateFlow
      notebookId="nb1"
      photo={new File(["photo"], "plate.jpg", { type: "image/jpeg" })}
      onDone={() => {}}
      onCancel={() => {}}
      onUploadInstead={() => {}}
    />,
  );

  expect((await screen.findByRole("alert")).textContent).toBe(
    "Network problem — check connectivity and retry.",
  );
  expect(fetch).toHaveBeenCalledWith(
    "/api/equipment-notebooks/nb1/nameplate/recognize/",
    expect.objectContaining({ method: "POST" }),
  );
  expect(screen.queryByText(/raw transport detail/)).toBeNull();
});

it("F3: shows the specific completeness reason and opens the PDF picker without changing the confirmed identity", async () => {
  const sha256 = "a".repeat(64);
  const reason = "Manual saved but left off — indexed text only covered 1 page. Add the full manual to this notebook.";
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-np",
          candidate: { manufacturer: "AutomationDirect", model: "GS11N-20P2" },
          manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev C", sha256 },
          rawObservation: null,
          visualObservations: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/nameplate/confirm/")) {
      return new Response(
        JSON.stringify({
          status: "reviewed_manual_unavailable",
          message: reason,
          manual: {
            fileId: "gs10-file",
            docId: "gs10-doc",
            filename: "GS10_incomplete.pdf",
            matchState: "candidate",
            enabledByDefault: false,
            indexed: true,
            chunkCount: 1,
          },
          candidate: {
            url: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf",
            title: "DURApulse GS10 Drive User Manual, Rev C",
            host: "cdn.automationdirect.com",
            validated: false,
            oemHost: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  const onUploadInstead = vi.fn();
  const { ComponentNameplateFlow } = await import("../ComponentNameplateFlow");

  render(
    <ComponentNameplateFlow
      notebookId="nb1"
      photo={new File(["photo"], "plate.jpg", { type: "image/jpeg" })}
      onDone={() => {}}
      onCancel={() => {}}
      onUploadInstead={onUploadInstead}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" }));
  expect(await screen.findByText(reason)).toBeTruthy();
  expect(screen.getByText(/Saved in Sources \(disabled\): GS10_incomplete\.pdf/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Upload a PDF instead" }));
  expect(onUploadInstead).toHaveBeenCalledTimes(1);
  // Confirm was sent only once with the unchanged identity; PDF picker opens directly from the failure state.
  expect(fetch).toHaveBeenCalledTimes(2);
});
