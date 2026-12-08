import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { buildGroundedContext, chunksToSources, retrieveNodeChunks } from "@/lib/manual-rag";
import { relevantQuoteWindow } from "@/lib/quote-window";
import { siblingSerialInterfaceAnswer, siblingSerialInterfaceQuestion } from "@/capabilities/sibling-serial-interface";
import { pageWithTables, type LayoutItem } from "@/capabilities/table-rows";

vi.mock("@/capabilities/observability/tracing", () => ({ setSpanAttrs: vi.fn() }));

const QUESTION = "EL6001 vs EL6021, which is the 485 one?";
const TENANT = "test-tenant";
const FAMILY = "EL600x, EL602x | Serial Interface Terminals";
const row = (doc: string, page: number, content: string, models: string[], cover = FAMILY) => ({
  doc_id: doc,
  source_url: `node-doc/${doc}`,
  filename: `${doc}.pdf`,
  source_page: page,
  page_start: page,
  document_heading: cover,
  content,
  table_models: models,
  rank: 1,
});

async function lookup(rows: ReturnType<typeof row>[]) {
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (!sql.includes("ts_rank_cd")) return { rows: [] };
    const terms = String(args[1]).toLowerCase().split(/\s+/);
    const docs = args[4] as string[];
    return { rows: rows.filter((r) => docs.includes(r.doc_id) && terms.every((term) => r.content.toLowerCase().includes(term))) };
  });
  const chunks = await retrieveNodeChunks({ query } as unknown as PoolClient, TENANT, QUESTION, {
    nodeId: "notebook",
    unsPath: null,
    docIds: [...new Set(rows.filter((r) => r.doc_id !== "unselected").map((r) => r.doc_id))],
    rawQuery: QUESTION,
    serialInterfaceComparison: true,
    validatedDocScope: true,
  });
  return { chunks, query };
}

describe("G01 sibling serial interface comparison", () => {
  it.each([
    QUESTION,
    "Between the Beckhoff EL6001 and EL6021 terminals, which model supports RS-485?",
    "For EL6001 versus EL6021, which terminal uses RS 485?",
    "Please tell me which of the EL6001 and EL6021 terminals supports RS-485?",
  ])("keeps a standalone comparison deterministic for %s", (question) => {
    expect(siblingSerialInterfaceQuestion(question)?.map(({ key }) => key)).toEqual(["EL6001", "EL6021"]);
  });

  it.each([
    "Explain both baud rates for EL6001 and EL6021 and then tell me which one supports RS-485?",
    "For EL6001 and EL6021, compare their baud rates, which one supports RS-485?",
    "EL6001 vs EL6021, list their baud rates and which terminal uses RS485?",
  ])("leaves a compound comparison to the ordinary answer path for %s", (question) => {
    expect(siblingSerialInterfaceQuestion(question)).toBeNull();
  });

  it("looks up each exact model and retains its own source page", async () => {
    const { chunks, query } = await lookup([
      row("terminal-rs422-485", 13, "EL6021: Level interface RS485/422", ["EL6021"], "EL6021 Serial Interface Terminal"),
      row("terminal-rs232", 8, "EL6001: Level interface RS232", ["EL6001"], "EL6001 Serial Interface Terminal"),
      row("terminal-rs422-485", 2, "EL6001 and EL6021 are serial interface terminals. RS232 or RS485.", []),
      row("line-device", 4, "EL6021-0021: Level interface RS485/422", ["EL60210021"]),
      row("unselected", 7, "EL6021: Level interface RS232", ["EL6021"]),
    ]);
    expect(query.mock.calls.filter(([sql]) => sql.includes("ts_rank_cd")).map(([, args]) => args?.[1]))
      .toEqual(expect.arrayContaining(["EL6001 interface", "EL6021 interface"]));
    expect(chunksToSources(chunks).map((s) => s.page)).toEqual([8, 13]);
    expect(buildGroundedContext(chunks)).toMatch(/\[1\][^]*EL6001: Level interface RS232[^]*\[2\][^]*EL6021: Level interface RS485\/422/);
  });

  it("uses both qualified columns of the same manual page and one citation", async () => {
    // Beckhoff Serial Interface Terminals v6.2.0 §3.1.2, p.15, reduced to two rows.
    const grid = [
      ["Technical data", "EL6001", "EL6021"],
      ["Data transfer channels", "TxD and RxD, full duplex", "TxD and RxD, full/half duplex"],
      ["Level interface", "RS232", "RS485/422"],
    ].flatMap((cells, line) => cells.map((str, column): LayoutItem => ({
      str, x: [40, 190, 355][column], y: 700 - line * 13, w: str.length * 4, size: 9,
    })));
    const parsed = pageWithTables(grid);
    expect(parsed?.chunks.map(({ models, unqualified }) => ({ models, unqualified }))).toEqual([
      { models: ["EL6001"], unqualified: false },
      { models: ["EL6021"], unqualified: false },
    ]);
    const { chunks } = await lookup(parsed!.chunks.map((chunk) => row("family", 15, chunk.text, chunk.models)));
    expect(chunksToSources(chunks).map((s) => s.page)).toEqual([15]);
    expect(buildGroundedContext(chunks)).toContain("EL6001: Level interface RS232");
    expect(buildGroundedContext(chunks)).toContain("EL6021: Level interface RS485/422");
  });

  it("retains each verified interface when qualified evidence shares a physical page", async () => {
    const { chunks } = await lookup([
      row("family", 15, "Interface: RS232 (EL6001), RS232 (EL6021)", ["EL6001"]),
      row("family", 15, "EL6021: Level interface RS485/422", ["EL6021"]),
    ]);

    expect(chunksToSources(chunks).map((source) => source.page)).toEqual([15]);
    expect(siblingSerialInterfaceAnswer(QUESTION, chunks)).toBe(
      "**EL6001** uses RS-232 [1].\n\n**EL6021** uses RS-485 / RS-422 [1].",
    );
    const quote = relevantQuoteWindow(chunks[0].content, QUESTION);
    expect(quote).toContain("EL6021: Level interface RS485/422");
    expect(quote).not.toContain("RS232 (EL6021)");
  });

  it("keeps the absent model unverified and never attributes an unresolved column", async () => {
    const { chunks } = await lookup([
      row("family", 13, "EL6021: Level interface RS485/422", ["EL6021"]),
      {
        ...row("family", 2, "EL6001: Level interface RS485/422", ["EL6001"]),
        table_unqualified: true,
      } as ReturnType<typeof row>,
      row("family", 3, "EL6001 and EL6021 are serial interface terminals. Level interface: RS232 or RS485.", []),
    ]);
    expect(chunksToSources(chunks).map((s) => s.page)).toEqual([13]);
    const answer = siblingSerialInterfaceAnswer(QUESTION, chunks);
    expect(answer).toContain("The selected pages don’t verify the interface for **EL6001**.");
    expect(answer).toContain("**EL6021** uses RS-485 / RS-422 [1].");
  });

  it("reads a complete legacy interface row under its own header", async () => {
    const { chunks } = await lookup([
      row("family", 15, "Technical data EL6001 EL6021\nData transfer channels TxD and RxD\nData buffer 864 byte\nEL6001 from FW08: 250 byte transmit buffer\nLevel interface RS232 RS485/422", []),
      row("family", 2, "EL6001 EL6021\nAn unrelated section\nLevel interface RS485 RS232", []),
    ]);
    expect(chunks).toMatchObject([{ sourcePage: 15, content: "Technical data EL6001 EL6021\nLevel interface RS232 RS485/422" }]);
    expect(siblingSerialInterfaceAnswer(QUESTION, chunks)).toContain("**EL6021** uses RS-485 / RS-422 [1].");
  });

  it("does not recover a contradicted value from a page retained for the other model", async () => {
    const { chunks } = await lookup([
      row("family", 15, "Interface: RS232 (EL6001), RS485/422 (EL6021)", []),
      row("family", 18, "EL6021: Level interface RS232", ["EL6021"]),
    ]);
    const answer = siblingSerialInterfaceAnswer(QUESTION, chunks);
    expect(answer).toContain("**EL6001** uses RS-232 [1].");
    expect(answer).toContain("The selected pages don’t verify the interface for **EL6021**.");
  });
});
