// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SensorSheet } from "../SensorSheet";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api/client")>(),
  request,
}));
vi.mock("../../api/resources", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api/resources")>(),
  getAssetHistory: vi.fn().mockResolvedValue({ ok: false, reason: "no_fault_window" }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function sheet(entityId: string) {
  return (
    <SensorSheet
      notebook={{
        id: "notebook", displayName: "CV-101",
        asset: { entityId, name: "Conveyor", assetTag: "CV-101", selectedVia: "manual_entry", confirmedAt: null, confirmedBy: null },
      }}
      onClose={vi.fn()} onChanged={vi.fn()} onAsk={vi.fn()}
      onOpenNotebook={vi.fn()} onUploadInstead={vi.fn()}
    />
  );
}

function sample(torquePct: number, speedRpm: number) {
  return { data: { sample: { at: new Date().toISOString(), torquePct, speedRpm } } };
}

it("polls the bound asset at 1 Hz in Replay, graphs both units, and stops on leaving", async () => {
  request.mockImplementation(async () => sample(5.5, 0));
  render(sheet("asset&1"));
  expect(request).not.toHaveBeenCalled();

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "REPLAY" })));
  expect(request).toHaveBeenCalledWith(
    "/api/assets/asset%261/machine-memory?view=live-trend",
    { method: "GET", timeoutMs: 2500 },
  );
  expect(screen.getByText("Live")).toBeTruthy();
  expect(screen.getByText("5.5 %")).toBeTruthy();
  expect(screen.getByText("0 RPM")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Torque % trend" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "Speed RPM trend" })).toBeTruthy();

  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "← Modes" }));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(request).toHaveBeenCalledTimes(2);
});

it("marks a hung or unavailable poll stale and discards samples on asset switch", async () => {
  request.mockImplementationOnce(async () => sample(8, 1200));
  let finish: (value: ReturnType<typeof sample>) => void = () => {};
  request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  request.mockResolvedValue({ data: { sample: null } });
  const view = render(sheet("one"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "REPLAY" })));

  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Stale")).toBeTruthy();

  await act(async () => view.rerender(sheet("two")));
  await act(async () => finish(sample(99, 1800)));
  expect(screen.getByText("Stale")).toBeTruthy();
  expect(screen.queryByText("99 %")).toBeNull();
  expect(screen.queryByRole("img", { name: "Torque % trend" })).toBeNull();
});
