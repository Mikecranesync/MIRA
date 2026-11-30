/**
 * Page-reference parsing and target binding for the one-hop expansion (#6030 F2/F3).
 *
 * The formatter (buildGroundedContext) no longer follows references itself: a page found only
 * there would have no source chip. The production reader is capabilities/referenced-pages.ts and
 * these tests exercise its real parser, target binder and read helper. Synthetic text only.
 */
import { describe, expect, it, vi } from "vitest";
import { buildGroundedContext, chunksToSources } from "../manual-rag";
import {
  REFERENCE_MAX_TARGETS,
  extractPageReferences,
  referenceTargets,
  retrieveReferencedPageChunks,
} from "@/capabilities/referenced-pages";
import { makeChunk } from "./test-fixtures";
import { ratingColumnFinding } from "@/capabilities/rating-column";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const T = "11111111-1111-4111-8111-111111111111";
const doc = (content: string, page: number, docId = A, url = "a.pdf", label: string | null = String(page)) =>
  makeChunk(content, page, url, { docId, pageLabel: label });

describe("extractPageReferences — what a passage points to", () => {
  it("single references: see / refer to / consult / check page N, with or without a sentence period", () => {
    expect(extractPageReferences("For wiring details, see page 40.").labels).toEqual(["40"]);
    expect(extractPageReferences("Parameter details: refer to page 223").labels).toEqual(["223"]);
    expect(extractPageReferences("consult p. 12 and Check page 9").labels).toEqual(["12", "9"]);
  });

  it("coordinated and plural lists", () => {
    expect(extractPageReferences("See page 15 for specs and page 20 for wiring.").labels).toEqual(["15", "20"]);
    expect(extractPageReferences("See pages 10, 15 and 20 for details.").labels).toEqual(["10", "15", "20"]);
    expect(extractPageReferences("refer to pp. 7 & 9").labels).toEqual(["7", "9"]);
  });

  it("a section number is NOT a page; its independent consult-page control still works", () => {
    const r = extractPageReferences("For calibration, check section 7 and consult page 100.");
    expect(r.labels).toEqual(["100"]);
    expect(r.sectionRefs).toBe(1);
    expect(extractPageReferences("check section 7").labels).toEqual([]);
  });

  it("hyphenated labels are exact labels, never numeric ranges; malformed tokens and the Safety-chapter form do not match", () => {
    expect(extractPageReferences("see page 2-15").labels).toEqual(["2-15"]);
    expect(extractPageReferences("see page 17A").labels).toEqual([]);
    expect(extractPageReferences("see page 17.5 for more").labels).toEqual([]);
    expect(extractPageReferences("WARNING! Read the instructions in chapter Safety on page 17.").labels).toEqual([]);
    expect(extractPageReferences("The drive operates at 480V. Page 40 is blank.").labels).toEqual([]);
  });

  // Native review 2 F3: an unsupported compound token is read whole or not at all. It must never be
  // cut back to its leading number ("12-34A" is not page 12), in a single or a listed reference.
  it.each(["12-34A", "12-34567", "12-34.5", "12-A"])("unsupported compound label %s is not read as its numeric prefix", (label) => {
    expect(extractPageReferences(`See page ${label}.`).labels).toEqual([]);
    expect(extractPageReferences(`See page ${label} for wiring.`).labels).toEqual([]);
    expect(extractPageReferences(`See pages 3 and ${label}.`).labels).not.toContain("12");
    expect(extractPageReferences(`See page 3 and page ${label}.`).labels).toEqual(["3"]);
  });

  it.each([
    ["See page 12.", ["12"]],
    ["See page 12-34.", ["12-34"]],
    ["See page 12-34 for wiring.", ["12-34"]],
    // Native review 4 F3: a spaced range is one item, read whole; it is not a label, so it yields nothing
    // (it was ["12"], the first page of the range).
    ["See page 12 - 15 for wiring.", []],
    ["See pages 12-34 and 40.", ["12-34", "40"]],
  ])("control: complete label in %j is kept", (text, labels) => {
    expect(extractPageReferences(text).labels).toEqual(labels);
  });
});

describe("referenceTargets — bound to the originating document AND file", () => {
  it("manual A -> p20 and manual B -> p40 never become A p40 / B p20", () => {
    const a = doc("see page 20.", 5, A, "a.pdf");
    const b = doc("see page 40.", 5, B, "b.pdf");
    expect(referenceTargets([a, b])).toEqual([
      { docId: A, sourceUrl: "a.pdf", label: "20" },
      { docId: B, sourceUrl: "b.pdf", label: "40" },
    ]);
  });

  it("same URL, different document ids stay separate", () => {
    const x = doc("see page 3.", 1, A, "shared.pdf");
    const y = doc("see page 3.", 1, B, "shared.pdf");
    expect(referenceTargets([x, y]).map((t) => t.docId)).toEqual([A, B]);
  });

  it("a chunk without a document id (shared OEM lane) is not expanded; a self-reference is skipped", () => {
    expect(referenceTargets([makeChunk("see page 8.", 2)])).toEqual([]);
    expect(referenceTargets([doc("see page 5.", 5)])).toEqual([]);
  });

  it("is bounded", () => {
    const many = doc("See pages 1, 2, 3, 4, 5, 6, 7, 8.", 99);
    expect(referenceTargets([many])).toHaveLength(REFERENCE_MAX_TARGETS);
  });
});

describe("retrieveReferencedPageChunks — the read", () => {
  const referrer = doc("Details: see page 45.", 44, A, "a.pdf", "44");
  const resolveRow = (printed: string, lo: number, hi = lo) => ({ doc_id: A, source_url: "a.pdf", printed, first_pg: lo, last_pg: hi });
  const clientFor = (resolved: unknown[], rows: unknown[]) => {
    const q = vi.fn(async (sql: string) => {
      if (sql.includes("SET LOCAL")) return { rows: [] };
      return { rows: sql.includes("first_pg") ? resolved : rows };
    });
    return { client: { query: q } as never, q };
  };
  const row = (content: string, extra: Record<string, unknown> = {}) => ({
    id: "i", content, doc_id: A, source_url: "a.pdf", pg: 47, page_label: "45", verified: false, ...extra,
  });

  it("returns the physical page, keeps the document's title/maker, rank 0 and the row's own verified flag", async () => {
    const { client } = clientFor([resolveRow("45", 47)], [row("Steps one two three.", { verified: true })]);
    const out = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
    expect(out).toEqual([
      expect.objectContaining({ docId: A, sourceUrl: "a.pdf", sourcePage: 47, pageLabel: "45", rank: 0, verified: true, title: referrer.title, manufacturer: referrer.manufacturer }),
    ]);
  });

  it("binds aligned (doc, file, label) arrays, tenant and scope — never a cross product", async () => {
    const x = doc("see page 20.", 5, A, "a.pdf");
    const y = doc("see page 40.", 5, B, "b.pdf");
    const { client, q } = clientFor([], []);
    await retrieveReferencedPageChunks(client, T, [x, y], { docIds: [A, B] });
    const call = q.mock.calls.find((c) => String(c[0]).includes("first_pg")) as unknown as [string, unknown[]];
    expect(call[1]).toEqual([T, [A, B], [A, B], ["a.pdf", "b.pdf"], ["20", "40"]]);
  });

  it("an ambiguous label (two physical pages) or an unnumbered one adds nothing and skips the page read", async () => {
    for (const resolved of [[resolveRow("45", 46, 47)], [resolveRow("45", 0)], []]) {
      const { client, q } = clientFor(resolved, [row("must not appear")]);
      expect(await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] })).toEqual([]);
      expect(q.mock.calls.some((c) => String(c[0]).includes("rank() OVER"))).toBe(false);
    }
  });

  it("a document outside the validated scope is never read", async () => {
    const { client, q } = clientFor([resolveRow("45", 47)], [row("x")]);
    expect(await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [B] })).toEqual([]);
    expect(q).not.toHaveBeenCalled();
  });

  it("drops unqualified table lines and exact duplicates, keeps distinct passages of the page and meaningful case", async () => {
    const { client } = clientFor([resolveRow("45", 47)], [
      row("Output range: 4 mV."),
      row("Output range: 4 MV."),
      row("Output   range: 4 mV."), // whitespace-only duplicate
      row("flat table text", { table_unqualified: true }),
      row("already retrieved"),
    ]);
    const existing = [referrer, doc("already retrieved", 47, A, "a.pdf", "45")];
    const out = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A], existing });
    expect(out.map((c) => c.content)).toEqual(["Output range: 4 mV.", "Output range: 4 MV."]);
  });

  // The F1 sibling (native review 2 F1, the "see page N" path): retrieval already holds a copy of the
  // referenced page flattened onto one line; the page read returns the same passage with its line
  // breaks. That copy keeps the table's rows and columns, so it is added, and the prompt then shows it once.
  describe("a line-broken copy of a passage retrieval already holds flattened", () => {
    const hdr = "| Model | Parameter | Meaning |\n|---|---|---|";
    const filler = Array.from({ length: 95 }, (_, i) => `| GS10 | A${100 + i} | synthetic unrelated filler ${i} |`);
    const target = "| All variants | P06.53 | This is the complete requested synthetic definition |";
    const structured = ["# GS10 parameters", hdr, ...filler, target].join("\n");
    const flat = structured.replace(/\s+/g, " ");

    it("is added from the referenced page, and the model sees that line-broken copy once", async () => {
      const flatHeld = doc(flat, 47, A, "a.pdf", "45");
      const { client } = clientFor([resolveRow("45", 47)], [row(structured)]);
      const added = await retrieveReferencedPageChunks(client, T, [referrer, flatHeld], { docIds: [A] });
      expect(added.map((c) => c.content)).toEqual([structured]);
      const ctx = buildGroundedContext([referrer, flatHeld, ...added]);
      expect(ctx).toContain(`${structured.slice(0, 1200)}…`); // the line-broken copy, bounded exactly as live
      expect(ctx).not.toContain(flat.slice(0, 200));
      expect(ctx.match(/^\[2\] /gm)).toHaveLength(1); // one copy of the page-47 passage, not both
    });

    it("control: a flattened copy is not added when retrieval already holds the line-broken one", async () => {
      const structuredHeld = doc(structured, 47, A, "a.pdf", "45");
      const { client } = clientFor([resolveRow("45", 47)], [row(flat)]);
      expect(await retrieveReferencedPageChunks(client, T, [referrer, structuredHeld], { docIds: [A] })).toEqual([]);
    });
  });

  // #6214: the page budget is charged per PASSAGE, not per copy. Eight copies of one passage, each keeping
  // more line breaks than the last, used to take all eight page slots and drop the distinct ninth row.
  describe("#6214 copies of one passage share one page slot", () => {
    const words = Array.from({ length: 10 }, (_, i) => `w${i}`);
    // copy k: the first k word gaps are line breaks, so each copy keeps more structure than the one before
    const copy = (k: number) => words.map((w, i) => (i === 0 ? w : `${i <= k ? "\n" : " "}${w}`)).join("");
    const distinct = "DISTINCT-6214 the ninth row holds the answer";

    it("the preferred copy and the distinct passage both reach the prompt under the page's one citation", async () => {
      const copies = Array.from({ length: 8 }, (_, i) => row(copy(i + 1)));
      const { client } = clientFor([resolveRow("45", 47)], [...copies, row(distinct)]);
      const added = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
      // every admitted copy is returned (#6236 F1); together they used ONE page slot, so the ninth row fits
      expect(added.map((c) => c.content)).toEqual([...Array.from({ length: 8 }, (_, i) => copy(i + 1)), distinct]);
      const ctx = buildGroundedContext([referrer, ...added]);
      expect(ctx).toContain(copy(8)); // the prompt shows the most line-broken copy
      expect(ctx).not.toContain(copy(1));
      expect(ctx).toContain(distinct);
      expect(ctx.match(/^\[2\] /gm)).toHaveLength(2); // two passages of page 47, both under citation [2]
    });

    it("the total cap counts passages: three pages of eight distinct passages add twenty", async () => {
      const resolved = [45, 46, 47].map((n) => ({ doc_id: A, source_url: "a.pdf", printed: String(n), first_pg: n + 2, last_pg: n + 2 }));
      const rows = [47, 48, 49].flatMap((pg) => Array.from({ length: 8 }, (_, i) => row(`p${pg} passage ${i}`, { pg })));
      const many = doc("see pages 45, 46 and 47.", 44, A, "a.pdf", "44");
      const { client } = clientFor(resolved, rows);
      const added = await retrieveReferencedPageChunks(client, T, [many], { docIds: [A] });
      expect(added).toHaveLength(20);
      expect(added.map((c) => c.content)).toEqual(rows.slice(0, 20).map((r) => r.content));
    });

    it("control: eight DISTINCT passages still fill the page budget and a ninth is capped", async () => {
      const rows = Array.from({ length: 9 }, (_, i) => row(`distinct passage ${i}`));
      const { client } = clientFor([resolveRow("45", 47)], rows);
      const added = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
      expect(added.map((c) => c.content)).toEqual(rows.slice(0, 8).map((r) => r.content));
    });
  });

  // #6219: admission uses the prompt's own coverage rule (modelVisibleChunks). Retrieval holds a padded,
  // line-broken copy whose 1200-character bound stops short of the fact; the flattened copy from the page
  // read shows it. That copy adds visible text, so it is admitted, under the original page citation.
  describe("#6219 a flatter copy that shows more of a held passage", () => {
    const pad = " ".repeat(50);
    const filler = Array.from({ length: 20 }, (_, i) => `| GS10 | A${100 + i} | filler ${i} |${pad}`);
    const fact = "| All variants | P06.53 | FACT-6219 complete synthetic definition |";
    const padded = [...filler, fact].join("\n");
    const flat = padded.replace(/\s+/g, " ");

    it("precondition: the held copy's bound misses the fact and the flat copy's bound shows it", () => {
      expect(padded.slice(0, 1200)).not.toContain("FACT-6219");
      expect(flat.slice(0, 1200)).toContain("FACT-6219");
    });

    it("the flattened copy is admitted and the provider sees the fact under citation [2]", async () => {
      const paddedHeld = doc(padded, 47, A, "a.pdf", "45");
      const { client } = clientFor([resolveRow("45", 47)], [row(flat)]);
      const added = await retrieveReferencedPageChunks(client, T, [referrer, paddedHeld], { docIds: [A] });
      expect(added.map((c) => c.content)).toEqual([flat]);
      expect(added[0]).toEqual(expect.objectContaining({ sourcePage: 47, docId: A, sourceUrl: "a.pdf" }));
      const ctx = buildGroundedContext([referrer, paddedHeld, ...added]);
      const cited = ctx.split(/^(?=\[\d+\] )/m).filter((b) => b.startsWith("[2] "));
      expect(cited.some((b) => b.includes("FACT-6219"))).toBe(true);
    });

    it("one read holding the padded copy, the flat copy and a distinct row keeps both copies and the row", async () => {
      const { client } = clientFor([resolveRow("45", 47)], [row(padded), row(flat), row("DISTINCT-6219 another passage")]);
      const added = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
      expect(added.map((c) => c.content)).toEqual([padded, flat, "DISTINCT-6219 another passage"]);
    });

    it("control: an equivalent-coverage flat copy is still not added", async () => {
      const unpadded = [...filler.map((l) => l.trimEnd()), fact].join("\n");
      const held = doc(unpadded, 47, A, "a.pdf", "45");
      const { client } = clientFor([resolveRow("45", 47)], [row(unpadded.replace(/\s+/g, " "))]);
      expect(await retrieveReferencedPageChunks(client, T, [referrer, held], { docIds: [A] })).toEqual([]);
    });
  });

  // #6236 R1 F1: copy selection is the PROMPT's job (modelVisibleChunks at the boundary). The reader
  // returns every copy it admits, because the deterministic checks read the returned chunks directly:
  // the rating gate reads a contact-ratings table only in its flat form, so keeping only the
  // line-broken copy silently turned the overload check off.
  describe("#6236 F1 every admitted copy reaches the deterministic checks", () => {
    // Page 19 of 2080-IN009B-EN-P as extracted (the rating-column.test.ts fixture).
    const flat =
      "Relay Contact Ratings\nMaximum\nVolts Amperes Amperes\nContinuous Volt-Amperes\nMake Break Make Break\n"
      + "120 V AC 15 A 1.5 A 2 A 1800 180\n240 V AC 7.5 A 0.75 A\n24 V DC 1.0 A 1 A 28\n125 V DC 0.22 A";
    const wrapped = flat.replace(/\s+/g, "\n"); // the same passage, one value per line
    const LOAD_Q = "Can I switch a 5 A, 120 V AC motor contactor coil load directly from a Micro820 relay output?";
    const APPROVAL = "Yes, the Micro820 relay output is rated for 15 A at 120 V AC [2].";
    const cited = (cs: Array<{ content: string }>) => cs.map((c) => ({ content: c.content, title: "m.pdf", page: 47, cited: true }));

    it("precondition: the flat copy trips the load rule and the wrapped copy alone does not", () => {
      expect(ratingColumnFinding(LOAD_Q, APPROVAL, cited([{ content: flat }]))).not.toBeNull();
      expect(ratingColumnFinding(LOAD_Q, APPROVAL, cited([{ content: wrapped }]))).toBeNull();
    });

    it("both copies are returned, so the rating gate still withholds the overload approval", async () => {
      const { client } = clientFor([resolveRow("45", 47)], [row(flat), row(wrapped)]);
      const added = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
      expect(added.map((c) => c.content)).toEqual([flat, wrapped]);
      expect(ratingColumnFinding(LOAD_Q, APPROVAL, cited(added))).not.toBeNull();
      // and the prompt still shows the passage once under its page citation
      const ctx = buildGroundedContext([referrer, ...added]);
      expect(ctx.match(/^\[2\] /gm)).toHaveLength(1);
    });
  });

  it("added pages share ONE citation chip with their page and the formatter adds nothing of its own", async () => {
    const { client } = clientFor([resolveRow("45", 47)], [row("Step A."), row("Step B.")]);
    const added = await retrieveReferencedPageChunks(client, T, [referrer], { docIds: [A] });
    const evidence = [referrer, ...added];
    expect(chunksToSources(evidence)).toHaveLength(2);
    const ctx = buildGroundedContext(evidence);
    expect(ctx).toContain("Step A.");
    expect(ctx).toContain("Step B.");
    expect(ctx.match(/^\[2\] /gm)).toHaveLength(2);
    // the formatter alone never reaches for a page it was not handed
    expect(buildGroundedContext([referrer])).not.toContain("Step A.");
  });
});

describe("retrieveReferencedPageChunks — model admission and the deadline", () => {
  const referrer = doc("Specifications: see page 45.", 44, A, "a.pdf", "44");
  const resolved = [{ doc_id: A, source_url: "a.pdf", printed: "45", first_pg: 47, last_pg: 47 }];
  const mk = (content: string, extra: Record<string, unknown> = {}) => ({
    id: "i", content, doc_id: A, source_url: "a.pdf", pg: 47, page_label: "45", verified: false, ...extra,
  });
  const fake = (rows: unknown[], onSet?: (sql: string) => void) => ({
    query: vi.fn(async (sql: string) => {
      if (sql.startsWith("SET LOCAL")) {
        onSet?.(sql);
        return { rows: [] };
      }
      return { rows: sql.includes("first_pg") ? resolved : rows };
    }),
  }) as never;

  const P5 = mk("Model GS11N-20P5 only: 460 V synthetic", { table_models: ["GS11N20P5"], table_scope: "section" });
  const P2 = mk("Model GS11N-20P2 only: 230 V synthetic", { table_models: ["GS11N-20P2"], table_scope: "section" });
  const SIB = mk("GS11N-20P5 input 380-480 V synthetic");
  const NOTE = mk("General synthetic note.");
  const ACC = mk("Accessory PN-1234 synthetic", { table_models: ["PN-1234"], table_scope: "shared" });

  it("with the confirmed record the retrieval used, another model's section and untagged sibling text stay out; own/general/accessory come in", async () => {
    const out = await retrieveReferencedPageChunks(fake([P5, P2, SIB, NOTE, ACC]), T, [referrer], { docIds: [A], recordNumber: "GS11N-20P2" });
    expect(out.map((c) => c.content)).toEqual(["Model GS11N-20P2 only: 230 V synthetic", "General synthetic note.", "Accessory PN-1234 synthetic"]);
  });

  it("control: no confirmed record (null) admits as retrieval does; the referring chunk's own model name is not an authority", async () => {
    const withName = { ...referrer, modelNumber: "GS11N-20P2" };
    const out = await retrieveReferencedPageChunks(fake([P5, NOTE]), T, [withName], { docIds: [A], recordNumber: null });
    expect(out).toHaveLength(2);
  });

  it("a caller that says nothing about the record (undefined) gets no model-tagged table at all", async () => {
    const out = await retrieveReferencedPageChunks(fake([P5, P2, ACC, NOTE]), T, [referrer], { docIds: [A] });
    expect(out.map((c) => c.content)).toEqual(["General synthetic note."]);
  });

  /** A client whose queries advance a fake clock by the given amounts, in order. */
  const clocked = (rows: unknown[], costs: number[]) => {
    let clock = 0;
    const issued: string[] = [];
    let n = 0;
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.startsWith("SET LOCAL")) {
          issued.push(sql);
          return { rows: [] };
        }
        clock += costs[n++] ?? 0;
        return { rows: sql.includes("first_pg") ? resolved : rows };
      }),
    } as never;
    return { client, issued, now: () => clock };
  };

  it("each statement timeout is capped by what is left of the 4 s deadline", async () => {
    const c = clocked([NOTE], [1_500, 100]);
    const out = await retrieveReferencedPageChunks(c.client, T, [referrer], { docIds: [A], recordNumber: null, now: c.now });
    expect(c.issued).toEqual(["SET LOCAL statement_timeout = '2000ms'", "SET LOCAL statement_timeout = '2500ms'"]);
    expect(out).toHaveLength(1);
  });

  it("a slow label lookup leaves the page read only the remainder", async () => {
    const c = clocked([NOTE], [3_900, 10]);
    await retrieveReferencedPageChunks(c.client, T, [referrer], { docIds: [A], recordNumber: null, now: c.now });
    expect(c.issued[1]).toBe("SET LOCAL statement_timeout = '100ms'");
  });

  it("no page read at all once the lookup has used the deadline", async () => {
    const c = clocked([NOTE], [4_000]);
    expect(await retrieveReferencedPageChunks(c.client, T, [referrer], { docIds: [A], recordNumber: null, now: c.now })).toEqual([]);
    expect(c.issued).toHaveLength(1);
  });

  it("rows that arrive after the deadline are not added (fail open)", async () => {
    const c = clocked([NOTE], [500, 3_600]);
    expect(await retrieveReferencedPageChunks(c.client, T, [referrer], { docIds: [A], recordNumber: null, now: c.now })).toEqual([]);
  });

  it("uses SET LOCAL only (transaction-scoped), never a session-level SET or RESET", async () => {
    const c = clocked([NOTE], [1, 1]);
    await retrieveReferencedPageChunks(c.client, T, [referrer], { docIds: [A], recordNumber: null, now: c.now });
    const all = (c.client as unknown as { query: { mock: { calls: unknown[][] } } }).query.mock.calls.map((x) => String(x[0]));
    expect(all.filter((q) => /^(SET|RESET)\b/i.test(q) && !q.startsWith("SET LOCAL"))).toEqual([]);
  });
});

