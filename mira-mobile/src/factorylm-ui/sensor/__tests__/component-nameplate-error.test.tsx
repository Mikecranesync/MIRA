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

it("F6: requires explicit conflict resolution before confirming when OCR and vision disagree", async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-conflict",
          candidate: { manufacturer: "AutomationDirect.com", model: "GS11N\u201120P2 \u20115" },
          conflictingReadings: [
            { field: "model", anchored: "GS11N\u201120P2 \u20115", provider: "GS11N-2OP2\u20115" },
          ],
          rawObservation: null,
          visualObservations: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/nameplate/confirm/")) {
      return new Response(
        JSON.stringify({
          status: "complete",
          manual: {
            fileId: "m-1",
            docId: "d-1",
            filename: "GS10.pdf",
            matchState: "verified",
            indexed: true,
          },
          candidate: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url} (${init?.method ?? "GET"})`);
  });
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

  const ocrChoice = await screen.findByRole("button", { name: "Use OCR reading: GS11N\u201120P2 \u20115" });
  const visionChoice = screen.getByRole("button", { name: "Use vision reading: GS11N-2OP2\u20115" });
  const submitButton = screen.getByRole("button", { name: "Find the manual for this component" }) as HTMLButtonElement;
  expect(ocrChoice).toBeTruthy();
  expect(visionChoice).toBeTruthy();
  expect(submitButton.disabled).toBe(true);

  fireEvent.click(submitButton);
  expect(fetch).toHaveBeenCalledTimes(1);

  fireEvent.click(visionChoice);
  expect(submitButton.disabled).toBe(false);
  fireEvent.click(submitButton);

  expect(await screen.findByText(/GS10\.pdf is now a searchable source in this notebook\./)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
  const confirmBody = JSON.parse(String(fetch.mock.calls[1][1]?.body ?? "{}"));
  expect(confirmBody.identity.model).toBe("GS11N-2OP2\u20115");
});

it("F7: recovers from staleSuggestion error when tapping the replacement reviewed manual button", async () => {
  const oldSha = "a".repeat(64);
  const newSha = "b".repeat(64);
  let confirmCalls = 0;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-stale",
          candidate: { manufacturer: "AutomationDirect", model: "GS11N-20P2" },
          manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev C", sha256: oldSha },
          rawObservation: null,
          visualObservations: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/nameplate/confirm/")) {
      confirmCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (confirmCalls === 1) {
        expect(body.reviewedManualSha256).toBe(oldSha);
        return new Response(
          JSON.stringify({
            status: "reviewed_manual_unavailable",
            staleSuggestion: true,
            message: "A newer reviewed manual is available for this nameplate. Refresh to attach the current manual.",
            manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev D", sha256: newSha },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      expect(body.reviewedManualSha256).toBe(newSha);
      return new Response(
        JSON.stringify({
          status: "complete",
          manual: {
            fileId: "gs10-v2-file",
            docId: "gs10-v2-doc",
            filename: "GS10_v2.pdf",
            matchState: "verified",
            indexed: true,
            chunkCount: 120,
          },
          candidate: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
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

  fireEvent.click(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" }));
  const replacementBtn = await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" });
  fireEvent.click(replacementBtn);

  expect(await screen.findByText(/GS10_v2\.pdf is now a searchable source in this notebook\./)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" })).toBeNull();
  expect(confirmCalls).toBe(2);
});

it.each([
  {
    label: "missing source row",
    sourceProjection: { present: false, searchable: false, disabled: false },
    message: "The manual could not be verified as a searchable source in this notebook. Try again or upload a PDF instead.",
  },
  {
    label: "present enabled unsearchable source row",
    sourceProjection: { present: true, searchable: false, disabled: false },
    message: "The manual is listed in Sources, but it is not searchable yet. Retry in a moment or upload a PDF instead.",
  },
])("F8: does not claim Saved in Sources (disabled) or success for $label", async ({ sourceProjection, message }) => {
  const sha256 = "c".repeat(64);
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-proj",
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
          message,
          sourceProjection,
          manual: {
            fileId: "gs10-file",
            docId: "gs10-doc",
            filename: "GS10.pdf",
            matchState: "verified",
            enabledByDefault: false,
            indexed: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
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

  fireEvent.click(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByText(/Saved in Sources \(disabled\)/)).toBeNull();
  expect(screen.queryByText(/is now a searchable source in this notebook\./)).toBeNull();
});

it("F9: retains replacement manual digest across transport retry exhaustion and never reoffers the obsolete digest", async () => {
  const oldSha = "a".repeat(64);
  const newSha = "b".repeat(64);
  const sentDigests: Array<string | undefined> = [];
  let confirmAttempts = 0;

  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-f9",
          candidate: { manufacturer: "AutomationDirect", model: "GS11N-20P2" },
          manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev C", sha256: oldSha },
          rawObservation: null,
          visualObservations: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/nameplate/confirm/")) {
      confirmAttempts += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      sentDigests.push(body.reviewedManualSha256);
      if (confirmAttempts === 1) {
        return new Response(
          JSON.stringify({
            status: "reviewed_manual_unavailable",
            staleSuggestion: true,
            message: "A newer reviewed manual is available for this nameplate.",
            manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev D", sha256: newSha },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Request 2 (attempts 2 and 3 — initial try + keyed mutation retry): exhaust transport retries.
      if (confirmAttempts <= 3) {
        throw new TypeError("network down");
      }
      return new Response(
        JSON.stringify({
          status: "complete",
          manual: {
            fileId: "gs10-v2-file",
            docId: "gs10-v2-doc",
            filename: "GS10_v2.pdf",
            matchState: "verified",
            indexed: true,
            chunkCount: 120,
          },
          candidate: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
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

  // 1. Submit initial stale offer A -> server returns replacement B.
  fireEvent.click(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" }));
  const replacementBtn = await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" });

  // 2. Tap B -> exhausts transport retries.
  fireEvent.click(replacementBtn);
  expect(await screen.findByText("Network problem — check connectivity and retry.")).toBeTruthy();

  // Error screen must still offer B directly and NEVER reoffer A.
  expect(screen.getByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" })).toBeNull();

  // 3. Edit details and return to the same identity -> still offers B, NEVER A.
  fireEvent.click(screen.getByRole("button", { name: "Edit the details and try again" }));
  expect(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" })).toBeNull();

  // Changing identity invalidates the suggestion until returning to the bound identity.
  const modelInput = screen.getByLabelText("Model") as HTMLInputElement;
  fireEvent.change(modelInput, { target: { value: "GS11N-20P5" } });
  expect(screen.queryByRole("button", { name: /Attach DURApulse/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Find the manual for this component" })).toBeTruthy();

  // Returning to the original identity still never reoffers obsolete A.
  fireEvent.change(modelInput, { target: { value: "GS11N-20P2" } });
  expect(screen.queryByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" })).toBeNull();
  const retryFromForm = screen.getByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev D" });

  // 4. Retry sends B directly and completes.
  fireEvent.click(retryFromForm);
  expect(await screen.findByText(/GS10_v2\.pdf is now a searchable source in this notebook\./)).toBeTruthy();
  expect(sentDigests).toEqual([oldSha, newSha, newSha, newSha]);
});

it("F9 withdrawn: never reoffers obsolete manual when the server withdraws the stale suggestion", async () => {
  const oldSha = "a".repeat(64);
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("/nameplate/recognize/")) {
      return new Response(
        JSON.stringify({
          fileId: "f-f9-withdraw",
          candidate: { manufacturer: "AutomationDirect", model: "GS11N-20P2" },
          manualSuggestion: { title: "DURApulse GS10 Drive User Manual, Rev C", sha256: oldSha },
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
          staleSuggestion: true,
          message: "This reviewed manual is no longer available for this nameplate.",
          manualSuggestion: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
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

  fireEvent.click(await screen.findByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" }));
  expect(await screen.findByText(/no longer available/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Attach DURApulse/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Edit the details and try again" }));
  expect(await screen.findByRole("button", { name: "Find the manual for this component" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attach DURApulse GS10 Drive User Manual, Rev C" })).toBeNull();
});
