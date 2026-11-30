/**
 * #6237: the web Hub shell shows the non-terminal energized-electrical warning (NFPA 70E: de-energize,
 * lock out, verify absence of voltage) on a FAILED answer, live and after reload. Before this, both
 * the live projection (`partsFromStream`, gated on `!nonAnswer`) and the saved one
 * (`turnsFromPersisted`, gated on `answerStatus !== "error"`) dropped every notice on a failed turn.
 * The phone showed the warning there; the web did not. A failed turn still makes no other claim
 * (no sources, basis or machine cards), and the warning is never rendered as a stop.
 *
 * Run: npx vitest run src/factorylm-ui/failed-turn-safety-notice.test.ts
 */
import { describe, expect, it } from "vitest";
import { readNotebookStream, type PersistedTurn, type StreamResult } from "@/components/equipment/notebook-chat-utils";
import type { EvidenceCitation } from "@/lib/notebook-chat-types";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";
import { partsFromStream, turnsFromPersisted, type HubNotebookMeta } from "./to-interaction";

const meta: HubNotebookMeta = {
  notebookId: "nb-1",
  threadId: "notebook-nb-1:thread-t-1",
  title: "Panel P-4",
  tenantId: "tenant-1",
  asset: { id: "asset-uuid-1", name: "PowerFlex 525", unsPath: "enterprise.garage.p4" },
  identityConfirmed: true,
  capturedAt: "2026-11-30T00:00:00.000Z",
};
const DIRECTIVE = { kind: "safety_notice" as const, trigger: ENERGIZED_ELECTRICAL_HAZARD };
const citation: EvidenceCitation = { citationId: "1", docId: "doc-1", sourceTitle: "520-UM001.pdf", page: 21, fileId: null, quote: "Remove power before servicing." };

type Part = { type: string; notice?: { severity: string } };
const warnings = (parts: readonly Part[]) => parts.filter((p) => p.type === "safety_notice").map((p) => p.notice?.severity);
const claims = (parts: readonly Part[]) => parts.filter((p) => ["source", "evidence_basis", "machine_evidence", "visual_observation", "followups"].includes(p.type));

function result(over: Partial<StreamResult & { statusMessage: string | null }> = {}) {
  return {
    content: "",
    citations: [citation],
    status: "error",
    basis: "oem_documentation",
    followups: ["Check the DC bus"],
    machineEvidence: null,
    visualEvidence: null,
    safetyNotice: null,
    hazardNotice: DIRECTIVE,
    sawStatus: true,
    statusMessage: null,
    ...over,
  } as StreamResult & { statusMessage: string | null };
}
const live = (r: ReturnType<typeof result>, opts: { stopped?: boolean } = {}) => partsFromStream(r, { turnId: "live-a", ...opts }) as Part[];

function saved(over: Partial<PersistedTurn>): PersistedTurn & { createdAt?: string } {
  return {
    id: "turn-1",
    question: "Clamp meter on L1 at 480 V with the cabinet open, is that OK?",
    answerStatus: "error",
    answerText: null,
    evidence: [] as unknown as PersistedTurn["evidence"],
    model: null,
    basis: null,
    ...over,
  } as PersistedTurn & { createdAt?: string };
}
const reloaded = (row: PersistedTurn & { createdAt?: string }) => turnsFromPersisted(row, meta).find((t) => t.role === "assistant")!;
const ev = (...entries: unknown[]) => entries as unknown as PersistedTurn["evidence"];

describe("#6237 live: a failed answer keeps the received energized warning", () => {
  for (const [label, r, opts] of [
    ["server error status", result(), {}],
    ["stream ended without status", result({ sawStatus: false, status: "" as never }), {}],
    ["technician stopped it", result({ status: "" as never, sawStatus: false }), { stopped: true }],
  ] as const) {
    it(`${label}: one warning, the failure, and no other claim`, () => {
      const parts = live(r, opts);
      expect(warnings(parts)).toEqual(["warning"]);
      expect(parts.some((p) => p.type === "error")).toBe(true);
      expect(claims(parts)).toEqual([]);
    });
  }

  it("through the real stream reader: a basis-less hazard frame then an error status", async () => {
    const frames = [
      { kind: "evidence", hazardEntries: [DIRECTIVE] },
      { kind: "status", status: "error", message: "I could not produce a clean reply this time. Please ask again." },
    ];
    const body = new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n").body!.getReader();
    const r = await readNotebookStream(body, () => {});
    expect(r.hazardNotice).toEqual(DIRECTIVE);
    const parts = partsFromStream(r as never, { turnId: "live-a" }) as Part[];
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
  });

  it("the warning leads the failed turn", () => {
    expect(live(result())[0].type).toBe("safety_notice");
  });

  it("control: a failed answer with no warning is unchanged", () => {
    const parts = live(result({ hazardNotice: null }));
    expect(parts).toEqual([{ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: true } }]);
  });
});

describe("#6237 reload: a saved failed answer keeps its energized warning", () => {
  for (const [label, row] of [
    ["provider failure", saved({ evidence: ev(DIRECTIVE, { kind: "provider_failure", reason: "all_providers_failed" }) })],
    ["output-hygiene rejection", saved({ evidence: ev(DIRECTIVE, { kind: "output_hygiene_failure", code: "unexpected_script" }) })],
    ["stopped with partial text", saved({ answerText: "Do not take", evidence: ev(DIRECTIVE, citation) })],
  ] as const) {
    it(`${label}: one warning, the failure, and no other claim`, () => {
      const turn = reloaded(row);
      expect(turn.lifecycle === "failed" || turn.lifecycle === "stopped").toBe(true);
      expect(warnings(turn.parts as Part[])).toEqual(["warning"]);
      expect((turn.parts as Part[]).some((p) => p.type === "error")).toBe(true);
      expect(claims(turn.parts as Part[])).toEqual([]);
      expect(turn.parts[0].type).toBe("safety_notice");
    });
  }

  it("live and reloaded failed turns show the same warning part", () => {
    const livePart = live(result()).find((p) => p.type === "safety_notice");
    const savedPart = (reloaded(saved({ evidence: ev(DIRECTIVE) })).parts as Part[]).find((p) => p.type === "safety_notice");
    expect(livePart).toBeDefined();
    expect(livePart).toEqual(savedPart);
  });

  it("a saved failed turn never renders a stop, even when a terminal notice was stored", () => {
    const turn = reloaded(saved({ evidence: ev(DIRECTIVE, { kind: "safety_notice", trigger: "safety_stop" }, { kind: "safety_stop", trigger: "loto" }) }));
    expect(warnings(turn.parts as Part[])).not.toContain("stop");
    expect(turn.lifecycle).toBe("failed");
  });

  it("control: a saved failure with no warning is unchanged", () => {
    const turn = reloaded(saved({ evidence: ev() }));
    expect(turn.parts).toEqual([{ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: false } }]);
  });
});
