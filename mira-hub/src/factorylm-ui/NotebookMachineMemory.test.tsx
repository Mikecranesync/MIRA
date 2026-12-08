import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readNotebookStream, type PersistedTurn } from "@/components/equipment/notebook-chat-utils";
import type { NotebookMachineMemorySnapshot } from "@/lib/notebook-chat-types";
import { parseWorkOrderPrefill } from "@/app/(hub)/workorders/new/prefill";
import { NotebookMachineMemory } from "./NotebookMachineMemory";
import { machineMemoryForStream, turnsFromPersisted, type HubNotebookMeta } from "./to-interaction";

const OBSERVED_AT = "2026-12-06T16:05:00.000Z";
const EQUIPMENT_ID = "b3260803-610d-477b-99a1-6ceedf7f4f40";
const DIFF_ID = "351bfe0f-6e0a-4e4b-b57c-3263e334d68b";
const snapshot: NotebookMachineMemorySnapshot = {
  freshness: "live",
  observedAt: OBSERVED_AT,
  ageSeconds: 4,
  quality: "good",
  anomaly: "Conveyor torque above baseline",
  sourceRunDiffId: DIFF_ID,
  equipmentId: EQUIPMENT_ID,
};

async function readStream(memory: unknown, completed = true) {
  const frames = [{ kind: "evidence", machineMemory: memory }];
  const data = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  const terminal = completed ? 'data: {"kind":"status","status":"insufficient_evidence"}\n\n' : "";
  return readNotebookStream(new Response(data + terminal).body!.getReader(), () => {});
}

const meta: HubNotebookMeta = {
  notebookId: "nb-1",
  threadId: "thread-1",
  title: "Conveyor CV-101",
  asset: { id: "asset-key", name: "Conveyor CV-101" },
  identityConfirmed: true,
  capturedAt: OBSERVED_AT,
};

const persisted: PersistedTurn = {
  id: "answer-1",
  equipmentEntityId: "asset-key",
  question: "What changed?",
  answerStatus: "answered",
  answerText: "See the machine snapshot.",
  evidence: [{ kind: "notebook_live_machine_memory", snapshot }],
};

describe("Notebook machine memory", () => {
  it("consumes a marker-only snapshot on a complete stream and discards truncated or malformed evidence", async () => {
    expect(machineMemoryForStream(await readStream(snapshot))).toEqual(snapshot);
    expect(machineMemoryForStream(await readStream(snapshot, false))).toBeUndefined();
    expect(machineMemoryForStream(await readStream({ ...snapshot, freshness: "simulated" }))).toBeUndefined();
  });

  it("hydrates the snapshot only on its own saved assistant turn", () => {
    const [question, answer] = turnsFromPersisted(persisted, meta);
    expect(question).not.toHaveProperty("machineMemory");
    expect(answer).toMatchObject({ role: "assistant", machineMemory: snapshot });
    expect(turnsFromPersisted({ ...persisted, evidence: [] }, meta)[1]).not.toHaveProperty("machineMemory");
    expect(turnsFromPersisted({ ...persisted, answerStatus: "error" }, meta)[1]).not.toHaveProperty("machineMemory");
  });

  it("shows the capture time, reading age, quality and anomaly beside a prefilled draft link", () => {
    const html = renderToStaticMarkup(<NotebookMachineMemory snapshot={snapshot} canDraft />);
    expect(html).toContain("Live at capture");
    expect(html).toContain(`dateTime="${OBSERVED_AT}"`);
    expect(html).toContain("4 s old");
    expect(html).toContain("Good quality");
    expect(html).toContain("Draft Work Order");

    const href = html.match(/href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&") ?? "";
    const url = new URL(href, "https://example.test");
    expect(url.pathname).toMatch(/\/workorders\/new\/?$/);
    expect(parseWorkOrderPrefill(url.searchParams)).toEqual({
      title: snapshot.anomaly,
      description: expect.stringMatching(/^Telemetry snapshot captured at .+\nRecorded anomaly — Conveyor torque above baseline$/),
      sourceRunDiffId: DIFF_ID,
      equipmentId: EQUIPMENT_ID,
    });
  });

  it.each([
    ["stale", "Stale at capture"],
    ["unavailable", "Unavailable at capture"],
  ] as const)("shows %s freshness without showing a live anomaly or draft action", (freshness, label) => {
    const html = renderToStaticMarkup(<NotebookMachineMemory snapshot={{ ...snapshot, freshness }} canDraft />);
    expect(html).toContain(label);
    expect(html).not.toContain(snapshot.anomaly);
    expect(html).not.toContain("Draft Work Order");
  });

  it("keeps the anomaly visible while withholding the draft link if equipment is unmapped or authorization changed", () => {
    for (const html of [
      renderToStaticMarkup(<NotebookMachineMemory snapshot={{ ...snapshot, equipmentId: null }} canDraft />),
      renderToStaticMarkup(<NotebookMachineMemory snapshot={snapshot} canDraft={false} />),
    ]) {
      expect(html).toContain(snapshot.anomaly);
      expect(html).not.toContain("Draft Work Order");
    }
  });

  it("renders saved observation readings with their own value, age, quality and receipt time while accepting older snapshots (#6353 R2 F4)", async () => {
    const receivedAt = "2026-12-06T16:04:18.000Z";
    const withObs: NotebookMachineMemorySnapshot = {
      ...snapshot,
      ageSeconds: 42,
      observations: [{ tag: "Conveyor/torque_pct", value: "73", receivedAt, ageSeconds: 42, quality: "good" }],
    };
    expect(machineMemoryForStream(await readStream(withObs))).toEqual(withObs);
    expect(machineMemoryForStream(await readStream({ ...withObs, observations: [{ tag: "", value: "73" }] }))).toBeUndefined();
    const html = renderToStaticMarkup(<NotebookMachineMemory snapshot={withObs} canDraft />);
    expect(html).toContain("Conveyor/torque_pct");
    expect(html).toContain("= 73");
    expect(html).toContain("42 s old");
    expect(html).toContain(`dateTime="${receivedAt}"`);
    expect(html).toContain("Good quality");
  });
});
