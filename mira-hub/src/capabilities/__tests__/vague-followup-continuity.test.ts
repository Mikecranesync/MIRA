/**
 * Vague Turn-2 follow-up continuity tests (Dec 6 staging walk: PowerFlex 525 F004 ->
 * "ok so what do i do first"; #6106: non-ID technical turn -> "huh so wat do i do then").
 *
 * Covers:
 *  - Query augmentation (`buildRetrievalQuery`, `buildTopicHint`, `isBareReferentialFollowup`)
 *  - Non-F-prefix fault codes carried from Turn 1 (`ovA`)
 *  - Topic switches not polluted by previous fault codes
 *  - `retrieveNodeChunks` bare-followup focus: rare-term, OR fallback, question-IDF,
 *    and max-rank deduplication across exact-token (rank 0) + OR lexical passes so
 *    the carried fault page outranks generic "OK"/"first" manual pages.
 *  - Control: topic-naming follow-ups ("where do I find it on the keypad?") still
 *    run their message-native OR pass.
 *
 * Run: npx vitest run src/capabilities/__tests__/vague-followup-continuity.test.ts
 */
import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import {
  buildRetrievalQuery,
  buildTopicHint,
  isBareReferentialFollowup,
  isReferentialFollowup,
  type ChatHistoryTurn,
} from "@/lib/notebook-query";
import { retrieveNodeChunks } from "@/lib/manual-rag";

function nodeRow(overrides: Record<string, unknown> = {}) {
  return {
    content: "PowerFlex 525 User Manual",
    doc_id: "d-1",
    source_url: null,
    source_page: 1,
    page_start: 1,
    page_label: null,
    page_chunk_order: "0",
    section_path: null,
    filename: "PF525.pdf",
    table_models: null,
    table_unqualified: null,
    table_scope: null,
    table_header: null,
    document_heading: "PowerFlex 525 Adjustable Frequency AC Drive User Manual",
    verified: true,
    lexemes: [],
    rank: 0.5,
    ...overrides,
  };
}

describe("vague Turn-2 follow-ups — query & topic continuity", () => {
  it("augments 'ok so what do i do first' after PowerFlex 525 F004 with F004", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "pf525 throwing f004" },
      { role: "assistant", content: "F004 UnderVoltage — DC bus voltage fell below the minimum value. [1]" },
    ];
    expect(isBareReferentialFollowup("ok so what do i do first")).toBe(true);
    const q = buildRetrievalQuery("ok so what do i do first", history);
    expect(q.startsWith("ok so what do i do first")).toBe(true);
    expect(q).toMatch(/\bf004\b/i);
    expect(buildTopicHint("ok so what do i do first", history)).toMatch(/\bf004\b/i);
  });

  it("recognizes and augments 'huh so wat do i do then' after a non-ID technical turn (#6106)", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "can the output card drive a 800 ohm valve positioner on 4-20" },
      { role: "assistant", content: "No, the AMO 0210 current output supports a maximum load of 600 ohms. [1]" },
    ];
    expect(isReferentialFollowup("huh so wat do i do then")).toBe(true);
    expect(isBareReferentialFollowup("huh so wat do i do then")).toBe(true);
    const q = buildRetrievalQuery("huh so wat do i do then", history);
    expect(q.startsWith("huh so wat do i do then")).toBe(true);
    expect(q.toLowerCase()).toMatch(/valve|positioner|800|output|600/);
    expect(buildTopicHint("huh so wat do i do then", history).toLowerCase()).toMatch(/valve|positioner|800|output|600/);
  });

  it("carries non-F-prefix fault codes (ovA) into a vague follow-up", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "what does fault ovA mean on this drive" },
      { role: "assistant", content: "ovA is over-voltage during acceleration. [1]" },
    ];
    expect(buildRetrievalQuery("ok so what do i do first", history)).toContain("ovA");
  });

  it("does not pollute a topic switch to a new fault code with the previous fault code", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "pf525 throwing f004" },
      { role: "assistant", content: "F004 UnderVoltage — DC bus voltage fell below the minimum value. [1]" },
    ];
    expect(isBareReferentialFollowup("what about F005?")).toBe(false);
    expect(buildRetrievalQuery("what about F005?", history)).toBe("what about F005?");
  });
});

describe("retrieveNodeChunks — bare referential follow-up keeps carried fault subject", () => {
  it("uses the augmented query for rare-term, OR fallback, and question-IDF so F004 outranks generic 'OK'/'first' pages", async () => {
    const RAW = "ok so what do i do first";
    const AUG = "ok so what do i do first f004";
    const okPages = [11, 12, 13, 14, 15, 16].map((p) =>
      nodeRow({
        content: `Press OK to confirm the menu selection. First verify mounting clearance on step ${p}.`,
        source_page: p,
        page_start: p,
        rank: 0.9,
        lexemes: ["ok", "first", "press", "menu", "mount"],
      }),
    );
    const f004Page = nodeRow({
      content: "F004 UnderVoltage: DC bus voltage fell below the minimum value. Monitor the incoming AC line for low voltage or line power interruption.",
      source_page: 160,
      page_start: 160,
      rank: 0,
      lexemes: ["f004", "undervoltag", "dc", "bus", "voltag", "line"],
    });
    const calls: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        // Question IDF lookup
        if (sql.includes("AS names_document")) {
          const qText = String(params[1] ?? "").toLowerCase();
          return {
            rows: [
              { lex: "ok", df: 40, n: 200, names_document: false },
              { lex: "first", df: 35, n: 200, names_document: false },
              ...(qText.includes("f004") ? [{ lex: "f004", df: 2, n: 200, names_document: false }] : []),
            ],
          };
        }
        // Rare-term pass
        if (sql.includes("string_agg(quote_literal(lex)")) {
          const qText = String(params[1] ?? "").toLowerCase();
          return { rows: qText.includes("f004") ? [f004Page, ...okPages.slice(0, 2)] : okPages };
        }
        // Exact ILIKE lane (emits rank 0)
        if (sql.includes("ILIKE ANY")) {
          return { rows: [f004Page] };
        }
        // OR pass (scores F004 non-zero after rank-0 exact insert)
        if (sql.includes("replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')")) {
          const qText = String(params[1] ?? "").toLowerCase();
          return { rows: qText.includes("f004") ? [{ ...f004Page, rank: 0.8 }, ...okPages] : okPages };
        }
        // AND pass -> 0 rows because no manual page contains both "ok" and "f004"
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    const out = await retrieveNodeChunks(client, "t-1", AUG, {
      nodeId: "n-1",
      unsPath: null,
      topK: 6,
      docIds: ["d-1"],
      validatedDocScope: true,
      rawQuery: RAW,
    });

    expect(out.map((c) => c.sourcePage)).toContain(160);
    expect(out[0]?.sourcePage).toBe(160);

    const rareCall = calls.find((c) => c.sql.includes("string_agg(quote_literal(lex)"));
    expect(String(rareCall?.params[1] ?? "")).toContain("f004");

    const idfCall = calls.find((c) => c.sql.includes("AS names_document"));
    expect(String(idfCall?.params[1] ?? "")).toContain("f004");

    const orCalls = calls.filter((c) => c.sql.includes("replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')"));
    expect(orCalls.some((c) => String(c.params[1] ?? "").includes("f004"))).toBe(true);
    expect(orCalls.some((c) => String(c.params[1] ?? "") === RAW)).toBe(false);
  });

  it("control: a follow-up that names its own topic ('keypad') still runs its message-native OR pass", async () => {
    const RAW = "where do I find it on the keypad?";
    const AUG = "where do I find it on the keypad? P042";
    const keypadPage = nodeRow({
      content: "Viewing and Editing Parameters on the integral keypad. Press Sel and Enter.",
      source_page: 18,
      page_start: 18,
      rank: 0.9,
      lexemes: ["keypad", "paramet", "press", "enter"],
    });
    const calls: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')")) {
          return { rows: [keypadPage] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    await retrieveNodeChunks(client, "t-1", AUG, {
      nodeId: "n-1",
      unsPath: null,
      topK: 6,
      docIds: ["d-1"],
      validatedDocScope: true,
      rawQuery: RAW,
    });

    const orCalls = calls.filter((c) => c.sql.includes("replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')"));
    expect(orCalls.some((c) => String(c.params[1] ?? "") === RAW)).toBe(true);
  });
});
