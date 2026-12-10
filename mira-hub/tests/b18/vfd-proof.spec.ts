import { expect, test } from "@playwright/test";
import { getDocumentProxy } from "unpdf";
import { citationSourceKey } from "../../src/capabilities/citation-source-key";
import type { PoolClient } from "pg";
import { notebookQuestionTopK } from "../../src/capabilities/reranker";
import { buildGroundedContext, retrieveNodeChunks, type ManualChunk } from "../../src/lib/manual-rag";
import { chunkText } from "../../src/lib/node-knowledge-ingest";
import { classifyIntent, expandIndustrialQuery, rerankChunks } from "../../src/lib/notebook-query";
import pf525 from "../../../mira-bots/shared/drive_packs/packs/powerflex_525/pack.json";
import { loadManual, manuals } from "./oem-fixtures";

const [atv320, g120c] = manuals;

const siemensRampRow = /\bp1120\[0\.\.\.n\].*?ramp.up time.*?factory setting:.*?10\.000\s*\[s\]/i;

const pdfCases = [
  {
    ...atv320,
    model: "Schneider ATV320",
    lookup: 'For an ATV320, where do I check or adjust "ACC" acceleration time?',
    row: /\[Acceleration\]\s*ACC\s+0\.00 to 6,000 s\s*\(2\)\s*3\.0 s/i,
  },
  {
    ...g120c,
    model: "Siemens SINAMICS G120C",
    lookup: 'For a SINAMICS G120C, where do I check or adjust "p1120" ramp-up time?',
    row: siemensRampRow,
  },
  {
    model: "Siemens SINAMICS G120 (CU240B-2/CU240E-2)",
    file: "SIEMENS_SINAMICS_G120_CU240.pdf",
    source: "https://cache.industry.siemens.com/dl/files/919/109817919/att_1133702/v1/G120_CU240BE-2_list_man_0223_en-US.pdf",
    sha256: "d6a1e4b9728de4d577b00dd5a81af761c7f57809afbe2557791d3870054912af",
    page: 179,
    lookup: 'For a G120 with a CU240E-2, where do I check or adjust "p1120" ramp-up time?',
    row: siemensRampRow,
  },
  {
    model: "Yaskawa GA500",
    file: "ga500.pdf",
    source: "https://www.yaskawa.com/delegate/getAttachment?documentId=SIEPC71061752&cmd=documents&documentName=SIEPC71061752.pdf",
    sha256: "d9476ba34bcae17252c03b38940044c49144df9f9eb6d557fb3adfac72f2b603",
    page: 386,
    lookup: 'For a North American GA500, where do I check or adjust "C1-02" deceleration time 1?',
    row: /\bC1-02\s*\(0201\)\s*RUN\s*Deceleration Time 1\b|\bC1-02\s+Deceleration Time 1\b/i,
  },
  {
    model: "Yaskawa A1000 (Traverse software)",
    file: "a1000.pdf",
    source: "https://www.yaskawa.com/delegate/getAttachment?documentId=TM.A1000SW.029&cmd=documents&documentName=TM.A1000SW.029.pdf",
    sha256: "e776afe0d366fc13ee0b486deabadcf4eaff5ef474613a863b4a91ed2e3a7113",
    page: 9,
    lookup: 'On an A1000 running Traverse software VSA91019, where do I check or adjust "P1-02" disturbed waveform amplitude?',
    row: /\bP1-02\s*\(601h\)\s+Disturbed Waveform Amplitude\b/i,
  },
  {
    model: "ABB ACS355",
    file: "acs355.pdf",
    source: "https://library.e.abb.com/public/805f31a82d524d8aa8a750011e2cd001/EN_ACS355_UM_E_A5.pdf",
    sha256: "49aab44098854107ee26a9b702bd23afc004fbb98d7a76d137ba12455699eeac",
    page: 233,
    lookup: 'For an ACS355, where do I check or adjust parameter 2202, "acceleration time 1"?',
    row: /\b2202\s+ACCELER\s+TIME 1\b.*?\b5\.0 s\b/i,
  },
  {
    model: "ABB ACS580",
    file: "acs580.pdf",
    source: "https://search.abb.com/library/Download.aspx?DocumentID=3AXD50000016097&LanguageCode=en&DocumentPartId=1&Action=Launch",
    sha256: "8d1b3a25cac85e7d03b181e1490c0533ee5312633781c1b52d728a76459487b6",
    // Printed page 347. The citation viewer needs the physical PDF page.
    page: 345,
    lookup: 'For an ACS580, where do I check or adjust "30.30" overvoltage control?',
    row: /\b30\.30\s+Overvoltage control\b.*?brake chopper and resistor, or a regenerative supply unit.*?disabled/i,
  },
] as const;

const acs580 = pdfCases[6];
const siemensCases = [pdfCases[1], pdfCases[2]] as const;

type Candidate = ManualChunk & { docId: string; sourcePage: number };
type PdfCase = (typeof pdfCases)[number];
type PageProof = Pick<Candidate, "docId" | "sourceUrl" | "sourcePage"> & { row: RegExp };

function rank(question: string, candidates: Candidate[]) {
  return rerankChunks(expandIndustrialQuery(question), candidates, {
    intent: classifyIntent(question),
    demoteNavigation: true,
  }).slice(0, notebookQuestionTopK());
}

function renderedEvidence(chunks: ManualChunk[], citation: number): string[] {
  return buildGroundedContext(chunks)
    .split("\n\n---\n\n")
    .filter((block) => block.startsWith(`[${citation}] `))
    .map((block) => block.slice(block.indexOf("\n") + 1).replace(/\s+/g, " "));
}

function expectPageProof(ranked: ManualChunk[], { row, ...expected }: PageProof) {
  expect(ranked.length, "Hub admitted evidence for the question").toBeGreaterThan(0);
  const [first] = ranked;
  expect(first, "first cited document and physical page").toMatchObject(expected);
  expect(citationSourceKey(first)).toBe(
    `${expected.docId}::${expected.sourceUrl}::${expected.sourcePage}`,
  );
  expect(renderedEvidence(ranked, 1).join(" "), "row in rendered citation [1]").toMatch(row);
}

async function loadPdfEvidence(directory: string, fixture: PdfCase) {
  const { buffer } = await loadManual(directory, fixture);
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  try {
    // Reassemble the text items like unpdf's page extraction, retaining line boundaries for chunkText.
    const pages = await Promise.all([1, fixture.page - 1, fixture.page + 1, fixture.page].map(async (sourcePage) => {
      const page = await pdf.getPage(sourcePage);
      const { items } = await page.getTextContent();
      const content = items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");
      return { sourcePage, content };
    }));
    const [cover, ...parameterPages] = pages;
    const pageCandidates: Candidate[] = parameterPages.map((page) => ({
      ...page,
      docId: fixture.file,
      sourceUrl: fixture.source,
      title: fixture.file,
      manufacturer: "",
      modelNumber: "",
      rank: 1,
    }));
    const candidates = pageCandidates.flatMap((page) =>
      chunkText(page.content).map((content) => ({ ...page, content })),
    );
    return { cover: chunkText(cover.content)[0], candidates, pageCandidates };
  } finally {
    await pdf.destroy();
  }
}

for (const fixture of pdfCases) {
  test(`${fixture.model}: rank its parameter page and bind its citation`, async ({}, info) => {
    const directory = process.env.B18_MANUAL_DIR;
    if (!directory) return test.skip(true, "Set B18_MANUAL_DIR to the directory of the hash-pinned OEM PDFs");
    const { candidates } = await loadPdfEvidence(directory, fixture);
    for (const pool of [candidates, [...candidates].reverse()]) {
      expectPageProof(rank(fixture.lookup, pool), {
        docId: fixture.file,
        sourceUrl: fixture.source,
        sourcePage: fixture.page,
        row: fixture.row,
      });
    }
    await info.attach("OEM page", {
      body: JSON.stringify({ file: fixture.file, sha256: fixture.sha256, pdfPage: fixture.page }),
      contentType: "application/json",
    });
  });
}

test("ABB ACS580: a whole-page chunk cannot prove the 30.30 row", async () => {
  const directory = process.env.B18_MANUAL_DIR;
  if (!directory) return test.skip(true, "Set B18_MANUAL_DIR to the directory of the hash-pinned OEM PDFs");
  const { pageCandidates, candidates } = await loadPdfEvidence(directory, acs580);
  const wholePage = pageCandidates.find((page) => page.sourcePage === acs580.page)!;
  expect(wholePage.content.replace(/\s+/g, " ")).toMatch(acs580.row);
  const proof = { docId: acs580.file, sourceUrl: acs580.source, sourcePage: 345, row: acs580.row };
  expect(() => expectPageProof([wholePage], proof)).toThrow("row in rendered citation [1]");
  expectPageProof(rank(acs580.lookup, candidates), proof);
});

// The offline project exercises the deterministic notebook path without inference services.
test.beforeAll(() => {
  process.env.NOTEBOOK_HYBRID_RETRIEVAL = "0";
  process.env.NOTEBOOK_RERANK = "0";
  process.env.NOTEBOOK_LEXICAL_V2 = "0";
});

for (const [question, expected] of [
  [siemensCases[0].lookup, {
    docId: "SIEMENS_SINAMICS_G120C_LIST.pdf",
    sourceUrl: "https://cache.industry.siemens.com/dl/files/922/109817922/att_1133717/v1/G120C_list_man_0223_en-US.pdf",
    sourcePage: 150,
    row: siemensRampRow,
  }],
  [siemensCases[1].lookup, {
    docId: "SIEMENS_SINAMICS_G120_CU240.pdf",
    sourceUrl: "https://cache.industry.siemens.com/dl/files/919/109817919/att_1133702/v1/G120_CU240BE-2_list_man_0223_en-US.pdf",
    sourcePage: 179,
    row: siemensRampRow,
  }],
] as const) {
  for (const order of [siemensCases, [...siemensCases].reverse()]) {
    test(`Siemens mixed manuals: ${expected.docId} with ${order[0].file} first`, async () => {
      const directory = process.env.B18_MANUAL_DIR;
      if (!directory) return test.skip(true, "Set B18_MANUAL_DIR to the directory of the hash-pinned OEM PDFs");
      const manuals = await Promise.all(order.map((fixture) => loadPdfEvidence(directory, fixture)));
      const rows = manuals.flatMap(({ cover, candidates }) =>
        candidates.map((chunk) => ({
          doc_id: chunk.docId,
          source_url: chunk.sourceUrl,
          page_start: chunk.sourcePage,
          content: chunk.content,
          filename: chunk.title,
          document_heading: cover,
          rank: chunk.rank,
        })),
      );
      // Both documents contain the requested row. The client only supplies candidate
      // rows; the Hub owns cover/filename applicability, ranking and the final cut.
      for (const fixture of order) {
        expect(rows.filter((row) => row.doc_id === fixture.file).map((row) => row.content.replace(/\s+/g, " ")))
          .toEqual(expect.arrayContaining([expect.stringMatching(siemensRampRow)]));
      }
      const docIds = order.map(({ file }) => file);
      const offered = new Set<string>();
      const client = {
        async query(sql: string, params: unknown[]) {
          if (!sql.includes("ts_rank_cd(")) return { rows: [] };
          const scoped = rows.filter((row) => (params[4] as string[]).includes(row.doc_id));
          for (const row of scoped) offered.add(row.doc_id);
          return { rows: scoped.map((row) => ({ ...row })) };
        },
      } as unknown as PoolClient;
      const ranked = await retrieveNodeChunks(client, "vfd-proof-tenant", question, {
        nodeId: "vfd-proof-notebook",
        unsPath: null,
        docIds,
        validatedDocScope: true,
        topK: notebookQuestionTopK(),
      });
      expect([...offered], "both manuals reached retrieval in the specified order").toEqual(docIds);
      expect([...new Set(ranked.map((chunk) => chunk.docId))], "only the requested manual is admitted").toEqual([expected.docId]);
      expectPageProof(ranked, expected);
    });
  }
}

test("Rockwell PowerFlex 525: rank the verified pack's acceleration row and cite it", () => {
  const question = 'For a PowerFlex 525, where do I check or adjust "P041" acceleration time 1?';
  const sourceUrl = "https://literature.rockwellautomation.com/idc/groups/literature/documents/um/520-um001_-en-e.pdf";
  const docId = "520-UM001O-EN-E";
  const candidates = pf525.parameters.flatMap(({ parameter_id, name, source_citation }) => {
    if (!source_citation?.doc.includes(docId)) return [];
    return [{
      docId,
      sourceUrl,
      title: docId,
      sourcePage: Number(source_citation.page),
      manufacturer: "Rockwell",
      modelNumber: "PowerFlex 525",
      content: `${parameter_id} ${name}\n${source_citation.excerpt}`,
      rank: 1,
    }];
  });
  expect(pf525.parameters.find(({ parameter_id }) => parameter_id === "P041")).toMatchObject({
    default: "10.00",
    unit: "s",
    provenance_tier: "manual_cited",
    source_citation: { doc: expect.stringContaining(docId), page: "65" },
  });
  const proof = {
    docId,
    sourceUrl,
    sourcePage: 65,
    row: /\bP041 Accel Time 1\s+P041.*?\b10\.00 s\b/i,
  };
  for (const pool of [candidates, [...candidates].reverse()]) {
    const ranked = rank(question, pool);
    expect(renderedEvidence(ranked.slice(0, 1), 1)[0], "first ranked PowerFlex row").toMatch(proof.row);
    expectPageProof(ranked, proof);

    const language = candidates.find((chunk) => chunk.content.startsWith("P030 Language"))!;
    expect(language.sourcePage).toBe(65);
    const wrongFirst = [language, ...ranked.filter((chunk) => chunk !== language)].slice(0, notebookQuestionTopK());
    expectPageProof(wrongFirst, proof);
    expect(() => {
      expect(renderedEvidence(wrongFirst.slice(0, 1), 1)[0], "first ranked PowerFlex row").toMatch(proof.row);
    }).toThrow("first ranked PowerFlex row");
  }
});
