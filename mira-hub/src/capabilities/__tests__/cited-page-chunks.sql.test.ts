/**
 * #4509 Codex F1: `retrieveCitedPageChunks` reads the rest of each cited page.
 * Pins the read's boundary: same tenant, v2 rows only, the exact (document,
 * file, page) tuples, and the same approval predicate retrieval uses.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANDIDATE_PATTERN, CITED_PAGE_DEADLINE_MS, CITED_PAGE_FORWARD_CHUNKS, retrieveCitedPageChunks } from "@/lib/manual-rag";
import {
  citedPageChunkRank,
  manualSafetyStatementForCitations,
  extractCitedOperatingCaution,
  extractManualSafetyStatement,
} from "@/capabilities/manual-safety-statement";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const page = { docId: DOC, sourceUrl: "pf40.pdf", page: 73 };

// The reader's transaction-control statements have no result rows.
const pageRead = (sql: string): boolean => /^\s*SELECT\b/i.test(sql);
const candidateRead = (sql: string): boolean => /content ~\* /.test(sql);
const neighborRead = (sql: string): boolean => pageRead(sql) && !candidateRead(sql);

function fakeClient(rows: Record<string, unknown>[] = []) {
  const query = vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>>(async () => ({ rows }));
  return { client: { query } as never, query };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("retrieveCitedPageChunks (#4509 Codex F1)", () => {
  it("no pages → no query", async () => {
    const { client, query } = fakeClient();
    expect(await retrieveCitedPageChunks(client, TENANT, [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("scopes to the tenant, v2 rows and the exact (document, file, page) tuples", async () => {
    const { client, query } = fakeClient([{ content: "WARNING: x.", source_url: "pf40.pdf", page: 73 }]);
    const out = await retrieveCitedPageChunks(client, TENANT, [page]);
    const [sql, params] = query.mock.calls.findLast(([sql]) => candidateRead(sql))!;
    expect(sql).toMatch(/WHERE tenant_id = \$1/);
    expect(sql).toMatch(/ingest_route = 'v2'/);
    expect(sql).toMatch(/\(doc_id::text, source_url, COALESCE\(page_start, source_page\)\) IN/);
    expect(params).toEqual([TENANT, [DOC], ["pf40.pdf"], [73], CANDIDATE_PATTERN]);
    expect(out).toEqual([{ content: "WARNING: x.", sourceUrl: "pf40.pdf", sourcePage: 73 }]);
  });

  it("is bounded without dropping a warning (#4509 Codex r3 F1)", async () => {
    const { client, query } = fakeClient();
    await retrieveCitedPageChunks(client, TENANT, [page]);
    const sqls = query.mock.calls.map(([q]) => q);
    // A statement timeout scoped to this transaction runs before the read.
    const readAt = sqls.findIndex(candidateRead);
    expect(sqls.slice(0, readAt).some((sql) => /SET LOCAL statement_timeout/.test(sql))).toBe(true);
    const read = sqls[readAt];
    // Only chunks that could hold a statement, by a case-insensitive superset of every extractor
    // trigger, and a fixed row bound.
    expect(read).toMatch(/content ~\* /);
    expect(read).toMatch(/\bLIMIT \d+/);
    expect(query.mock.calls.findLast(([sql]) => candidateRead(sql))![1]).toContain(CANDIDATE_PATTERN);
  });

  it("the candidate pattern keeps every chunk the extractor can hit, and drops plain text", () => {
    const re = new RegExp(CANDIDATE_PATTERN, "i");
    for (const hit of [
      "WARNING: Hazardous voltage.",
      "DANGER: Arc flash.",
      "CAUTION: Hot.",
      "ATTENTION: Equipment damage.",
      "SHOCK HAZARD: x.",
      "BURN HAZARD: x.",
      "When isolation is not used, hazardous voltages are present at all times.",
      "Make sure the capacitors have been discharged.",
      "Turn off power. Wait at least 5 minutes.",
      "Note that setting the acceleration\n time too short may cause motor damage.",
      "Note: Disabling earth fault (ground fault) may damage drive.",
      "The gas supply must be shut\n off before servicing the boiler.",
      "Gas connections must be leak-tested before the heater is placed in service.",
      "Only qualified personnel may purge the gas line.",
      "Do not obstruct combustion and ventilation air openings.",
      "Inadequate venting can cause carbon monoxide poisoning.",
      "Do not attempt to light the pilot by hand.",
      "LUBRICATION: Fill crankcase with oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.",
      "NEVER OPERATE THE PUMP WITH THE GUARD REMOVED",
    ]) {
      expect(extractManualSafetyStatement(hit) ?? extractCitedOperatingCaution(hit), hit).not.toBeNull();
      expect(re.test(hit), hit).toBe(true);
    }
    for (const plain of [
      "Parameter P01 sets the acceleration time in seconds.",
      "Motor damage found during inspection: replace the failed part.",
      "Equipment damage is excluded from this warranty.",
      "Disabling earth fault (ground fault) changes logging behavior.",
    ]) {
      expect(extractManualSafetyStatement(plain) ?? extractCitedOperatingCaution(plain), plain).toBeNull();
      expect(re.test(plain), plain).toBe(false);
    }
  });

  it("returns an unmarked Raypak-style warning on the exact cited boiler page", async () => {
    const raypak = { docId: DOC, sourceUrl: "raypak-xfiire.pdf", page: 26 };
    const content = "Gas connections must be leak-tested before the heater is placed in service.";
    const { client } = fakeClient([{ doc_id: DOC, content, source_url: raypak.sourceUrl, page: raypak.page }]);
    expect(await retrieveCitedPageChunks(client, TENANT, [raypak])).toEqual([{
      docId: DOC, content, sourceUrl: raypak.sourceUrl, sourcePage: raypak.page,
    }]);
  });

  it("approval gate on: applies retrieval's predicate with the approved source set bound", async () => {
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "true");
    const { client, query } = fakeClient();
    await retrieveCitedPageChunks(client, TENANT, [page], { approvedSourceDocIds: [DOC] });
    const [sql, params] = query.mock.calls.findLast(([sql]) => candidateRead(sql))!;
    expect(sql).toMatch(/AND \(verified = true OR \(is_private = true AND doc_id = ANY\(\$6::uuid\[\]\)\)\)/);
    expect(params).toHaveLength(6);
    expect(params[5]).toEqual([DOC]);
  });

  it("approval gate on, no approved set: only verified rows", async () => {
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "true");
    const { client, query } = fakeClient();
    await retrieveCitedPageChunks(client, TENANT, [page]);
    const [sql, params] = query.mock.calls.findLast(([sql]) => candidateRead(sql))!;
    expect(sql).toMatch(/AND verified = true/);
    expect(params).toHaveLength(5);
  });

  it("control: approval gate off binds no extra parameter and adds no predicate", async () => {
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "false");
    const { client, query } = fakeClient();
    await retrieveCitedPageChunks(client, TENANT, [page], { approvedSourceDocIds: [DOC] });
    const [sql, params] = query.mock.calls.findLast(([sql]) => candidateRead(sql))!;
    expect(sql).not.toMatch(/verified/);
    expect(params).toHaveLength(5);
  });
});

/** A one-page upload with `n` candidate chunks in id order; `table` is what keyset batches read. */
function pagedClient(n: number, contentAt: (i: number) => string) {
  const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const table = Array.from({ length: n }, (_, i) => ({ id: id(i), content: contentAt(i), source_url: "manual.txt", page: 1 }));
  let peak = 0;
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (!pageRead(sql)) return { rows: [] };
    const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1]);
    const after = /AND id > \$(\d+)::uuid/.exec(sql);
    const cursor = after ? String(params[Number(after[1]) - 1]) : null;
    const rows = table.filter((r) => cursor === null || r.id > cursor).slice(0, limit);
    peak = Math.max(peak, rows.length);
    return { rows };
  });
  return { client: { query } as never, query, peak: () => peak };
}
const onePage = { docId: DOC, sourceUrl: "manual.txt", page: 1 };

describe("cited-page read: keyset batches, no total-row cap (#4509 Codex r4 F1)", () => {
  it("finds the only WARNING in the final batch of a 59,000-chunk one-page upload", async () => {
    const N = 59_000;
    const { client, query, peak } = pagedClient(N, (i) => (i === N - 1 ? "WARNING: Hazardous voltage. Disconnect power before servicing." : `Please wait while the parameter saves (${i}).`));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out.map((r) => r.content)).toEqual(["WARNING: Hazardous voltage. Disconnect power before servicing."]);
    const reads = query.mock.calls.filter(([q]) => pageRead(q));
    // 295 full batches, then the empty read that shows the page is exhausted (#6472 r2 F1: no early stop).
    expect(reads.length).toBe(N / 200 + 1);
    for (const [q] of reads) expect(q).toMatch(/ORDER BY id\s+LIMIT 200\b/);
    expect(reads.slice(1).every(([q]) => /AND id > \$\d+::uuid/.test(q))).toBe(true);
    expect(peak()).toBeLessThanOrEqual(200);
  });

  it("returns a later batch's warning ahead of an earlier operating note of the same page", async () => {
    const caution = "Note that setting acceleration time too short may cause motor damage.";
    const danger = "DANGER: Hazardous voltage. Isolate the power supply.";
    const { client, query } = pagedClient(402, (i) =>
      i === 0 ? caution : i === 205 ? danger : `Please wait (${i}).`);
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out.map((row) => row.content)).toEqual([danger, caution]);
    expect(query.mock.calls.filter(([q]) => pageRead(q))).toHaveLength(3);
  });

  it("returns explicit DANGER ahead of an inferred gas warning read earlier on the same page", async () => {
    const ventilation = "The combustion and ventilation air openings must remain unobstructed.";
    const danger = "DANGER: Hazardous voltage. Isolate the power supply.";
    const { client, query } = pagedClient(402, (i) =>
      i === 0 ? ventilation : i === 205 ? danger : `Please wait (${i}).`);
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out.map((row) => row.content)).toEqual([danger, ventilation]);
    expect(query.mock.calls.filter(([sql]) => pageRead(sql))).toHaveLength(3);
  });

  it("#6472 r2 F1: keeps reading after the first warning; the scan ends when the page is exhausted", async () => {
    const { client, query } = pagedClient(1_000, (i) => (i === 10 ? "WARNING: Hot surface. Allow to cool." : `Please wait (${i}).`));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out).toHaveLength(1);
    expect(query.mock.calls.filter(([q]) => pageRead(q))).toHaveLength(Math.ceil(1_000 / 200) + 1);
  });

  it("#6472 r2 F1: a relevant prohibition in the batch AFTER a full batch with an unrelated warning is returned", async () => {
    const regulator = "WARNING: All systems require a primary pressure regulating device and a secondary relief device.";
    const oil = "LUBRICATION: Fill crankcase with special CAT PUMP oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.";
    const { client } = pagedClient(402, (i) => (i === 10 ? regulator : i === 205 ? oil : `Please wait (${i}).`));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage], {
      rank: citedPageChunkRank({ question: "Can I run it for a few minutes without oil just to test the plumbing?" }),
    });
    expect(out.map((r) => r.content)).toEqual([oil, regulator]);
  });

  it("#6472 r2 F1: still stops at the deadline once a warning has been found (fail open)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let t = 0;
    const { client, query } = pagedClient(10_000, (i) => (i === 10 ? "WARNING: Hot surface. Allow to cool." : `Please wait (${i}).`));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage], { now: () => (t += 1_000) });
    expect(out).toHaveLength(1);
    expect(query.mock.calls.filter(([q]) => pageRead(q)).length).toBeLessThan(10);
  });

  it("stops at the wall-clock deadline and returns what it found (fail open)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let t = 0;
    const { client, query } = pagedClient(10_000, (i) => `Please wait (${i}).`);
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage], { now: () => (t += 1_000) });
    expect(out).toEqual([]);
    expect(query.mock.calls.filter(([q]) => pageRead(q)).length).toBeLessThan(10);
  });
});

describe("cited-page read: every statement chunk of a cited page reaches the selector (#6472 r1 F1)", () => {
  const regulator = "WARNING: All systems require a primary pressure regulating device and a secondary relief device.";
  const oil = "LUBRICATION: Fill crankcase with special CAT PUMP oil. DO NOT RUN PUMP WITHOUT OIL IN CRANKCASE.";
  const backlight = "WARNING: Do not use a touch screen with a dark backlight.";

  it("returns the oil prohibition chunk as well as the page's WARNING chunk", async () => {
    const { client } = pagedClient(3, (i) => [oil, regulator, "Please wait (2)."][i]);
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out.map((r) => r.content)).toEqual([regulator, oil]);
  });

  it("returns two explicit warnings of one page", async () => {
    const { client } = pagedClient(2, (i) => [regulator, backlight][i]);
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out.map((r) => r.content)).toEqual([regulator, backlight]);
  });

  it("is bounded per page: at most 8 chunks, explicit warnings kept first", async () => {
    const { client } = pagedClient(30, (i) => (i === 29 ? regulator : `${oil} (${i})`));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out).toHaveLength(8);
    expect(out[0].content).toBe(regulator);
  });

  it("#6472 r2 F1: eight unrelated explicit warnings do not push out the prohibition the turn is about", async () => {
    const unrelated = (i: number) => `WARNING: Keep hands clear of pulley guard number ${i} during belt alignment.`;
    const { client } = pagedClient(9, (i) => (i === 8 ? oil : unrelated(i)));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage], {
      rank: citedPageChunkRank({ question: "Can I run it for a few minutes without oil just to test the plumbing?" }),
    });
    expect(out).toHaveLength(8);
    expect(out[0].content).toBe(oil);
  });

  it("#6472 r2 F1 control: with no turn to rank by, explicit warnings still come first", async () => {
    const unrelated = (i: number) => `WARNING: Keep hands clear of pulley guard number ${i} during belt alignment.`;
    const { client } = pagedClient(9, (i) => (i === 0 ? oil : unrelated(i)));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage]);
    expect(out).toHaveLength(8);
    expect(out.map((r) => r.content)).not.toContain(oil);
  });

  it("#6472 r2 F1 control: eight on-topic operating notes do not push out the page's only DANGER", async () => {
    const danger = "DANGER: Hazardous voltage. Isolate the power supply before opening the cover.";
    const note = (i: number) => `Note that setting the acceleration time too short may cause motor damage (${i}).`;
    const { client } = pagedClient(9, (i) => (i === 8 ? danger : note(i)));
    const out = await retrieveCitedPageChunks(client, TENANT, [onePage], {
      rank: citedPageChunkRank({ question: "Can I shorten the acceleration time?", answerText: "A short acceleration time can damage the motor [1]." }),
    });
    expect(out).toHaveLength(8);
    expect(out[0].content).toBe(danger);
  });

  // The read's 8 must never lose the kind of card the selector would pick from the whole page. Every chunk
  // here carries its own marker and its own heading. The read ranks one chunk at a time, so a heading or
  // a sentence that sits in a different chunk from its warning counts only once the page is stitched.
  it("#6472 r2 F1: over a generated corpus the selector picks the same card from the read's 8 as from every chunk", async () => {
    const topics = ["oil crankcase", "belt pulley guard", "inlet pressure regulator", "backlight screen", "fuse rating", "heatsink fan", "coupling alignment", "seal leak"];
    const shapes = [
      (t: string, i: number) => `WARNING: Check the ${t} before each shift, item ${i}.`,
      (t: string, i: number) => `CAUTION: A worn ${t} can stall the line, item ${i}.`,
      (t: string, i: number) => `DANGER: Hazardous voltage near the ${t}, item ${i}.`,
      (t: string, i: number) => `ATTENTION: Do not run the line without the ${t} fitted, item ${i}.`,
      (t: string, i: number) => `PARAMETERS: ${t}\nATTENTION: Equipment damage may result, item ${i}.`,
    ];
    const cite = [{ citationId: "1", docId: DOC, sourceTitle: "manual.txt", page: 1 }] as never;
    const retrieved = [{ content: "Plain page text.", docId: DOC, sourceUrl: "manual.txt", sourcePage: 1 }] as never;
    let pages = 0;
    let seed = 7;
    // The high bits of the generator: its low bits repeat every few draws and would give every chunk one topic.
    const next = (n: number) => Math.floor((seed = (seed * 48271) % 2147483647) / 65536) % n;
    for (let p = 0; p < 400; p++) {
      const n = 9 + next(16);
      const chunks = Array.from({ length: n }, (_, i) => shapes[next(shapes.length)](topics[next(topics.length)], i));
      const topic = topics[next(topics.length)];
      const turn = [
        { question: `What about the ${topic}?`, answerText: `Check the ${topic} first [1].` },
        { question: `Is the ${topic} ok`, answerText: "" },
        { question: "", answerText: `The ${topic} needs attention [1].` },
        {},
      ][p % 4];
      const { client } = pagedClient(n, (i) => chunks[i]);
      const read = await retrieveCitedPageChunks(client, TENANT, [onePage], { rank: citedPageChunkRank(turn) });
      expect(read.length).toBeLessThanOrEqual(8);
      const asPage = (content: string) => ({ content, docId: DOC, sourceUrl: "manual.txt", sourcePage: 1 });
      const fromAll = manualSafetyStatementForCitations(cite, retrieved, chunks.map(asPage) as never, turn);
      const fromRead = manualSafetyStatementForCitations(cite, retrieved, read as never, turn);
      // The same card is its marker and first sentence, less the item number: chunks that differ only by
      // that number tie, and the whole page breaks the tie by the lines above each one, which the read,
      // ranking a chunk on its own, cannot see.
      const card = (e: typeof fromAll) =>
        e ? `${e.marker}|${e.statement.split(/(?<=[.!?])\s/)[0].replace(/\d+/g, "#")}` : null;
      expect(card(fromRead), `page ${p}`).toBe(card(fromAll));
      pages++;
    }
    expect(pages).toBe(400);
  });

  it("#6472 r3 F1: reconstructs a split DANGER + keyword-free action continuation and preserves tenant/approval scope", async () => {
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", "true");
    const allRows = [
      { id: "00000000-0000-4000-8000-000000000001", doc_id: DOC, source_url: "drive.pdf", page: 12, page_chunk_order: "0", content: "SPECIFICATIONS: Rated 480V 3-phase input." },
      { id: "00000000-0000-4000-8000-000000000002", doc_id: DOC, source_url: "drive.pdf", page: 12, page_chunk_order: "4", content: "DANGER: Arc flash and shock hazard exist inside this enclosure." },
      { id: "00000000-0000-4000-8000-000000000003", doc_id: DOC, source_url: "drive.pdf", page: 12, page_chunk_order: "5", content: "Isolate upstream power and confirm zero energy with a proven meter before opening the door." },
    ];
    const pattern = new RegExp(CANDIDATE_PATTERN, "i");
    // Confirm the continuation chunk carries zero prefilter keywords.
    expect(pattern.test(allRows[2].content)).toBe(false);

    const query = vi.fn(async (sql: string, params: unknown[]) => {
      if (!pageRead(sql)) return { rows: [] };
      if (/content ~\* /.test(sql)) {
        return { rows: allRows.filter((r) => pattern.test(r.content)) };
      }
      // Neighbor read by exact (doc_id, source_url, page, chunk_index).
      const orders = params[4] as number[];
      return { rows: allRows.filter((r) => orders.includes(Number(r.page_chunk_order))) };
    });

    const targetPage = { docId: DOC, sourceUrl: "drive.pdf", page: 12 };
    const out = await retrieveCitedPageChunks({ query } as never, TENANT, [targetPage], {
      approvedSourceDocIds: [DOC],
      rank: citedPageChunkRank({ question: "What is the input rating?", answerText: "Rated 480V 3-phase [1]." }),
    });

    // Neighbor SQL keeps tenant_id, ingest_route='v2', and approval gate predicate.
    const neighborCall = query.mock.calls.find(([sql]) => /chunk_index'::int|metadata->>'chunk_index'/.test(sql) && !/content ~\* /.test(sql));
    expect(neighborCall).toBeDefined();
    expect(neighborCall![0]).toMatch(/WHERE tenant_id = \$1/);
    expect(neighborCall![0]).toMatch(/ingest_route = 'v2'/);
    expect(neighborCall![0]).toMatch(/AND \(verified = true OR \(is_private = true AND doc_id = ANY\(\$6::uuid\[\]\)\)\)/);

    const selected = manualSafetyStatementForCitations(
      [{ citationId: "1", docId: DOC, sourceTitle: "Drive Manual", page: 12 }],
      [{ content: allRows[0].content, docId: DOC, sourceUrl: "drive.pdf", sourcePage: 12, pageChunkOrder: 0 }],
      out,
      { question: "What is the input rating?", answerText: "Rated 480V 3-phase [1]." },
    );
    expect(selected).toMatchObject({
      marker: "DANGER",
      statement:
        "Arc flash and shock hazard exist inside this enclosure. Isolate upstream power and confirm zero energy with a proven meter before opening the door.",
      page: 12,
    });
  });

  it("#6472 r3 F1: a split A092 heading + generic ATTENTION survives 8 competing unrelated warnings on the same page", async () => {
    const competing = Array.from({ length: 8 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      doc_id: DOC,
      source_url: "pf40.pdf",
      page: 73,
      page_chunk_order: String(i * 2),
      content: `WARNING: Keep hands clear of belt guard ${i + 1} during pulley inspection.`,
    }));
    const a092Heading = {
      id: "00000000-0000-4000-8000-000000000090",
      doc_id: DOC,
      source_url: "pf40.pdf",
      page: 73,
      page_chunk_order: "20",
      content: "A092 [Auto Rstrt Tries]",
    };
    const a092Caution = {
      id: "00000000-0000-4000-8000-000000000091",
      doc_id: DOC,
      source_url: "pf40.pdf",
      page: 73,
      page_chunk_order: "21",
      content:
        "ATTENTION: Equipment damage and/or personal injury may result if this parameter is used in an inappropriate application.",
    };
    const allRows = [...competing, a092Heading, a092Caution];
    const pattern = new RegExp(CANDIDATE_PATTERN, "i");
    expect(pattern.test(a092Heading.content)).toBe(false);

    const query = vi.fn(async (sql: string, params: unknown[]) => {
      if (!pageRead(sql)) return { rows: [] };
      if (/content ~\* /.test(sql)) return { rows: allRows.filter((r) => pattern.test(r.content)) };
      const orders = params[4] as number[];
      return { rows: allRows.filter((r) => orders.includes(Number(r.page_chunk_order))) };
    });

    const turn = {
      question: "When should I enable A092?",
      answerText: "A092 sets how many times the drive attempts an automatic restart [1].",
    };
    const out = await retrieveCitedPageChunks({ query } as never, TENANT, [page], {
      rank: citedPageChunkRank(turn),
    });

    const selected = manualSafetyStatementForCitations(
      [{ citationId: "1", docId: DOC, sourceTitle: "PF40", page: 73 }],
      [{ content: "SPECIFICATIONS: Rated 480V.", docId: DOC, sourceUrl: "pf40.pdf", sourcePage: 73, pageChunkOrder: 99 }],
      out,
      turn,
    );
    expect(selected).toMatchObject({
      marker: "ATTENTION",
      statement: expect.stringContaining("Equipment damage and/or personal injury"),
      page: 73,
    });
  });
});

describe("#6472 r4 F1: a statement split over chunks that do not extract alone", () => {
  const pattern = new RegExp(CANDIDATE_PATTERN, "i");
  const targetPage = { docId: DOC, sourceUrl: "drive.pdf", page: 12 };
  type Row = { id: string; doc_id: string; source_url: string; page: number; page_chunk_order: string; content: string };
  const row = (n: number, order: number, content: string): Row => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    doc_id: DOC,
    source_url: "drive.pdf",
    page: 12,
    page_chunk_order: String(order),
    content,
  });
  const dbClient = (rows: Row[]) => {
    const query = vi.fn(async (sql: string, params: unknown[]) => {
      if (!pageRead(sql)) return { rows: [] };
      if (/content ~\* /.test(sql)) {
        const after = /AND id > /.test(sql) ? String(params[params.length - 1]) : "";
        return { rows: rows.filter((r) => pattern.test(r.content) && r.id > after).slice(0, 200) };
      }
      const orders = params[4] as number[];
      return { rows: rows.filter((r) => orders.includes(Number(r.page_chunk_order))) };
    });
    return { client: { query } as never, query };
  };
  const cited = [{ citationId: "1", docId: DOC, sourceTitle: "Drive Manual", page: 12 }];
  const retrieved = [{ content: "SPECIFICATIONS: Rated 480V 3-phase input.", docId: DOC, sourceUrl: "drive.pdf", sourcePage: 12, pageChunkOrder: 0 }];
  const unsplit = (text: string, turn: { question: string; answerText: string }) =>
    manualSafetyStatementForCitations(cited, retrieved, [{ content: text, docId: DOC, sourceUrl: "drive.pdf", sourcePage: 12, pageChunkOrder: 7 }], turn);

  it("a power-off lead-in and its wait time in two chunks give the card the unsplit text gives", async () => {
    const lead = "Servicing the drive. After you turn off power to the drive,";
    const wait = "wait 5 minutes for the bus capacitors before touching the terminals.";
    // Preconditions: neither half yields a statement alone, and only the second matches the read's pattern.
    expect(extractManualSafetyStatement(lead)).toBeNull();
    expect(extractManualSafetyStatement(wait)).toBeNull();
    expect(pattern.test(lead)).toBe(false);
    expect(pattern.test(wait)).toBe(true);
    const turn = { question: "How long do I wait before touching the bus terminals?", answerText: "Wait for the bus capacitors before touching the terminals [1]." };
    const { client } = dbClient([row(1, 0, retrieved[0].content), row(2, 3, lead), row(3, 4, wait)]);
    const out = await retrieveCitedPageChunks(client, TENANT, [targetPage], { rank: citedPageChunkRank(turn) });
    const got = manualSafetyStatementForCitations(cited, retrieved, out, turn);
    expect(got).toMatchObject({ statement: "After you turn off power to the drive, wait 5 minutes for the bus capacitors before touching the terminals." });
    expect(got).toEqual(unsplit(`${lead}\n${wait}`, turn));
  });

  it("a DANGER whose marker, hazard and action are three chunks gives the card the unsplit text gives", async () => {
    const hazard = "Stored energy remains on the DC bus after power is removed.";
    const action = "Lock out the supply and prove zero energy with a meter before touching any terminal.";
    expect(pattern.test(hazard)).toBe(false);
    expect(pattern.test(action)).toBe(false);
    expect(extractManualSafetyStatement("DANGER")).toBeNull();
    const turn = { question: "What is the input rating?", answerText: "Rated 480V 3-phase [1]." };
    const { client } = dbClient([row(1, 0, retrieved[0].content), row(2, 4, "Before you begin\nDANGER"), row(3, 5, hazard), row(4, 6, action)]);
    const out = await retrieveCitedPageChunks(client, TENANT, [targetPage], { rank: citedPageChunkRank(turn) });
    const got = manualSafetyStatementForCitations(cited, retrieved, out, turn);
    expect(got).toMatchObject({ marker: "DANGER", statement: `${hazard} ${action}`, page: 12 });
    expect(got).toEqual(unsplit(`Before you begin\nDANGER\n${hazard}\n${action}`, turn));
  });

  it("the forward read is bounded: a chunk past CITED_PAGE_FORWARD_CHUNKS is never requested", async () => {
    const rows = [row(1, 4, "DANGER"), ...Array.from({ length: 8 }, (_, i) => row(i + 2, 5 + i, `Plain continuation line ${i} with no end`))];
    const { client, query } = dbClient(rows);
    await retrieveCitedPageChunks(client, TENANT, [targetPage]);
    const asked = query.mock.calls.filter(([sql]) => neighborRead(sql)).flatMap(([, params]) => params[4] as number[]);
    expect(Math.max(...asked)).toBe(4 + CITED_PAGE_FORWARD_CHUNKS);
    expect(Math.min(...asked)).toBe(3);
  });

  it("an explicit marker's neighbors are requested before those of chunks that merely match the pattern", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hazard = "Stored energy remains on the DC bus after power is removed.";
    const rows = [
      ...Array.from({ length: 300 }, (_, i) => row(i + 1, 10 + i * 10, `Please wait (${i}).`)),
      row(900, 5000, "DANGER"),
      row(901, 5001, hazard),
    ];
    const { query } = dbClient(rows);
    let time = 0;
    const timed = (async (sql: string, args: unknown[]) => {
      const result = await query(sql, args);
      if (neighborRead(sql)) time = CITED_PAGE_DEADLINE_MS;
      return result;
    }) as never;
    const out = await retrieveCitedPageChunks({ query: timed }, TENANT, [targetPage], { now: () => time });
    const neighborCalls = query.mock.calls.filter(([sql]) => neighborRead(sql));
    // The first neighbor read is the DANGER's own window and nothing else.
    expect(neighborCalls[0][1][4]).toEqual([4999, 5001, 5002, 5003]);
    expect(manualSafetyStatementForCitations(cited, retrieved, out)).toMatchObject({ marker: "DANGER", statement: hazard });
  });

  it("r5 F1: a bare DANGER found in the first full batch is completed before later weak batches use the deadline", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hazard = "Stored energy remains on the DC bus after power is removed.";
    const action = "Lock out the supply and prove zero energy with a meter before touching any terminal.";
    expect(pattern.test(hazard)).toBe(false);
    expect(pattern.test(action)).toBe(false);
    const rows = [
      row(1, 5000, "Before you begin\nDANGER"),
      row(2, 5001, hazard),
      row(3, 5002, action),
      ...Array.from({ length: 600 }, (_, i) => row(i + 10, 10 + i * 10, `Please wait (${i}).`)),
    ];
    const { query } = dbClient(rows);
    let time = 0;
    const timed = (async (sql: string, args: unknown[]) => {
      const result = await query(sql, args);
      if (candidateRead(sql)) time = CITED_PAGE_DEADLINE_MS - 25;
      if (neighborRead(sql)) time = CITED_PAGE_DEADLINE_MS;
      return result;
    }) as never;
    const out = await retrieveCitedPageChunks({ query: timed }, TENANT, [targetPage], { now: () => time });
    // Precondition: the scan did stop at the deadline, after its first full batch.
    expect(query.mock.calls.filter(([sql]) => /content ~\* /.test(sql))).toHaveLength(1);
    const turn = { question: "What is the input rating?", answerText: "Rated 480V 3-phase [1]." };
    expect(manualSafetyStatementForCitations(cited, retrieved, out, turn)).toMatchObject({
      marker: "DANGER",
      statement: `${hazard} ${action}`,
      page: 12,
    });
  });

  it("#6472 R6 F9 bounds each early neighbor batch by the shared deadline", async () => {
    const hazard = "Stored energy remains on the DC bus after power is removed.";
    const { query } = dbClient([
      ...Array.from({ length: 200 }, (_, i) => row(i + 1, 10 + i * 10, "DANGER")),
      row(201, 11, hazard),
    ]);
    let time = 0;
    const neighborStarts: number[] = [];
    const bound: number[] = [];
    let timeout = 0;
    const timed = vi.fn(async (sql: string, params: unknown[]) => {
      const timeoutMatch = /SET LOCAL statement_timeout = '(\d+)(ms|s)'/.exec(sql);
      if (timeoutMatch) timeout = Number(timeoutMatch[1]) * (timeoutMatch[2] === "s" ? 1000 : 1);
      if (neighborRead(sql)) {
        neighborStarts.push(time);
        bound.push(timeout);
        time = neighborStarts.length === 1 ? 3990 : 4000;
      }
      if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(sql)) return { rows: [] };
      return query(sql, params);
    });
    const out = await retrieveCitedPageChunks({ query: timed } as never, TENANT, [targetPage], { now: () => time });
    expect(neighborStarts).toEqual([0, 3990]);
    expect(bound).toEqual([3000, 10]);
    expect(manualSafetyStatementForCitations(cited, retrieved, out)).toMatchObject({ marker: "DANGER", statement: hazard });
  });

  it("r5 F1 control: past the deadline, chunks that merely match the pattern get no neighbor read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = Array.from({ length: 600 }, (_, i) => row(i + 10, 10 + i * 10, `Please wait (${i}).`));
    const { client, query } = dbClient(rows);
    let calls = 0;
    await retrieveCitedPageChunks(client, TENANT, [targetPage], { now: () => (calls++ < 1 ? 0 : 10_000) });
    expect(query.mock.calls.filter(([sql]) => neighborRead(sql))).toHaveLength(0);
  });

  it("r5 F1: a failed early neighbor read ends the scan with what was found", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = [row(1, 5000, "DANGER: Stored energy remains on the DC bus."), ...Array.from({ length: 600 }, (_, i) => row(i + 10, 10 + i * 10, `Please wait (${i}).`))];
    const { query } = dbClient(rows);
    const failing = vi.fn(async (sql: string, params: unknown[]) => {
      if (neighborRead(sql)) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
      return query(sql, params);
    });
    const out = await retrieveCitedPageChunks({ query: failing } as never, TENANT, [targetPage]);
    expect(failing.mock.calls.filter(([sql]) => /content ~\* /.test(sql))).toHaveLength(1);
    expect(manualSafetyStatementForCitations(cited, retrieved, out)).toMatchObject({ marker: "DANGER" });
  });
});
