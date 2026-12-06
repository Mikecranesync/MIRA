/**
 * #6240 R1 F2: the Hub keeps the energized-electrical warning (NFPA 70E) when the stream ends
 * before any answer text or status. The route sends the directive in its evidence frame. Before
 * this, the warning was lost on all three ways an interrupted stream ends:
 *   - a clean close: the host's retention check ignored the directive, so no turn was kept;
 *   - a reset or network error: the reader's thrown error carried only text and a hard stop;
 *   - Stop: the stopped result reset the directive to null.
 * Every exit now keeps exactly one warning-severity notice and still makes no evidence claim.
 *
 * Run: npx vitest run src/factorylm-ui/interrupted-directive-6240.test.ts
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readNotebookStream } from "@/components/equipment/notebook-chat-utils";
import { ENERGIZED_ELECTRICAL_HAZARD } from "@/lib/safety-classifier";
import { interruptionHasContent, retainedStreamInterruption, settledStreamExit } from "./hub-host-logic";
import { partsFromStream } from "./to-interaction";

const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const DIRECTIVE_FRAMES = [
  frame({ kind: "sources", citations: [{ citationId: "1", docId: "doc-1", sourceTitle: "520-UM001.pdf", page: 21, fileId: null, quote: "Remove power." }] }),
  frame({ kind: "evidence", basis: "oem_documentation", hazardEntries: [{ kind: "safety_notice", trigger: ENERGIZED_ELECTRICAL_HAZARD }] }),
];
const PLAIN_FRAMES = [frame({ kind: "sources", citations: [] })];

/** A body that delivers `chunks`, then ends the way `end` says. */
function body(chunks: string[], end: "close" | "reset" | "abort"): ReadableStreamDefaultReader<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (i < chunks.length) return ctl.enqueue(enc.encode(chunks[i++]));
      if (end === "close") ctl.close();
      else if (end === "reset") ctl.error(new TypeError("network connection was reset"));
      else ctl.error(new DOMException("The user aborted a request.", "AbortError"));
    },
  }).getReader();
}

async function readThrown(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  try {
    await readNotebookStream(reader, () => {});
  } catch (e) {
    return e;
  }
  throw new Error("the stream was expected to throw");
}

type Part = { type: string; notice?: { severity: string } };
const warnings = (parts: readonly Part[]) => parts.filter((p) => p.type === "safety_notice").map((p) => p.notice?.severity);
const claims = (parts: readonly Part[]) =>
  parts.filter((p) => ["source", "evidence_basis", "machine_evidence", "visual_observation", "followups"].includes(p.type));

describe("#6240 R1 F2: a stream that closes after the warning, before any text or status", () => {
  it("is kept as a failed turn showing one warning and no evidence", async () => {
    const result = await readNotebookStream(body(DIRECTIVE_FRAMES, "close"), () => {});
    const exit = settledStreamExit(result, false);
    expect(exit.stopped).toBe(false);
    expect(exit.retain).toBe(true);
    const parts = partsFromStream(exit.observed, { turnId: "t-a" }) as Part[];
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
  });

  it("control: a stream that closes with nothing is still not kept", async () => {
    const result = await readNotebookStream(body(PLAIN_FRAMES, "close"), () => {});
    expect(settledStreamExit(result, false).retain).toBe(false);
  });
});

describe("#6240 R1 F2: Stop after the warning", () => {
  it("a buffered reader that ends after Stop keeps the warning on the stopped result", async () => {
    const result = await readNotebookStream(body(DIRECTIVE_FRAMES, "close"), () => {});
    const exit = settledStreamExit(result, true);
    expect(exit.stopped).toBe(true);
    expect(exit.retain).toBe(true);
    expect(exit.observed.hazardNotice?.trigger).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    const parts = partsFromStream(exit.observed, { turnId: "t-a", stopped: true }) as Part[];
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
  });

  it("a read that rejects with AbortError keeps the warning on the stopped result", async () => {
    const err = await readThrown(body(DIRECTIVE_FRAMES, "abort"));
    const retained = retainedStreamInterruption(err);
    expect(retained?.stopped).toBe(true);
    expect(retained?.result.hazardNotice?.trigger).toBe(ENERGIZED_ELECTRICAL_HAZARD);
    expect(retained && interruptionHasContent(retained.result)).toBe(true);
    const parts = partsFromStream(retained!.result, { turnId: "t-a", stopped: true }) as Part[];
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
  });
});

describe("#6240 R1 F2: a reset or network error after the warning", () => {
  it("keeps a failed (not stopped) turn with one warning and no evidence", async () => {
    const err = await readThrown(body(DIRECTIVE_FRAMES, "reset"));
    const retained = retainedStreamInterruption(err);
    expect(retained).not.toBeNull();
    expect(retained!.stopped).toBe(false);
    expect(interruptionHasContent(retained!.result)).toBe(true);
    const parts = partsFromStream(retained!.result, { turnId: "t-a" }) as Part[];
    expect(warnings(parts)).toEqual(["warning"]);
    expect(claims(parts)).toEqual([]);
  });

  it("control: a reset with no warning keeps nothing", async () => {
    const err = await readThrown(body(PLAIN_FRAMES, "reset"));
    expect(retainedStreamInterruption(err)).toBeNull();
  });
});

describe("#6240 R1 F2: the host send path uses these decisions", () => {
  const host = readFileSync(new URL("./hub-host.tsx", import.meta.url), "utf8");
  const start = host.indexOf("const retainExchange = (result: CompatibleStreamResult");
  // The send handler from its retention helper through its catch branch.
  const send = host.slice(start, host.indexOf("if (!ownsVisibleSend()) {\n        dropOutgoing(outgoingId);", start));

  it("a read that ends without throwing goes through settledStreamExit", () => {
    expect(send).toContain("settledStreamExit(result, ctrl.signal.aborted)");
    expect(send).not.toContain("observed.sawStatus || observed.content || observed.safetyNotice");
  });

  it("Stop and a retained interruption keep an exchange that holds only the warning", () => {
    expect(send).toContain("responseStarted || interruptionHasContent(result)");
    expect(send).toContain("retained && interruptionHasContent(retained.result)");
  });
});
