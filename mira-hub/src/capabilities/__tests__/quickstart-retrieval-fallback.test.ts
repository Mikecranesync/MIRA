/**
 * Regression & unit tests for:
 *  1. Quickstart sequential fallback early-stop bug (Mike's live staging test:
 *     `Magnetek` -> "i have BE1 on a crane hoist" stopped after 1 loose
 *     `Flex-6EX2` radio-pendant chunk instead of querying structured/code OEM
 *     matches for `BE1`).
 *  2. Full OEM manual title propagation on Quickstart backend citations.
 *
 * Run: cd mira-hub && ./node_modules/.bin/vitest run src/capabilities/__tests__/quickstart-retrieval-fallback.test.ts
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";
import { QuickstartAnswer, type QuickstartCitation } from "@/factorylm-ui/QuickstartAnswer";
import {
  evaluateQuickstartFallback,
  extractQuickstartAlphanumericCodes,
  humanizeManualFilename,
  mergeQuickstartChunks,
  resolveQuickstartCitationTitle,
} from "@/capabilities/quickstart-retrieval";
import { resolveVendor, stripConflictingVendors } from "@/lib/vendor-relevance";

let ipCounter = 10;
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": `198.51.100.${(ipCounter++ % 240) + 1}` })),
}));

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  retrieve: vi.fn(),
  complete: vi.fn(),
}));

vi.mock("@/lib/tenant-context", () => ({
  withTenantContext: async (_tenant: string, fn: (client: { query: typeof mocks.query }) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));
vi.mock("@/lib/llm/cascade", () => ({ cascadeComplete: mocks.complete }));
vi.mock("@/lib/manual-rag", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/manual-rag")>()),
  retrieveManualChunks: mocks.retrieve,
}));

import { POST } from "@/app/api/quickstart/ask/route";

const IMPULSE_PDF_SHA256 = "87ca240e0208e1da4c57cce2a55f8caa9ff80cda9acd490f5b3dce6aa1450c20";
const EXTRACTION = "e".repeat(64);
const IMPULSE_TITLE = "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual";
const IMPULSE_EDITION_TITLE = "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)";
const IMPULSE_URL = "https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf";

const FLEX_RADIO_PENDANT_CHUNK: ManualChunk = {
  content: "Flex-6EX2 radio control transmitter operates overhead crane hoist bridge and trolley motions.",
  manufacturer: "Magnetek",
  modelNumber: "FLEX 6EX2",
  sourceUrl: "https://www.hoosiercrane.com/media/wysiwyg/Manuals/Magnetek/Flex-6EX2-System-Radio-Control-Equipment-Manual-191-50600-M000F.pdf",
  sourcePage: 14,
  title: "Flex-6EX2 System Radio Control Equipment Manual",
  rank: 0.18,
  verified: true,
};

function magnetekBe1PackRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 6226,
    doc_id: "MAGNETEK_IMPULSE_G_VG_4",
    manufacturer: "Magnetek",
    manifest_manufacturer: "Magnetek",
    series: "IMPULSE G+/VG+ Series 4",
    kind: "fault",
    code: "BE1",
    title: "BE1 Rollback Detect",
    body: "Torque Proving Fault (Section 6.2.3 BE1–Rollback Fault, p. 206). The VFD released the brake but detected more encoder feedback pulses during C08-04 than expected (C08-05).",
    pdf_page: "206",
    printed_page: "206",
    excerpt: "6.2.3 BE1–Rollback Fault — Torque Proving Fault (Section 6.1 p. 191, Section 6.2.3 p. 206)",
    provenance_tier: "manual_cited",
    manifest_trust_tier: "manual_cited",
    manifest_pdf_sha256: IMPULSE_PDF_SHA256,
    manifest_extraction_sha256: EXTRACTION,
    approved_revision: true,
    canonical_pack_ref: "approved/magnetek-impulse-g-vg-4@144-23910-r8",
    source_file: JSON.stringify({
      kind: "public_oem_source",
      publication: "144-23910",
      revision: "R8, Nov 2022",
      title: IMPULSE_TITLE,
      url: IMPULSE_URL,
    }),
    concepts: "fault:encoder_fault",
    structured_facts: { fault_class: "brake_encoder_feedback", detection_param: "C08-04" },
    rank: 2.4,
    ...overrides,
  };
}

async function ask(question: string, manufacturer?: string) {
  return POST(new Request("http://test/api/quickstart/ask/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question, manufacturer }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEON_DATABASE_URL", "postgres://test");
  mocks.retrieve.mockResolvedValue([]);
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.complete.mockResolvedValue({
    content: "**BE1 Rollback Detect** (`BE1-Rollback Fault`, Section 6.2.3) — check `C08-04` and `C08-05` [1].",
    provider: "groq",
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/quickstart/ask — sequential early-stop regression (Magnetek BE1)", () => {
  it("proves exact OEM edition (144-23910 R8, Nov 2022) and BE1 Rollback Detect / p.206 end-to-end across structured API and UI", async () => {
    // Primary BM25 returns 1 loosely matched Magnetek radio pendant chunk (no BE1!)
    mocks.retrieve.mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK]);
    // Structured OEM pack query returns the Magnetek IMPULSE G+/VG+ Series 4 BE1 record
    mocks.query.mockResolvedValueOnce({ rows: [magnetekBe1PackRow()] });

    const res = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(res.status).toBe(200);
    const body = await res.json();

    // Proves structured OEM pack lookup WAS executed despite primary chunks.length === 1
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("lower(trim(i.code)) = ANY(");
    expect(params).toContainEqual(["be1"]);

    // Context sent to LLM must carry BE1 Rollback Detect (IMPULSE G+/VG+ Series 4), NOT Flex-6EX2
    const promptText = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(promptText).toContain("BE1 Rollback Detect");
    expect(promptText).toContain("C08-04");
    expect(promptText).not.toContain("Flex-6EX2 radio control transmitter");

    // Returned citation carries exact OEM R8 PDF SHA-256 + official magnetekdrives.com URL + edition 144-23910 (R8, Nov 2022) + page 206 + verified: true
    expect(body.citations).toEqual([
      expect.objectContaining({
        index: 1,
        title: IMPULSE_TITLE,
        url: IMPULSE_URL,
        page: 206,
        verified: true,
        edition: { publication: "144-23910", revision: "R8, Nov 2022" },
        provenance: {
          kind: "approved_oem_pack",
          docId: "MAGNETEK_IMPULSE_G_VG_4",
          pdfSha256: IMPULSE_PDF_SHA256,
          extractionSha256: EXTRACTION,
          canonicalPackRef: "approved/magnetek-impulse-g-vg-4@144-23910-r8",
        },
      }),
    ]);

    // End-to-end UI rendering proof ($0 deterministic): exact edition, label, p.206, verified link, no unverified badge
    const html = renderToStaticMarkup(
      QuickstartAnswer({
        answer: body.answer,
        citations: body.citations as QuickstartCitation[],
        provider: body.provider,
      }),
    );
    expect(html).toContain("BE1 Rollback Detect");
    expect(html).toContain(IMPULSE_TITLE);
    expect(html).toContain("144-23910 (R8, Nov 2022)");
    expect(html).toContain("p.206");
    expect(html).toContain(`href="${IMPULSE_URL}"`);
    expect(html).not.toContain("Unverified source");
  });

  it("withholds structured OEM pack rows whose locator is unresolved (gdrive://), suppresses legacy chunk-ordinal page stamps, and marks fallback gdrive:// source explicitly unverified across API and UI", async () => {
    // Mirrors exact staging Neon knowledge_entries shape: source_page == chunk_index (1106) and verified == true on gdrive://
    const impulseBe1Chunk: ManualChunk = {
      content: "BE1 Rollback Detect, Description = Torque Proving Fault (Section 6.2.3 BE1-Rollback Fault, p. 206). Pulses during C08-04 exceeded C08-05.",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: "gdrive://drives-g-vg-4-manual.pdf",
      sourcePage: 1106,
      chunkIndex: 1106,
      title: IMPULSE_EDITION_TITLE,
      rank: 2.0,
      verified: true,
    };

    // Call 1 (verbose query): returns loose Flex-6EX2 radio pendant chunk
    // Call 2 (terse code pass "BE1"): returns the relabeled BE1 chunk from unresolved gdrive:// source
    mocks.retrieve
      .mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK])
      .mockResolvedValueOnce([impulseBe1Chunk]);
    // Structured pack returns a row with an unresolved gdrive:// source_file -> MUST be withheld by requirePublicSource!
    mocks.query.mockResolvedValueOnce({
      rows: [magnetekBe1PackRow({ source_file: "gdrive://drives-g-vg-4-manual.pdf" })],
    });

    const res = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mocks.retrieve).toHaveBeenCalledTimes(2);
    expect(mocks.retrieve.mock.calls[1][2]).toBe("BE1");

    const promptText = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(promptText).toContain("BE1 Rollback Detect");
    expect(promptText).not.toContain("Flex-6EX2 radio control transmitter");

    // Unresolved gdrive:// source MUST stay explicitly unverified (verified: false + unverifiedReason),
    // suppress chunk-ordinal mis-stamp 1106 to page: null, and never fabricate approved_oem_pack provenance.
    expect(body.citations).toEqual([
      {
        index: 1,
        title: IMPULSE_EDITION_TITLE,
        url: "gdrive://drives-g-vg-4-manual.pdf",
        page: null,
        verified: false,
        unverifiedReason: "unresolved_source_locator",
      },
    ]);

    // End-to-end UI proof ($0 deterministic): renders full edition title + explicit "Unverified source" badge + zero dead gdrive:// links
    const html = renderToStaticMarkup(
      QuickstartAnswer({
        answer: body.answer,
        citations: body.citations as QuickstartCitation[],
        provider: body.provider,
      }),
    );
    expect(html).toContain("BE1 Rollback Detect");
    expect(html).toContain(IMPULSE_EDITION_TITLE);
    expect(html).toContain('data-testid="quickstart-citation-unverified-1"');
    expect(html).toContain("Unverified source");
    expect(html).toContain("(unverified source)");
    expect(html).not.toContain('href="gdrive://');
    expect(html).not.toContain("p.1106");
    expect(html).not.toContain("p.354");
  });

  it("proves exact OEM edition (144-23910 R8, Nov 2022) and BE1 Rollback Detect / p.206 through the fallback knowledge_entries API and UI path when backed by a resolved public source", async () => {
    const resolvedFallbackChunk: ManualChunk = {
      content: "BE1 Rollback Detect — Torque Proving Fault (Section 6.2.3 BE1-Rollback Fault, p. 206). Check C08-04 and C08-05.",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: IMPULSE_URL,
      sourcePage: 206,
      chunkIndex: null,
      title: IMPULSE_EDITION_TITLE,
      rank: 2.1,
      verified: true,
    };

    mocks.retrieve
      .mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK])
      .mockResolvedValueOnce([resolvedFallbackChunk]);
    // No approved structured pack row -> route must resolve via terse code fallback pass ("BE1")
    mocks.query.mockResolvedValueOnce({ rows: [] });

    const res = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mocks.retrieve).toHaveBeenCalledTimes(2);
    expect(mocks.retrieve.mock.calls[1][2]).toBe("BE1");
    expect(body.citations).toEqual([
      {
        index: 1,
        title: IMPULSE_EDITION_TITLE,
        url: IMPULSE_URL,
        page: 206,
        verified: true,
      },
    ]);

    const html = renderToStaticMarkup(
      QuickstartAnswer({
        answer: body.answer,
        citations: body.citations as QuickstartCitation[],
        provider: body.provider,
      }),
    );
    expect(html).toContain("BE1 Rollback Detect");
    expect(html).toContain(IMPULSE_EDITION_TITLE);
    expect(html).toContain("p.206");
    expect(html).toContain(`href="${IMPULSE_URL}"`);
    expect(html).not.toContain("Unverified source");
    expect(html).not.toContain("p.354");
  });

  it("rejects wrong/unapproved OEM editions and binds verified BE1 citations exclusively to the verified R8 PDF/page 206", async () => {
    const wrongEditionR6Row = magnetekBe1PackRow({
      id: 6100,
      pdf_page: "198",
      printed_page: "198",
      body: "Legacy R6 wrong-edition text (p. 198) that must never reach the prompt or citations.",
      manifest_pdf_sha256: "a".repeat(64),
      manifest_extraction_sha256: "b".repeat(64),
      approved_revision: false,
      canonical_pack_ref: "unapproved/magnetek-impulse-g-vg-4@144-23910-r6",
      source_file: JSON.stringify({
        kind: "public_oem_source",
        publication: "144-23910",
        revision: "R6, May 2018",
        title: IMPULSE_TITLE,
        url: IMPULSE_URL,
      }),
    });
    const missingEditionRow = magnetekBe1PackRow({
      id: 6101,
      body: "Pack row missing publication/revision metadata must be withheld.",
      source_file: JSON.stringify({
        kind: "public_oem_source",
        publication: "",
        revision: "",
        title: IMPULSE_TITLE,
        url: IMPULSE_URL,
      }),
    });

    mocks.retrieve.mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK]);
    mocks.query.mockResolvedValueOnce({
      rows: [wrongEditionR6Row, missingEditionRow, magnetekBe1PackRow()],
    });

    const res = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(res.status).toBe(200);
    const body = await res.json();

    const promptText = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(promptText).toContain("BE1 Rollback Detect");
    expect(promptText).not.toContain("Legacy R6 wrong-edition text");
    expect(promptText).not.toContain("missing publication/revision metadata");

    expect(body.citations).toEqual([
      {
        index: 1,
        title: IMPULSE_TITLE,
        url: IMPULSE_URL,
        page: 206,
        verified: true,
        edition: { publication: "144-23910", revision: "R8, Nov 2022" },
        provenance: {
          kind: "approved_oem_pack",
          docId: "MAGNETEK_IMPULSE_G_VG_4",
          pdfSha256: IMPULSE_PDF_SHA256,
          extractionSha256: EXTRACTION,
          canonicalPackRef: "approved/magnetek-impulse-g-vg-4@144-23910-r8",
        },
      },
    ]);

    // When ONLY an unapproved wrong edition exists (no verified R8 row and no fallback), nothing is cited as verified
    mocks.retrieve.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mocks.query.mockResolvedValueOnce({ rows: [wrongEditionR6Row, missingEditionRow] });
    const resOnlyWrong = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(resOnlyWrong.status).toBe(200);
    const bodyOnlyWrong = await resOnlyWrong.json();
    expect(bodyOnlyWrong.citations).toEqual([]);

    // Unverified corpus fallback row (verified: false) stays explicitly unverified even with the real R8 HTTPS URL
    const unverifiedCorpusChunk: ManualChunk = {
      content: "BE1 Rollback Detect (unverified draft import).",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: IMPULSE_URL,
      sourcePage: 206,
      chunkIndex: null,
      title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R6, May 2018)",
      rank: 2.0,
      verified: false,
    };
    mocks.retrieve.mockResolvedValueOnce([]).mockResolvedValueOnce([unverifiedCorpusChunk]);
    mocks.query.mockResolvedValueOnce({ rows: [] });
    const resUnverifiedRow = await ask("i have BE1 on a crane hoist", "Magnetek");
    const bodyUnverifiedRow = await resUnverifiedRow.json();
    expect(bodyUnverifiedRow.citations).toEqual([
      {
        index: 1,
        title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R6, May 2018)",
        url: IMPULSE_URL,
        page: 206,
        verified: false,
        unverifiedReason: "unverified_corpus_row",
      },
    ]);
    const unverifiedHtml = renderToStaticMarkup(
      QuickstartAnswer({
        answer: bodyUnverifiedRow.answer,
        citations: bodyUnverifiedRow.citations as QuickstartCitation[],
        provider: bodyUnverifiedRow.provider,
      }),
    );
    expect(unverifiedHtml).toContain('data-testid="quickstart-citation-unverified-1"');
    expect(unverifiedHtml).toContain("Unverified source");
  });

  it("withholds structured packs and marks fallback citations explicitly unverified for every invalid HTTP(S) URL across API and UI", async () => {
    const invalidHttpUrls = [
      "http://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://",
      "https://bad host/drives-g-vg-4-manual.pdf",
      "https://127.0.0.1/drives-g-vg-4-manual.pdf",
      "https://localhost/drives-g-vg-4-manual.pdf",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.12/drives-g-vg-4-manual.pdf",
      "https://user:pass@www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://www.magnetekdrives.com:8443/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://intranet/drives-g-vg-4-manual.pdf",
    ];

    for (const badUrl of invalidHttpUrls) {
      const badPackRow = magnetekBe1PackRow({
        source_file: JSON.stringify({
          kind: "public_oem_source",
          publication: "144-23910",
          revision: "R8, Nov 2022",
          title: IMPULSE_TITLE,
          url: badUrl,
        }),
      });
      const badFallbackChunk: ManualChunk = {
        content: "BE1 Rollback Detect — Torque Proving Fault (Section 6.2.3, p. 206).",
        manufacturer: "Magnetek",
        modelNumber: "IMPULSE G+/VG+ Series 4",
        sourceUrl: badUrl,
        sourcePage: 206,
        chunkIndex: null,
        title: IMPULSE_EDITION_TITLE,
        rank: 2.0,
        verified: true,
      };

      mocks.retrieve.mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK]).mockResolvedValueOnce([badFallbackChunk]);
      mocks.query.mockResolvedValueOnce({ rows: [badPackRow] });

      const res = await ask("i have BE1 on a crane hoist", "Magnetek");
      expect(res.status).toBe(200);
      const body = await res.json();

      // Structured pack with invalid HTTP URL MUST be withheld (no approved_oem_pack provenance),
      // and fallback chunk MUST be explicitly downgraded to verified: false + unresolved_source_locator.
      expect(body.citations).toEqual([
        {
          index: 1,
          title: IMPULSE_EDITION_TITLE,
          url: badUrl,
          page: 206,
          verified: false,
          unverifiedReason: "unresolved_source_locator",
        },
      ]);

      // UI MUST NOT render an <a href> for any invalid/plaintext/blocked HTTP URL and MUST display Unverified source
      const html = renderToStaticMarkup(
        QuickstartAnswer({
          answer: body.answer,
          citations: body.citations as QuickstartCitation[],
          provider: body.provider,
        }),
      );
      expect(html).toContain('data-testid="quickstart-citation-unverified-1"');
      expect(html).toContain("Unverified source");
      expect(html).toContain("(unverified source)");
      expect(html).not.toContain(`href="${badUrl}"`);
      expect(html).toContain(`<span class="font-medium" style="color:#E2E8F0" data-testid="quickstart-citation-title-1">${IMPULSE_EDITION_TITLE}</span>`);
    }
  });

  it("does NOT stop early on a weak/low-rank BM25 chunk even without an alphanumeric fault code", async () => {
    const weakChunk: ManualChunk = {
      content: "General overview of crane drive mounting.",
      manufacturer: "AutomationDirect",
      modelNumber: "GS10",
      sourceUrl: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf",
      sourcePage: 4,
      title: "DURApulse GS10 AC Drive User Manual",
      rank: 0.008, // below WEAK_QUICKSTART_RANK (0.05)
      verified: true,
    };
    mocks.retrieve.mockResolvedValueOnce([weakChunk]);
    mocks.query.mockResolvedValueOnce({
      rows: [
        {
          id: 99,
          doc_id: "AD_GS10",
          manufacturer: "AutomationDirect",
          manifest_manufacturer: "AutomationDirect",
          series: "GS10",
          kind: "fault",
          code: "EF",
          title: "External fault",
          body: "External fault input triggered on terminal DI3.",
          pdf_page: "33",
          printed_page: "4-9",
          provenance_tier: "manual_cited",
          manifest_trust_tier: "manual_cited",
          manifest_pdf_sha256: IMPULSE_PDF_SHA256,
          manifest_extraction_sha256: EXTRACTION,
          approved_revision: true,
          canonical_pack_ref: "approved/gs10@2026-12",
          source_file: JSON.stringify({
            kind: "public_oem_source",
            publication: "GS10M",
            revision: "3rd Ed. Rev. C",
            title: "DURApulse GS10 AC Drive User Manual",
            url: "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf",
          }),
          rank: 2.5,
        },
      ],
    });
    mocks.complete.mockResolvedValue({ content: "External fault on DI3 [1].", provider: "groq" });

    const res = await ask("GS-10 EF", "AutomationDirect");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(body.citations[0]).toMatchObject({
      index: 1,
      title: "DURApulse GS10 AC Drive User Manual",
      page: 33,
    });
  });

  it("preserves full manual title from filename when knowledge_entries chunk.title is blank", async () => {
    const titlelessChunk: ManualChunk = {
      content: "Radio transmitter channel pairing instructions.",
      manufacturer: "Magnetek",
      modelNumber: "",
      sourceUrl:
        "https://www.hoosiercrane.com/media/wysiwyg/Manuals/Magnetek/Flex-6EX2-System-Radio-Control-Equipment-Manual-191-50600-M000F.pdf",
      sourcePage: 22,
      title: "",
      rank: 0.9,
      verified: true,
    };
    mocks.retrieve.mockResolvedValueOnce([titlelessChunk]);
    mocks.complete.mockResolvedValue({ content: "Follow channel pairing [1].", provider: "groq" });

    const res = await ask("radio transmitter channel pairing", "Magnetek");
    const body = await res.json();

    expect(body.citations).toEqual([
      {
        index: 1,
        title: "Magnetek Flex 6EX2 System Radio Control Equipment Manual 191 50600 M000F",
        url: titlelessChunk.sourceUrl,
        page: 22,
        verified: true,
      },
    ]);
  });
});

describe("quickstart-retrieval pure helpers & Magnetek vendor relevance", () => {
  it("extracts alphanumeric fault codes (BE1, BE0-2, F004, OC1) while excluding models (GS10, PF525) and units (480V, 60Hz)", () => {
    expect(extractQuickstartAlphanumericCodes("i have BE1 on a crane hoist")).toEqual(["BE1"]);
    expect(extractQuickstartAlphanumericCodes("Magnetek BE0-2 brake alarm on 480V 60Hz hoist")).toEqual(["BE0-2"]);
    expect(extractQuickstartAlphanumericCodes("PowerFlex 525 fault F004 on 10HP motor")).toEqual(["F004"]);
    expect(extractQuickstartAlphanumericCodes("GS-10 EF")).toEqual([]);
    expect(extractQuickstartAlphanumericCodes("What does EF mean on this AutomationDirect drive?")).toEqual([]);
  });

  it("evaluateQuickstartFallback identifies missing exact codes, weak rank, zero overlap, and sufficient matches", () => {
    expect(evaluateQuickstartFallback([], "any question").reason).toBe("empty");
    expect(
      evaluateQuickstartFallback([FLEX_RADIO_PENDANT_CHUNK], "i have BE1 on a crane hoist", "Magnetek"),
    ).toMatchObject({
      shouldFallback: true,
      reason: "missing_exact_code",
      missingAlphanumericCodes: ["BE1"],
      unindexedCodePassTokens: ["BE1"],
    });
    expect(
      evaluateQuickstartFallback(
        [{ ...FLEX_RADIO_PENDANT_CHUNK, rank: 0.01 }],
        "crane hoist radio transmitter",
        "Magnetek",
      ).reason,
    ).toBe("weak_rank");
    expect(
      evaluateQuickstartFallback(
        [{ ...FLEX_RADIO_PENDANT_CHUNK, rank: 0.8 }],
        "crane hoist radio transmitter",
        "Magnetek",
      ).reason,
    ).toBe("sufficient");
  });

  it("mergeQuickstartChunks drops loose non-code chunks when exact-code structured hits exist", () => {
    const be1Chunk: ManualChunk = {
      content: "BE1 Rollback Detect — Torque Proving Fault (Section 6.2.3, p. 206).",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: IMPULSE_URL,
      sourcePage: 206,
      title: IMPULSE_TITLE,
      rank: 2.5,
      verified: true,
    };
    const merged = mergeQuickstartChunks({
      primary: [FLEX_RADIO_PENDANT_CHUNK],
      structured: [be1Chunk],
      missingCodes: ["BE1"],
    });
    expect(merged).toEqual([be1Chunk]);
  });

  it("resolves human-readable manual titles from title, URL filename, or maker/model", () => {
    expect(humanizeManualFilename("gdrive://drives-g-vg-4-manual.pdf")).toBe("drives g vg 4 manual");
    expect(humanizeManualFilename("mira://seeds/gs10/1")).toBeNull();
    expect(
      resolveQuickstartCitationTitle(
        {
          title: "",
          manufacturer: "Magnetek",
          modelNumber: "IMPULSE G+/VG+ Series 4",
          sourceUrl: "mira://seeds/magnetek/1",
        },
        "Magnetek",
      ),
    ).toBe("Magnetek IMPULSE G+/VG+ Series 4 Manual");
    expect(
      resolveQuickstartCitationTitle(
        {
          title: "IMPULSE G+/VG+ Series 4 Technical Manual",
          manufacturer: "Magnetek",
          modelNumber: "IMPULSE G+/VG+ Series 4",
          sourceUrl: IMPULSE_URL,
        },
        "Magnetek IMPULSE G+/VG+ Series 4",
      ),
    ).toBe("IMPULSE G+/VG+ Series 4 Technical Manual");
  });

  it("resolves Magnetek / Columbus McKinnon in vendor-relevance and strips mislabeled AutomationDirect chunks", () => {
    expect(resolveVendor("Magnetek")).toBe("Magnetek");
    expect(resolveVendor("Columbus McKinnon")).toBe("Magnetek");
    expect(resolveVendor("IMPULSE G+ Series 4 BE1")).toBe("Magnetek");
    const filtered = stripConflictingVendors(
      [
        { manufacturer: "AutomationDirect", content: "mislabeled" },
        { manufacturer: "Magnetek", content: "correct" },
      ],
      "Magnetek",
    );
    expect(filtered).toEqual([{ manufacturer: "Magnetek", content: "correct" }]);
  });
});
