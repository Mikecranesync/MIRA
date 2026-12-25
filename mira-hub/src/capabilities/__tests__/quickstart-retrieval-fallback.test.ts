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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";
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

const PDF = "d".repeat(64);
const EXTRACTION = "e".repeat(64);
const IMPULSE_TITLE = "Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual";
const IMPULSE_URL = "https://cdn.columbusmckinnon.com/manuals/impulse-g-vg-series-4.pdf";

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
    title: "Brake Release Encoder Feedback Fault",
    body: "The VFD released the brake but detected more encoder feedback pulses during C08-04 than expected (C08-05).",
    pdf_page: "354",
    printed_page: "354",
    excerpt: "BE1 Brake Release Encoder Feedback Fault",
    provenance_tier: "manual_cited",
    manifest_trust_tier: "manual_cited",
    manifest_pdf_sha256: PDF,
    manifest_extraction_sha256: EXTRACTION,
    approved_revision: true,
    canonical_pack_ref: "approved/magnetek-impulse-g-vg-4@2026-12",
    source_file: JSON.stringify({
      kind: "public_oem_source",
      publication: "144-42000",
      revision: "Rev. F",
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
    content: "**BE1** is Brake Release Encoder Feedback Fault — check C08-04 and C08-05 [1].",
    provider: "groq",
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/quickstart/ask — sequential early-stop regression (Magnetek BE1)", () => {
  it("does NOT stop early on 1 unrelated Flex-6EX2 radio pendant chunk; queries structured OEM packs for BE1 and cites full manual title + p.354", async () => {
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

    // Context sent to LLM must carry BE1 (IMPULSE G+/VG+ Series 4), NOT the unrelated Flex-6EX2 radio pendant
    const promptText = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(promptText).toContain("Brake Release Encoder Feedback Fault");
    expect(promptText).toContain("C08-04");
    expect(promptText).not.toContain("Flex-6EX2 radio control transmitter");

    // Returned citation carries the full OEM manual title alongside page 354
    expect(body.citations).toEqual([
      expect.objectContaining({
        index: 1,
        title: IMPULSE_TITLE,
        url: IMPULSE_URL,
        page: 354,
        verified: true,
        edition: { publication: "144-42000", revision: "Rev. F" },
      }),
    ]);
  });

  it("falls back to a terse BE1 code pass against knowledge_entries when OEM packs return empty, displacing Flex-6EX2", async () => {
    const impulseBe1Chunk: ManualChunk = {
      content: "BE1 — Brake Release Encoder Feedback Fault. Pulses during C08-04 exceeded C08-05.",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: "gdrive://drives-g-vg-4-manual.pdf",
      sourcePage: 354,
      title: IMPULSE_TITLE,
      rank: 2.0,
      verified: true,
    };

    // Call 1 (verbose query): returns loose Flex-6EX2 radio pendant chunk
    // Call 2 (terse code pass "BE1"): returns the exact BE1 chunk from IMPULSE G+/VG+ Series 4
    mocks.retrieve
      .mockResolvedValueOnce([FLEX_RADIO_PENDANT_CHUNK])
      .mockResolvedValueOnce([impulseBe1Chunk]);
    mocks.query.mockResolvedValueOnce({ rows: [] });

    const res = await ask("i have BE1 on a crane hoist", "Magnetek");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mocks.retrieve).toHaveBeenCalledTimes(2);
    expect(mocks.retrieve.mock.calls[1][2]).toBe("BE1");

    const promptText = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(promptText).toContain("Brake Release Encoder Feedback Fault");
    expect(promptText).not.toContain("Flex-6EX2 radio control transmitter");

    expect(body.citations).toEqual([
      {
        index: 1,
        title: IMPULSE_TITLE,
        url: "gdrive://drives-g-vg-4-manual.pdf",
        page: 354,
        verified: true,
      },
    ]);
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
          manifest_pdf_sha256: PDF,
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
      content: "BE1 — Brake Release Encoder Feedback Fault.",
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+/VG+ Series 4",
      sourceUrl: IMPULSE_URL,
      sourcePage: 354,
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
          title: "IMPULSE G+/VG+ Series 4 Instruction Manual",
          manufacturer: "Magnetek",
          modelNumber: "IMPULSE G+/VG+ Series 4",
          sourceUrl: IMPULSE_URL,
        },
        "Magnetek IMPULSE G+/VG+ Series 4",
      ),
    ).toBe("IMPULSE G+/VG+ Series 4 Instruction Manual");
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
