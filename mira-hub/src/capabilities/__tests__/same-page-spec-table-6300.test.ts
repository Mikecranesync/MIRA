/**
 * #6300 — Complete partially retrieved dense spec-table pages by pulling
 * admitted same-page sibling chunks, and keep single-newline spec rows intact
 * during ingest chunking.
 */
import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { retrieveSamePageSiblingChunks } from "../referenced-pages";
import { buildGroundedContext, chunksToSources, type ManualChunk } from "@/lib/manual-rag";
import { chunkText } from "@/lib/node-knowledge-ingest";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DOC_A = "33333333-3333-4333-8333-333333333333";
const URL_A = "s7-1200-excerpt.pdf";

const sm1232TopChunk: ManualChunk = {
  content: "SM 1232 AQ 2 x 14 bit — Diagnostics and overflow/underflow\nIn overflow or underflow, outputs take the substitute value of STOP mode.",
  docId: DOC_A,
  sourceUrl: URL_A,
  sourcePage: 6,
  pageLabel: "1240",
  title: "S7-1200 System Manual",
  manufacturer: "Siemens",
  modelNumber: "SM 1232",
  rank: 1,
  verified: true,
  chunkIndex: null,
};

const SM1232_POWER_ISOLATION_ROW =
  "Power dissipation: 1.8 W\nCurrent consumption (SM bus): 80 mA\nCurrent consumption (24 V DC, no load): 45 mA\nIsolation (field side to logic): None\nIsolation (24 V to output): None";
const SM1232_RUN_TO_STOP_ROW =
  "Behavior on RUN to STOP: Last value or substitute value (default value 0)";

function fakeClient(rows: Array<Record<string, unknown>>) {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("SET LOCAL")) return { rows: [] };
      return { rows };
    }),
  };
}

describe("#6300 — retrieveSamePageSiblingChunks", () => {
  it("pulls missing spec-table sibling chunks from the same retrieved page and keeps a single citation number", async () => {
    const client = fakeClient([
      {
        id: "c1",
        content: sm1232TopChunk.content,
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: null,
        table_header: null,
      },
      {
        id: "c2",
        content: SM1232_POWER_ISOLATION_ROW,
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: null,
        table_header: null,
      },
      {
        id: "c3",
        content: SM1232_RUN_TO_STOP_ROW,
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: null,
        table_header: null,
      },
    ]);

    const siblings = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, [sm1232TopChunk], {
      docIds: [DOC_A],
      approvedSourceDocIds: [DOC_A],
      existing: [sm1232TopChunk],
      recordNumber: null,
    });

    // Duplicate of the already-retrieved top chunk is skipped; both missing spec chunks are added.
    expect(siblings).toHaveLength(2);
    expect(siblings.map((s) => s.content)).toEqual([SM1232_POWER_ISOLATION_ROW, SM1232_RUN_TO_STOP_ROW]);

    // Prompt and source chips keep ONE citation [1] for page 6 — zero citation-number shift.
    const combined = [sm1232TopChunk, ...siblings];
    const ctx = buildGroundedContext(combined);
    expect(ctx).toContain("Power dissipation: 1.8 W");
    expect(ctx).toContain("Isolation (field side to logic): None");
    expect(ctx).toContain("Behavior on RUN to STOP: Last value or substitute value (default value 0)");
    expect(ctx).not.toContain("[2]");
    expect(chunksToSources(combined)).toHaveLength(1);
  });

  it("enforces model-table admission and drops unresolved/unqualified/other-model sibling rows when a catalog record is bound", async () => {
    const client = fakeClient([
      {
        id: "c-unresolved",
        content: "Unresolved column value 999 W",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: "unresolved",
        table_header: null,
      },
      {
        id: "c-unqualified",
        content: "Flat unqualified column row 999 A",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: ["GS11N20P2", "GS11N20P5"],
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      {
        id: "c-other-model",
        content: "GS11N-20P5 only: 460 V",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: ["GS11N-20P5"],
        table_unqualified: false,
        table_scope: "section",
        table_header: null,
      },
      {
        id: "c-own-model",
        content: "GS11N-20P2 power draw: 1.8 W",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: ["GS11N-20P2"],
        table_unqualified: false,
        table_scope: "section",
        table_header: null,
      },
    ]);

    const siblings = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, [sm1232TopChunk], {
      docIds: [DOC_A],
      existing: [sm1232TopChunk],
      recordNumber: "GS11N-20P2",
    });

    expect(siblings).toHaveLength(1);
    expect(siblings[0].content).toBe("GS11N-20P2 power draw: 1.8 W");
  });

  it("fails closed on unqualified/model-tagged rows when recordNumber is omitted (undefined)", async () => {
    const client = fakeClient([
      {
        id: "c-unqual",
        content: "Current consumption (SM Bus) 80 mA",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: ["6ES72324HB320XB0", "6ES72324HD320XB0"],
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      {
        id: "c-plain",
        content: "Plain prose note for all models.",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 6,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: null,
        table_header: null,
      },
    ]);

    const siblings = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, [sm1232TopChunk], {
      docIds: [DOC_A],
      existing: [sm1232TopChunk],
    });

    expect(siblings.map((s) => s.content)).toEqual(["Plain prose note for all models."]);
  });

  it("admits unreviewed multi-row spec-table siblings (table_unqualified) on general notebooks (recordNumber: null) — SM 1232 80/45 mA & CM 1241 707 V DC", async () => {
    const cm1241TopChunk: ManualChunk = {
      ...sm1232TopChunk,
      content: "A.16.4.3 CM 1241 RS422/485 specifications\nTable A-257 General specifications",
      sourcePage: 3,
      pageLabel: "1315",
    };
    const sm1232PowerRow: ManualChunk = {
      ...sm1232TopChunk,
      content: "Weight 180 grams\nPower dissipation 1.8 W 2.0 W",
      sourcePage: 2,
      pageLabel: "1240",
    };
    const models = ["6ES72324HB320XB0", "6ES72324HD320XB0"];
    // Simulate 25 tiny 1-line unreviewed table rows on p. 2 (exceeding the old 6-row cap)
    // plus CM 1241 isolation on p. 3.
    const rows: Array<Record<string, unknown>> = [
      {
        id: "p2-header",
        content: "A.10.2 SM 1232 analog output module specifications",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: null,
        table_unqualified: false,
        table_scope: null,
        table_header: null,
      },
      {
        id: "p2-power",
        content: sm1232PowerRow.content,
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      {
        id: "p2-smbus",
        content: "Current consumption (SM Bus) 80 mA",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      {
        id: "p2-24v",
        content: "Current consumption (24 V DC) 45 mA (no load)",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `p2-mid-${i}`,
        content: `Spec row ${i}: value ${i}`,
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      })),
      {
        id: "p2-iso",
        content: "Isolation (field side to logic) none",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 2,
        page_label: "1240",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
      {
        id: "p3-iso",
        content: "Isolation\nRS485 signal to chassis ground\nRS485 signal to CPU logic common\n707 V DC (type test)",
        doc_id: DOC_A,
        source_url: URL_A,
        pg: 3,
        page_label: "1315",
        verified: true,
        table_models: models,
        table_unqualified: true,
        table_scope: null,
        table_header: null,
      },
    ];

    const client = fakeClient(rows);
    const retrieved = [cm1241TopChunk, sm1232PowerRow];
    const siblings = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, retrieved, {
      docIds: [DOC_A],
      approvedSourceDocIds: [DOC_A],
      existing: retrieved,
      recordNumber: null,
    });

    const ctx = buildGroundedContext([...retrieved, ...siblings]);
    expect(ctx).toContain("Current consumption (SM Bus) 80 mA");
    expect(ctx).toContain("Current consumption (24 V DC) 45 mA (no load)");
    expect(ctx).toContain("Isolation (field side to logic) none");
    expect(ctx).toContain("707 V DC (type test)");
    // Still only 2 citation slots ([1] p. 3, [2] p. 2) — zero citation shift.
    expect(ctx).not.toContain("[3]");
    expect(chunksToSources([...retrieved, ...siblings])).toHaveLength(2);
  });

  it("returns empty without querying when docIds excludes the retrieved chunk", async () => {
    const client = fakeClient([]);
    const out = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, [sm1232TopChunk], {
      docIds: ["44444444-4444-4444-8444-444444444444"],
      recordNumber: null,
    });
    expect(out).toEqual([]);
    expect(client.query).not.toHaveBeenCalled();
  });

  it("pulls adjacent spec-table continuation page (p. 3 CM 1241 Isolation 707 V DC) when retrieval landed on p. 2 and p. 4 (Round 4 5a)", async () => {
    const sm1232P2: ManualChunk = {
      content:
        "A.10.2 SM 1232 analog output module specifications\nTable A-149 General specifications\nTechnical data SM 1232 AQ 2 x 14 bit\nPower dissipation 1.8 W\nCurrent consumption (SM Bus) 80 mA\nCurrent consumption (24 V DC) 45 mA (no load)\nIsolation (field side to logic) none\nIsolation (24 V to output) none",
      docId: DOC_A,
      sourceUrl: URL_A,
      sourcePage: 2,
      pageLabel: "1240",
      title: "S7-1200-SM1232-CM1241-spec-excerpt.pdf",
      manufacturer: "",
      modelNumber: "",
      rank: 2,
      verified: true,
      chunkIndex: null,
      pageChunkOrder: 0,
    };
    const cm1241P4: ManualChunk = {
      content:
        "Technical data CM 1241 RS422/485\nFlow control XON/XOFF supported for the RS422 mode\nTable A-259 Power supply\nTechnical data CM 1241 RS422/485\nPower loss (dissipation) 1.1 W\nFrom +5 V DC 220 mA",
      docId: DOC_A,
      sourceUrl: URL_A,
      sourcePage: 4,
      pageLabel: "1316",
      title: "S7-1200-SM1232-CM1241-spec-excerpt.pdf",
      manufacturer: "",
      modelNumber: "",
      rank: 1,
      verified: true,
      chunkIndex: null,
      pageChunkOrder: 0,
    };

    const allRowsByPage: Record<number, Array<Record<string, unknown>>> = {
      1: [
        {
          id: "p1-c0",
          content: "SIMATIC S7-1200 Programmable controller System Manual V4.6\nTechnical specifications A\nCalculating a power budget B",
          doc_id: DOC_A,
          source_url: URL_A,
          pg: 1,
          page_label: "1",
          page_chunk_order: 0,
          verified: true,
          table_models: null,
          table_unqualified: false,
          table_scope: null,
          table_header: null,
        },
      ],
      2: [
        {
          id: "p2-c0",
          content: sm1232P2.content,
          doc_id: DOC_A,
          source_url: URL_A,
          pg: 2,
          page_label: "1240",
          page_chunk_order: 0,
          verified: true,
          table_models: null,
          table_unqualified: false,
          table_scope: null,
          table_header: null,
        },
      ],
      3: [
        {
          id: "p3-c0",
          content:
            "A.16.4.3 CM 1241 RS422/485 specifications\nTable A-257 General specifications\nTechnical data CM 1241 RS422/485\nArticle number 6ES7241-1CH32-0XB0",
          doc_id: DOC_A,
          source_url: URL_A,
          pg: 3,
          page_label: "1315",
          page_chunk_order: 0,
          verified: true,
          table_models: null,
          table_unqualified: false,
          table_scope: null,
          table_header: null,
        },
        {
          id: "p3-c1",
          content:
            "Receiver input impedance 5.4K ohm min.\nIsolation\nRS485 signal to chassis ground\nRS485 signal to CPU logic common\n707 V DC (type test)",
          doc_id: DOC_A,
          source_url: URL_A,
          pg: 3,
          page_label: "1315",
          page_chunk_order: 1,
          verified: true,
          table_models: null,
          table_unqualified: false,
          table_scope: null,
          table_header: null,
        },
      ],
      4: [
        {
          id: "p4-c0",
          content: cm1241P4.content,
          doc_id: DOC_A,
          source_url: URL_A,
          pg: 4,
          page_label: "1316",
          page_chunk_order: 0,
          verified: true,
          table_models: null,
          table_unqualified: false,
          table_scope: null,
          table_header: null,
        },
      ],
    };

    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("SET LOCAL")) return { rows: [] };
        const requestedPages = (params?.[4] as number[] | undefined) ?? [];
        return { rows: requestedPages.flatMap((pg) => allRowsByPage[pg] ?? []) };
      }),
    };

    // Put SM 1232 (p. 2) FIRST and CM 1241 (p. 4) SECOND to ensure merged triggers still match p. 3 via CM 1241.
    const retrieved = [sm1232P2, cm1241P4];
    const expanded = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, retrieved, {
      docIds: [DOC_A],
      approvedSourceDocIds: [DOC_A],
      existing: retrieved,
      recordNumber: null,
      query: "For the job sheet: list the power draw of the CM 1241 and of the SM 1232 AQ 2x14, and say whether either is isolated.",
    });

    // Page 3 (CM 1241 Isolation 707 V DC) is admitted with both chunks in cidx order; TOC page 1 is NOT admitted.
    expect(expanded.map((c) => c.sourcePage)).toEqual([3, 3]);
    expect(expanded.map((c) => c.pageChunkOrder)).toEqual([0, 1]);
    const combined = [...retrieved, ...expanded];
    const ctx = buildGroundedContext(combined);
    expect(ctx).toContain("707 V DC (type test)");
    expect(ctx).toContain("[1]");
    expect(ctx).toContain("[2]");
    expect(ctx).toContain("[3]");
    // Clickable sources cover p. 2, p. 4, and p. 3 — never p. 1 TOC.
    expect(chunksToSources(combined).map((s) => s.page)).toEqual([2, 4, 3]);
  });

  it("does not admit an adjacent page that belongs to a different module", async () => {
    const cm1241P4: ManualChunk = {
      content: "Technical data CM 1241 RS422/485\nTable A-259 Power supply\nPower loss (dissipation) 1.1 W\nFrom +5 V DC 220 mA",
      docId: DOC_A,
      sourceUrl: URL_A,
      sourcePage: 4,
      pageLabel: "1316",
      title: "S7-1200-SM1232-CM1241-spec-excerpt.pdf",
      manufacturer: "",
      modelNumber: "",
      rank: 1,
      verified: true,
      chunkIndex: null,
    };
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("SET LOCAL")) return { rows: [] };
        const requestedPages = (params?.[4] as number[] | undefined) ?? [];
        if (requestedPages.includes(3)) {
          return {
            rows: [
              {
                id: "p3-other",
                content: "Technical data SM 1221 DI 8x24VDC\nIsolation 500 V AC",
                doc_id: DOC_A,
                source_url: URL_A,
                pg: 3,
                page_label: "1200",
                page_chunk_order: 0,
                verified: true,
                table_models: null,
                table_unqualified: false,
                table_scope: null,
                table_header: null,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const expanded = await retrieveSamePageSiblingChunks(client as unknown as Pick<PoolClient, "query">, TENANT, [cm1241P4], {
      docIds: [DOC_A],
      approvedSourceDocIds: [DOC_A],
      existing: [cm1241P4],
      recordNumber: null,
      query: "What is the power draw and isolation of CM 1241?",
    });
    expect(expanded).toEqual([]);
  });
});

describe("#6300 — chunkText preserves single-newline spec-table rows", () => {
  it("breaks on a newline boundary instead of cutting a spec-table row mid-value", () => {
    const rows = Array.from({ length: 30 }, (_, i) => `Parameter row ${String(i + 1).padStart(2, "0")}: ${100 + i} mA at 24 V DC`);
    const specTable = rows.join("\n");
    const chunks = chunkText(specTable, 400, 60);
    expect(chunks.length).toBeGreaterThan(1);
    // The first chunk must end cleanly at the end of a full row ("24 V DC"), not mid-line.
    expect(chunks[0].endsWith("24 V DC")).toBe(true);
  });
});
