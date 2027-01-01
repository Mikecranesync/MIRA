/**
 * Replays the E04 OEM probe with SQL rows fed from frozen layout captures.
 * Strict mode (E04_STRICT=1) reports known verifier misses as ordinary failures.
 */
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { citationPageLabel } from "@/lib/citation-page";
import { chunksToSources, retrieveNodeChunks } from "@/lib/manual-rag";
import { GS, ML, MICRO, SIEMENS, specCases } from "../__fixtures__/table-rows/dense-oem-spec-cases";
import gs26 from "../__fixtures__/table-rows/gs10-p26-230v-1ph.json";
import gs27 from "../__fixtures__/table-rows/gs10-p27-230v-3ph.json";
import gs394 from "../__fixtures__/table-rows/gs10-p394-cable-length.json";
import ml1100 from "../__fixtures__/table-rows/ml1100-p114-p120-ratings-scope.json";
import micro16 from "../__fixtures__/table-rows/micro820-in009-p16.json";
import micro820 from "../__fixtures__/table-rows/micro820-in009-p16-20-scope.json";
import { shadowVerifyCitedTurnResult } from "../claim-verifier-shadow";
import { columnLines, contactRatingTable } from "../contact-ratings-table";
import { modelVisibleChunks } from "../context-selection";
import { retrieveSamePageSiblingChunks } from "../referenced-pages";
import {
  SectionTableScope, mergeOutputTypes, modelSectionModels, readOutputTypes, scopeTableChunks,
  sectionTableLayout, tableExtractionBoundaries, withTableInterruptions,
} from "../section-table-scope";
import { exactModelKey, pageWithTables, type LayoutItem } from "../table-rows";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DOC = "33333333-3333-4333-8333-333333333333";

type StoredRow = {
  content: string;
  source_url: string;
  source_page: number;
  page_label: string | null;
  table_models: readonly string[] | null;
  table_unqualified: boolean;
  table_scope: string | null;
  table_header: string | null;
};

function dbRow(
  content: string, source: string, page: number, metadata: Partial<StoredRow> = {},
) {
  return {
    id: [source, page, content].join("\n"),
    content, source_url: source, source_page: page, page_start: page, pg: page, filename: source,
    document_heading: source === GS ? "DURApulse GS10 Drive User Manual" : null,
    doc_id: DOC, rank: 0.4, section_path: null, verified: true,
    page_label: null, table_models: null, table_unqualified: false, table_scope: null, table_header: null,
    ...metadata,
  };
}

type ExtractedChunk = {
  text: string;
  models?: readonly string[];
  unqualified?: boolean;
  scope?: string;
  sharedHeader?: string;
};

function storedChunk(chunk: ExtractedChunk, source: string, page: number, label: string | null = null) {
  return dbRow(chunk.text, source, page, {
    page_label: label,
    table_models: chunk.models ?? null,
    table_unqualified: chunk.unqualified === true,
    table_scope: chunk.scope ?? null,
    table_header: chunk.sharedHeader ?? null,
  });
}

type LayoutPage = { page: number; text: string; items: LayoutItem[] };

// Use the same table readers as ingest to turn captured layout items into SQL results.
function sectionRows(captured: readonly LayoutPage[], filename: string) {
  const inventory: ReturnType<typeof readOutputTypes> = new Map();
  const pages = captured.map((p) => {
    const rating = contactRatingTable(p.items);
    const annotation = rating && { after: rating.lastRow, lines: columnLines(rating.rows), sourceRows: rating.sourceRows };
    const full = sectionTableLayout(p.items, true, undefined, annotation ?? undefined, true);
    const boundaries = tableExtractionBoundaries(full);
    const table = pageWithTables(p.items, boundaries);
    const initial = table?.chunks ?? [];
    const bounded = tableExtractionBoundaries(full, initial);
    const extracted = bounded.length > boundaries.length ? pageWithTables(p.items, bounded) : table;
    const section = sectionTableLayout(p.items, true, extracted?.remainderItems, annotation ?? undefined, initial.length > 0);
    const layout = withTableInterruptions(section, initial);
    const chunks = scopeTableChunks(extracted?.chunks ?? [], layout);
    mergeOutputTypes(inventory, readOutputTypes(chunks));
    return { p, layout, chunks, rating };
  });
  const sectionModels = [...new Set(pages.flatMap(({ layout }) => modelSectionModels(layout)))];
  const allModels = [...new Set([...inventory.keys(), ...sectionModels])];
  const scope = new SectionTableScope(inventory, true, sectionModels);
  return pages.flatMap(({ p, layout, chunks, rating }) => {
    const { chunks: tableRows, sections } = scope.splitPage(layout?.text ?? p.text, layout, chunks);
    const scopedSections = sections.map((section) => {
      if (!rating || (!section.columnOnly && section.scope === "section" && section.models?.length)) return section;
      return { ...section, scope: "unresolved", models: allModels };
    });
    return [...tableRows, ...scopedSections].map((chunk) => storedChunk(chunk, filename, p.page));
  });
}

const siemensRows = [
  dbRow("A.10.2 SM 1232 analog output module specifications\nPower dissipation 1.8 W 2.0 W", SIEMENS, 2, { page_label: "1240" }),
  dbRow("A.16.4.3 CM 1241 RS422/485 specifications\nTable A-257 General specifications", SIEMENS, 3, { page_label: "1315" }),
];
const sm1232Metadata = {
  page_label: "1240", table_models: ["6ES72324HB320XB0", "6ES72324HD320XB0"], table_unqualified: true,
};
const siemensSiblings = [
  dbRow("Current consumption (SM Bus) 80 mA", SIEMENS, 2, sm1232Metadata),
  dbRow("Current consumption (24 V DC) 45 mA (no load)", SIEMENS, 2, sm1232Metadata),
  dbRow("Isolation\nRS485 signal to chassis ground\nRS485 signal to CPU logic common\n707 V DC (type test)", SIEMENS, 3, { page_label: "1315" }),
];

const rows = [
  ...[gs26, gs27, gs394].flatMap((p) => {
    const label = specCases.find((c) => c.source === GS && c.page === p.page)?.pageLabel;
    return (pageWithTables(p.items)?.chunks ?? []).map((chunk) => storedChunk(chunk, p.source, p.page, label));
  }),
  ...sectionRows(micro820.pages, MICRO).filter((row) => row.source_page !== 16),
  ...(pageWithTables(micro16.items)?.chunks ?? []).map((chunk) => storedChunk(chunk, MICRO, 16)),
  ...sectionRows(ml1100.pages, ML),
  ...siemensRows,
];

const fetchSpy = vi.fn(() => { throw new Error("E04 must run offline"); });
beforeAll(() => {
  vi.stubEnv("NOTEBOOK_HYBRID_RETRIEVAL", "0");
  vi.stubEnv("NOTEBOOK_RERANK", "0");
  vi.stubEnv("NOTEBOOK_CLAIM_VERIFIER", "shadow");
  vi.stubGlobal("fetch", fetchSpy);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  expect(fetchSpy).not.toHaveBeenCalled();
});

type SpecCase = (typeof specCases)[number];
type RetrievalOptions = Parameters<typeof retrieveNodeChunks>[3];

async function retrieve(c: SpecCase, seed: StoredRow[]) {
  // Leave optional SQL lanes empty so the fixture only supplies lexical candidates.
  const query = async (sql: string) => ({
    rows: /WITH ORDINALITY|names_document|quote_literal\(lex\)|^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/.test(sql) ? [] : seed,
  });
  const diagnostics: NonNullable<RetrievalOptions["diagnostics"]> = {};
  const chunks = await retrieveNodeChunks({ query } as PoolClient, TENANT, c.question, {
    nodeId: "e04", unsPath: null, docIds: [DOC], validatedDocScope: true, topK: 20, diagnostics,
    identity: c.catalog ? {
      manufacturer: c.source === GS ? "AutomationDirect" : "Rockwell Automation",
      model: c.source === GS ? "GS10" : c.source === MICRO ? "Micro820" : "MicroLogix 1100",
    } : null,
    identityStatus: c.catalog ? "user_confirmed" : null,
    catalogNumber: c.catalog,
  });
  if (c.source === SIEMENS) {
    chunks.push(...await retrieveSamePageSiblingChunks(
      { query: vi.fn(async () => ({ rows: siemensSiblings })) } as unknown as Pick<PoolClient, "query">,
      TENANT, chunks, { docIds: [DOC], approvedSourceDocIds: [DOC], existing: chunks, recordNumber: null },
    ));
  }
  return { chunks, recordCatalogNumber: diagnostics.recordNumber };
}

const strict = process.env.E04_STRICT === "1";
const verifierCheck = (knownMiss?: true) => knownMiss && !strict ? it.fails : it;

for (const c of specCases) {
  describe("E04 " + c.id + " " + c.source + " PDF p." + c.page, () => {
    const seed = rows.filter((r) => r.source_url === c.source && (r.source_page === c.page || r.source_page === c.wrongPage));
    const fixtureRows = c.source === SIEMENS ? [...seed, ...siemensSiblings] : seed;
    let result: Awaited<ReturnType<typeof retrieve>>;
    let sources: ReturnType<typeof chunksToSources>;
    function judge(answer: string, index?: number) {
      return shadowVerifyCitedTurnResult({
        question: c.question,
        answer: index ? answer + " [" + index + "]." : answer + ".",
        citationIds: index ? [String(index)] : [],
        ...result,
      })?.record;
    }
    const sourceAt = (page: number) => sources.find((s) => s.url === c.source && s.page === page);

    beforeAll(async () => {
      result = await retrieve(c, seed);
      sources = chunksToSources(result.chunks);
      // Known misses apply to completed verifier decisions, not fixture/runtime errors.
      const decisions = [
        judge(c.answer, sourceAt(c.page)?.index),
        ...(c.distractors ?? []).map(({ answer }) => judge(answer, sourceAt(c.page)?.index)),
      ];
      for (const verdict of decisions) {
        if (!verdict || verdict.claim_count < 1 || !["supported", "unsupported"].includes(verdict.verdict)) {
          throw new Error("Expected a completed typed verifier decision for E04 " + c.id);
        }
      }
    });

    it("contains the expected frozen table row", () => {
      expect(fixtureRows.some((r) => r.source_page === c.page && c.target.test(r.content) &&
        (c.withheld || !c.catalog || !r.table_models?.length || r.table_models.includes(exactModelKey(c.catalog))))).toBe(true);
    });
    it(c.withheld ? "withholds the inapplicable table" : "retrieves the marked row", () => {
      expect(result.chunks.some((r) => r.sourcePage === c.page && c.target.test(r.content))).toBe(!c.withheld);
    });
    if (c.forbid) {
      it("excludes the sibling model evidence", () => {
        expect(result.chunks.filter((r) => c.forbid?.test(r.content))).toEqual([]);
      });
    }
    if (c.withheld) {
      it("rejects a quantity from the withheld table", () => {
        expect(judge(c.answer, sourceAt(c.page)?.index)?.verdict).toBe("unsupported");
      });
      return;
    }

    it("maps the citation to the physical PDF page and preserves the printed label", () => {
      expect(sourceAt(c.page)).toBeDefined();
      const label = c.pageLabel;
      if (label) {
        expect(result.chunks.some((r) => r.sourcePage === c.page && r.pageLabel === citationPageLabel(label))).toBe(true);
      }
    });
    verifierCheck(c.knownCorrectClaimMiss)("supports the correct claim on its cited page", () => {
      const verdict = judge(c.answer, sourceAt(c.page)?.index);
      expect(verdict?.verdict).toBe("supported");
      expect(verdict?.claims.every((claim) => claim.page === c.page)).toBe(true);
    });
    for (const { name, answer, evidence, knownMiss } of c.distractors ?? []) {
      if (evidence) {
        it("shows the " + name + " on the cited page", () => {
          expect(modelVisibleChunks(result.chunks).some((chunk) =>
            chunk.sourceUrl === c.source && chunk.sourcePage === c.page && evidence.test(chunk.content)
          )).toBe(true);
        });
      }
      verifierCheck(knownMiss)("rejects the " + name + " value", () => {
        expect(judge(answer, sourceAt(c.page)?.index)?.verdict).toBe("unsupported");
      });
    }
    const wrongPage = c.wrongPage;
    if (wrongPage) {
      it("rejects the correct value when the answer cites a different page", () => {
        const source = sourceAt(wrongPage);
        expect(source?.index).toBeGreaterThan(0);
        expect(source?.index).not.toBe(sourceAt(c.page)?.index);
        expect(modelVisibleChunks(result.chunks).some((chunk) =>
          chunk.sourceUrl === c.source && chunk.sourcePage === wrongPage
        )).toBe(true);
        expect(judge(c.answer, source?.index)?.verdict).toBe("unsupported");
      });
    }
  });
}
