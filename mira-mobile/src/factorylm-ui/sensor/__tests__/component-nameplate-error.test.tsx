// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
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
