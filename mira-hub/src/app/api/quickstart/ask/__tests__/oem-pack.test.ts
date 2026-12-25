import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.8" })) }));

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

const PDF = "a".repeat(64);
const EXTRACTION = "b".repeat(64);
const DOC = "AD_GS10_USER_GUIDE";
const TITLE = "DURApulse GS10 AC Drive User Manual";
const URL = "https://cdn.automationdirect.com/static/manuals/gs10m/gs10m.pdf";
const PACK_REF = "approved/gs10@2026-12";

function publicSource(url = URL) {
  return JSON.stringify({
    kind: "public_oem_source", publication: "GS10M", revision: "3rd Ed. Rev. C", title: TITLE, url,
  });
}

function approvedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    doc_id: DOC,
    manufacturer: "AutomationDirect",
    series: "GS10",
    kind: "fault",
    code: "EF",
    title: "External fault",
    body: "Approved exact-pack diagnostic excerpt.",
    pdf_page: "33",
    printed_page: "4-9",
    provenance_tier: "manual_cited",
    manifest_trust_tier: "manual_cited",
    manifest_pdf_sha256: PDF,
    manifest_extraction_sha256: EXTRACTION,
    approved_revision: true,
    canonical_pack_ref: PACK_REF,
    source_file: publicSource(),
    ...overrides,
  };
}

async function ask(question = "GS-10 EF", manufacturer = "AutomationDirect") {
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
  mocks.complete.mockResolvedValue({ content: "The manual discusses the condition [1].", provider: "groq" });
});

afterEach(() => vi.unstubAllEnvs());

describe("Quickstart exact OEM pack citations", () => {
  it("requires unrevoked independent approval with the ordinary shared-source gate unset", async () => {
    vi.stubEnv("MIRA_ENFORCE_APPROVED_RETRIEVAL", undefined);
    mocks.query.mockResolvedValue({ rows: [
      approvedRow({ approved_revision: false, body: "Unapproved revision should not reach the model." }),
      approvedRow(),
    ] });
    const response = await ask();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.citations).toEqual([{
      index: 1, title: TITLE, url: URL, page: 33, verified: true,
      edition: { publication: "GS10M", revision: "3rd Ed. Rev. C" },
      provenance: {
        kind: "approved_oem_pack",
        docId: DOC,
        pdfSha256: PDF,
        extractionSha256: EXTRACTION,
        canonicalPackRef: PACK_REF,
      },
    }]);
    expect(mocks.query.mock.calls[0][0]).toContain("a.revoked_at IS NULL");
    expect(mocks.query.mock.calls[0][0]).toContain("a.approval_source = 'canonical_drive_pack_registry:extraction-bound-v1'");
    expect(mocks.query.mock.calls[0][0]).toContain("a.doc_id IS NOT NULL AND");
    const prompt = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(prompt).toContain("Approved exact-pack");
    expect(prompt).not.toContain("Unapproved revision");
  });

  it("attaches the exact cited edition and deduplicates excerpts from its page", async () => {
    const laterExtraction = "c".repeat(64);
    const laterTitle = "DURApulse GS10 AC Drive User Manual, Fourth Edition";
    const laterUrl = "https://cdn.automationdirect.com/static/manuals/gs10m/gs10-fourth.pdf";
    mocks.query.mockResolvedValue({ rows: [
      approvedRow(),
      approvedRow({ id: 2, title: "Second excerpt from the same page" }),
      approvedRow({
        id: 3,
        manifest_extraction_sha256: laterExtraction,
        canonical_pack_ref: "approved/gs10@later",
        source_file: JSON.stringify({
          kind: "public_oem_source", publication: "GS10M", revision: "4th Ed. Rev. A", title: laterTitle, url: laterUrl,
        }),
      }),
    ] });
    mocks.complete.mockResolvedValue({ content: "The later reviewed edition covers it [2].", provider: "groq" });
    const body = await (await ask()).json();
    expect(body.citations).toMatchObject([{
      index: 2,
      title: laterTitle,
      url: laterUrl,
      page: 33,
      edition: { publication: "GS10M", revision: "4th Ed. Rev. A" },
      provenance: { kind: "approved_oem_pack", extractionSha256: laterExtraction, canonicalPackRef: "approved/gs10@later" },
    }]);
  });

  it("does not relabel verified normal retrieval even when its document, title and page resemble the pack", async () => {
    const normalChunk = {
      docId: `oem-pack:${DOC}@${PDF}:${EXTRACTION}`,
      manufacturer: "AutomationDirect", modelNumber: "GS10",
      content: "Corpus segment with the same locator.", title: TITLE,
      sourceUrl: URL, sourcePage: 33, rank: 1, verified: true,
      provenance: { kind: "approved_oem_pack", docId: DOC, pdfSha256: PDF, extractionSha256: EXTRACTION },
    } as ManualChunk;
    mocks.retrieve.mockResolvedValue([normalChunk]);
    const body = await (await ask()).json();
    // Preserves the full OEM manual title from the chunk while NEVER attaching
    // approved_oem_pack provenance/edition metadata from normal retrieval.
    expect(body.citations).toEqual([{
      index: 1, title: TITLE, url: URL, page: 33, verified: true,
    }]);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("does not read OEM pack rows when a vendor and letter-only code are the only clues", async () => {
    mocks.query.mockResolvedValue({ rows: [approvedRow(), approvedRow({ series: "GS2" })] });
    const body = await (await ask("What does EF mean on this AutomationDirect drive?")).json();
    expect(body.citations).toEqual([]);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.complete.mock.calls[0][0])).not.toContain("Approved exact-pack");
  });

  it("grounds EF on GS2 alone once the technician names the model", async () => {
    mocks.query.mockResolvedValue({ rows: [
      approvedRow({ body: "GS10 diagnostic excerpt." }),
      approvedRow({ series: "GS2", doc_id: "AD_GS2_USER_GUIDE", body: "GS2 diagnostic excerpt." }),
    ] });
    const body = await (await ask("What does EF mean on GS2?")).json();
    expect(body.citations).toMatchObject([{ provenance: { docId: "AD_GS2_USER_GUIDE" } }]);
    const prompt = JSON.stringify(mocks.complete.mock.calls[0][0]);
    expect(prompt).toContain("GS2 diagnostic excerpt.");
    expect(prompt).not.toContain("GS10 diagnostic excerpt.");
  });

  it("withholds a pack whose approved version has no safe public locator", async () => {
    mocks.query.mockResolvedValue({ rows: [
      approvedRow({ source_file: publicSource("/Users/operator/gs10-private.pdf"), body: "Private source body." }),
    ] });
    const body = await (await ask()).json();
    expect(body.citations).toEqual([]);
    expect(JSON.stringify(mocks.complete.mock.calls[0][0])).not.toContain("Private source body.");
    expect(JSON.stringify(body)).not.toContain("/Users/operator/");
  });
});
