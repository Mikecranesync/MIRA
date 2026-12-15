/**
 * Grounding & citation-support regression tests for manual title and publication
 * number queries (Micro810 p.1 vs p.38 live customer-journey defect).
 *
 * Verifies BOTH:
 *   1. Retrieval surfaces front-matter / cover pages (p.1–p.3) for document
 *      title / publication-number questions while preserving model-scope gating.
 *   2. Cited-page support verification checks that the CITED page actually
 *      supports the requested title and publication number — not merely that a
 *      citation marker [n] exists.
 *
 * Run: cd mira-hub && npx vitest run src/capabilities/__tests__/document-metadata-grounding.test.ts
 */
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  checkDocumentMetadataSupport,
  classifyDocumentMetadataAsk,
  extractPrintedPublicationNumber,
  extractPrintedTitle,
  formatSupportedDocumentMetadata,
} from "@/capabilities/document-metadata-grounding";
import { retrieveNodeChunks } from "@/lib/manual-rag";

const MICRO810_P1 =
  "User Manual Original Instructions\nMicro810 Programmable\nControllers\n" +
  "Catalog Numbers 2080-LC10-12AWA, 2080-LC10-12QWB,\n2080-LC10-12QBB, 2080-LC10-12DWD";

const MICRO810_P2 =
  "Important User Information\nRead this document and the documents listed in the additional resources section.\n" +
  "Rockwell Automation Publication 2080-UM001G-EN-E - March 2015";

const MICRO810_P38 =
  "Troubleshooting\nError Code Table\nError Code | Description | Corrective Action\n" +
  "0x0010 | Watchdog timeout fault | Cycle power and inspect program scan time.\n" +
  "38 Rockwell Automation Publication 2080-UM001G-EN-E - March 2015";

const ABB_ACS150_P2 =
  "ACS150 drives User's manual\n3AFE68576032 REV F EN\nEFFECTIVE: 2012-06-01\n© 2012 ABB Oy. All Rights Reserved.";

const chunk = (page: number, content: string, filename = "oem-manual.pdf", docId = "doc-m810") => ({
  content,
  docId,
  sourceUrl: `node-doc/u1/${filename}`,
  sourcePage: page,
  title: filename,
});

describe("classifyDocumentMetadataAsk", () => {
  it("recognizes manual title + publication number asks", () => {
    expect(
      classifyDocumentMetadataAsk("What is the Micro810 manual title and publication number with page citation?"),
    ).toEqual({
      isMetadataAsk: true,
      asksTitle: true,
      asksPublicationNumber: true,
    });
    expect(classifyDocumentMetadataAsk("Give me the title of this manual")).toEqual({
      isMetadataAsk: true,
      asksTitle: true,
      asksPublicationNumber: false,
    });
    expect(classifyDocumentMetadataAsk("What is the document code or publication number?")).toEqual({
      isMetadataAsk: true,
      asksTitle: false,
      asksPublicationNumber: true,
    });
  });

  it("does not trigger on normal fault-code, parameter, or spec questions", () => {
    for (const q of [
      "What does Micro810 fault code 0x0010 mean?",
      "What supply voltage does the Micro810 accept?",
      "What is the catalog number for the 12-point relay model?",
      "How do I reset error number 38 on the drive?",
    ]) {
      expect(classifyDocumentMetadataAsk(q).isMetadataAsk, q).toBe(false);
    }
  });
});

describe("extractPrintedTitle and extractPrintedPublicationNumber", () => {
  it("extracts the Micro810 title from p.1 and returns null on p.38 error-code table", () => {
    expect(extractPrintedTitle(MICRO810_P1)).toBe("Micro810 Programmable Controllers");
    expect(extractPrintedTitle(MICRO810_P38)).toBeNull();
  });

  it("extracts the ABB ACS150 title and document code from p.2", () => {
    expect(extractPrintedTitle(ABB_ACS150_P2)).toBe("ACS150 drives User's manual");
    expect(extractPrintedPublicationNumber(ABB_ACS150_P2)).toBe("3AFE68576032");
  });

  it("extracts Rockwell publication number 2080-UM001G-EN-E from p.2", () => {
    expect(extractPrintedPublicationNumber(MICRO810_P2)).toBe("2080-UM001G-EN-E");
    expect(extractPrintedPublicationNumber(MICRO810_P1)).toBeNull();
  });
});

describe("checkDocumentMetadataSupport — cited page must support the answer", () => {
  const Q = "What is the Micro810 manual title and publication number with page citation?";

  it("does not attach one manual's publication number to another manual's title", () => {
    const chunks = [chunk(1, MICRO810_P1), chunk(2, "Publication 3AFE68576032", "different.pdf", "doc-other")];
    const answer = formatSupportedDocumentMetadata(Q, chunks)?.answer;
    expect(answer).toContain("Micro810 Programmable Controllers [1]");
    expect(answer).not.toContain("3AFE68576032");
  });

  it("declines a drive section heading without cover evidence", () => {
    const ask = "What is the manual title?";
    expect(formatSupportedDocumentMetadata(ask, [chunk(1, "Drive Operation\nNormal Mode")])).toBeNull();
    expect(formatSupportedDocumentMetadata(ask, [chunk(38, "Micro810 Controllers User Manual\nDrive Operation")])).toBeNull();
  });

  it("quotes the actual GS10 cover excerpt with its printed publication code", () => {
    const cover = "DURApulse GS10 Drive User Manual\nGS10_UMW\nOriginal Instructions";
    const reply = formatSupportedDocumentMetadata(Q, [chunk(1, "Overview."), chunk(1, cover)]);
    expect(reply?.answer).toContain("DURApulse GS10 Drive User Manual and the publication number is GS10_UMW [1]");
    expect(reply?.quotes.get("1")).toBe(cover);
  });

  it.each([
    [15, "See Rockwell Automation Publication 1756-UM001A-EN-E for programming examples."],
    [15, "Related Publications\nRockwell Automation Publication 1756-UM001A-EN-E"],
    [3, "Related Publications\nRockwell Automation Publication 1756-UM001A-EN-E"],
    [2, "For ControlLogix programming, see\nRockwell Automation Publication 1756-UM001A-EN-E"],
    [2, "Rockwell Automation Publication 1756-UM001A-EN-E"],
    [2, "Important User Information\nFor more information, consult the following:\nRockwell Automation Publication 1756-UM001A-EN-E"],
    [2, "Important User Information\nRead this document carefully.\nRockwell Automation Publication 1756-UM001A-EN-E"],
    [2, "ControlLogix System Reference Manual\nRockwell Automation Publication 1756-UM001A-EN-E"],
  ])("does not adopt another manual's publication code from reference page %s", (page, content) => {
    const title = chunk(1, MICRO810_P1);
    const references = chunk(page, content);
    const reply = formatSupportedDocumentMetadata(Q, [title, references]);
    expect(reply?.answer).toContain("the publication number is not printed");
    expect(reply?.answer).not.toContain("1756-UM001A-EN-E");
    expect(reply?.quotes.has("2")).toBe(false);
    const claimed = "The manual title is Micro810 Programmable Controllers [1], and the publication number is 1756-UM001A-EN-E [2].";
    expect(checkDocumentMetadataSupport(Q, claimed, [title, references]).ok).toBe(false);
  });

  it("preserves both excerpts when the publication excerpt identifies the same cover title", () => {
    const coverTitle = "DURApulse GS10 Drive User Manual\nOriginal Instructions";
    const coverNumber = "DURApulse GS10 Drive User Manual\nGS10_UMW\nOriginal Instructions";
    const reply = formatSupportedDocumentMetadata(Q, [chunk(1, coverTitle), chunk(1, coverNumber)]);
    expect(reply?.answer).toContain("GS10_UMW [1]");
    expect(reply?.quotes.get("1")).toBe(`${coverTitle}\n\n${coverNumber}`);
  });

  it("declines a publication fragment without identifying context even on the cover page", () => {
    const title = chunk(1, "DURApulse GS10 Drive User Manual\nOriginal Instructions");
    for (const content of ["GS10_UMW", "Publication 1756-UM001A-EN-E"]) {
      const reply = formatSupportedDocumentMetadata(Q, [title, chunk(1, content)]);
      expect(reply?.answer).toContain("the publication number is not printed");
      expect(reply?.quotes.get("1")).toBe(title.content);
    }
  });

  it("reproduces live defect: citing p.38 with 2080-UM001G-EN-E and omitting the title FAILS", () => {
    const chunks = [chunk(38, MICRO810_P38)];
    const verdict = checkDocumentMetadataSupport(
      Q,
      "The publication number is 2080-UM001G-EN-E [1].",
      chunks,
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reasons).toContain("missing_requested_title");
      expect(verdict.reasons).toContain("pub_number_not_on_cited_page");
      expect(verdict.repairedAnswer).toBeNull();
    }
  });

  it("fails when the answer states the title but cites p.38 (troubleshooting table, not title page) and repairs to p.1 + p.2", () => {
    const chunks = [chunk(1, MICRO810_P1), chunk(2, MICRO810_P2), chunk(38, MICRO810_P38)];
    const verdict = checkDocumentMetadataSupport(
      Q,
      "The manual title is Micro810 Programmable Controllers and the publication number is 2080-UM001G-EN-E [3].",
      chunks,
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reasons).toContain("title_not_on_cited_page");
      expect(verdict.repairedAnswer).toContain("Micro810 Programmable Controllers [1]");
      expect(verdict.repairedAnswer).toContain("2080-UM001G-EN-E [2]");
      // Repaired answer itself must pass the support check.
      expect(checkDocumentMetadataSupport(Q, verdict.repairedAnswer!, chunks).ok).toBe(true);
    }
  });

  it("fails when the answer cites p.1 for 2080-UM001G-EN-E even though p.1 does not print that number", () => {
    const chunks = [chunk(1, MICRO810_P1), chunk(2, MICRO810_P2)];
    const verdict = checkDocumentMetadataSupport(
      Q,
      "The manual title is Micro810 Programmable Controllers and the publication number is 2080-UM001G-EN-E [1].",
      chunks,
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reasons).toContain("pub_number_not_on_cited_page");
      expect(verdict.repairedAnswer).toContain("Micro810 Programmable Controllers [1]");
      expect(verdict.repairedAnswer).toContain("2080-UM001G-EN-E [2]");
    }
  });

  it("passes when Micro810 title cites p.1 [1] and publication number cites p.2 [2]", () => {
    const chunks = [chunk(1, MICRO810_P1), chunk(2, MICRO810_P2), chunk(38, MICRO810_P38)];
    const verdict = checkDocumentMetadataSupport(
      Q,
      "The manual title is Micro810 Programmable Controllers [1], and the publication number is 2080-UM001G-EN-E [2].",
      chunks,
    );
    expect(verdict).toEqual({ ok: true });
  });

  it("positive control: ABB ACS150 p.2 supporting both title and document code passes", () => {
    const chunks = [chunk(2, ABB_ACS150_P2, "abb-acs150.pdf", "doc-abb")];
    const verdict = checkDocumentMetadataSupport(
      "What is the ACS150 manual title and publication number with page citation?",
      "The manual title is ACS150 drives User's manual and the publication number is 3AFE68576032 [1].",
      chunks,
    );
    expect(verdict).toEqual({ ok: true });
  });

  it("withholds a publisher preface code until the matching cover can be corroborated", () => {
    const chunks = [chunk(2, MICRO810_P2)];
    const verdict = checkDocumentMetadataSupport(
      Q,
      "The publication number is 2080-UM001G-EN-E [1]; the manual title is not shown in the retrieved excerpts.",
      chunks,
    );
    expect(verdict.ok).toBe(false);
    expect(formatSupportedDocumentMetadata(Q, chunks)).toBeNull();
  });
});

describe("retrieveNodeChunks — front-matter retrieval for document-metadata asks", () => {
  const mkRow = (page: number, content: string, rank: number) => ({
    content,
    doc_id: "doc-m810",
    source_url: "node-doc/u1/oem-manual.pdf",
    source_page: page,
    page_start: page,
    page_label: String(page),
    page_chunk_order: "0",
    section_path: null,
    filename: "oem-manual.pdf",
    document_heading: MICRO810_P1,
    verified: true,
    lexemes: content.toLowerCase().split(/\W+/).filter(Boolean),
    rank,
  });

  function fakeClient(): PoolClient {
    const p1 = mkRow(1, MICRO810_P1, 0);
    const p2 = mkRow(2, MICRO810_P2, 0.1);
    const p38 = mkRow(38, MICRO810_P38, 0.95);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("SAVEPOINT") || sql.includes("RELEASE") || sql.includes("ROLLBACK")) return { rows: [] };
      // Front-matter lane query
      if (sql.includes("/* front-matter */")) {
        return { rows: [p1, p2] };
      }
      // Question IDF query: pretend Micro810/manual are on heading (names_document = true),
      // while "title"/"number" are not on p.1.
      if (sql.includes("names_document")) {
        return {
          rows: [
            { lex: "micro810", df: 30, n: 40, names_document: true },
            { lex: "manual", df: 25, n: 40, names_document: true },
            { lex: "titl", df: 2, n: 40, names_document: false },
            { lex: "public", df: 38, n: 40, names_document: false },
            { lex: "number", df: 15, n: 40, names_document: false },
          ],
        };
      }
      // Ordinary BM25 lexical search only returns body page p.38 (reproducing live miss where p.1 missed BM25).
      if (sql.includes("ts_rank_cd") || sql.includes("scored.score")) {
        return { rows: [p38] };
      }
      return { rows: [] };
    });
    return { query } as unknown as PoolClient;
  }

  it("surfaces PDF p.1 and p.2 ahead of p.38 when asking for manual title and publication number", async () => {
    const chunks = await retrieveNodeChunks(
      fakeClient(),
      "t-1",
      "What is the Micro810 manual title and publication number with page citation?",
      {
        nodeId: "n-1",
        unsPath: null,
        docIds: ["doc-m810"],
        validatedDocScope: true,
        rawQuery: "What is the Micro810 manual title and publication number with page citation?",
      },
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]!.sourcePage).toBe(1);
    expect(chunks[0]!.content).toContain("Micro810 Programmable");
    expect(chunks[1]!.sourcePage).toBe(2);
    expect(chunks[1]!.content).toContain("2080-UM001G-EN-E");
  });

  it("control: normal fault-code query does NOT inject front-matter p.1 ahead of p.38", async () => {
    const chunks = await retrieveNodeChunks(
      fakeClient(),
      "t-1",
      "What does Micro810 fault code 0x0010 mean?",
      {
        nodeId: "n-1",
        unsPath: null,
        docIds: ["doc-m810"],
        validatedDocScope: true,
        rawQuery: "What does Micro810 fault code 0x0010 mean?",
      },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.sourcePage).toBe(38);
  });

  it("control: sibling model (Micro820) and unlisted catalog number (2080-LC99-99ZZZ) metadata asks are still gated from the Micro810 manual", async () => {
    for (const q of [
      "What is the Micro820 manual title and publication number?",
      "What is the 2080-LC99-99ZZZ manual title and publication number?",
    ]) {
      const chunks = await retrieveNodeChunks(fakeClient(), "t-1", q, {
        nodeId: "n-1",
        unsPath: null,
        docIds: ["doc-m810"],
        validatedDocScope: true,
        rawQuery: q,
      });
      expect(chunks, q).toEqual([]);
    }
  });
});
