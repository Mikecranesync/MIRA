import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookupPartnerCrosswalk, lookupPartnerItems } from "@/lib/partner-api/catalog";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  tenantContext: vi.fn(),
}));

vi.mock("@/lib/tenant-context", () => ({ withTenantContext: mocks.tenantContext }));

const TENANT = "5d6d5664-863e-4822-a4aa-2c625a102b1a";
const PDF = "a".repeat(64);
const EXTRACTION = "b".repeat(64);
const SOURCE = JSON.stringify({
  kind: "public_oem_source",
  title: "Demo GS10 drive manual",
  publication: "GS10M",
  revision: "C",
  url: "https://example.com/gs10.pdf",
});

function catalogRow(overrides: Record<string, unknown> = {}) {
  return {
    doc_id: "GS10",
    manufacturer: "AutomationDirect",
    series: "GS10",
    kind: "fault",
    code: "OC",
    title: "Overcurrent",
    body: "unlicensed source body",
    excerpt: "unlicensed source excerpt",
    pdf_page: "43",
    printed_page: "4-7",
    provenance_tier: "manual_cited",
    trust_tier: "candidate_manual_cited",
    pdf_sha256: PDF,
    extraction_sha256: EXTRACTION,
    approved_revision: true,
    source_file: SOURCE,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tenantContext.mockImplementation(
    async (_tenantId: string, callback: (client: { query: typeof mocks.query }) => Promise<unknown>) =>
      callback({ query: mocks.query }),
  );
});

describe("partner catalog lookups", () => {
  it("reads the approved external projection in one read-only transaction", async () => {
    mocks.query.mockResolvedValue({ rows: [catalogRow()] });
    const signal = new AbortController().signal;

    await expect(lookupPartnerItems(TENANT, {
      kind: "faults", q: "overcurrent", manufacturer: "AutomationDirect", series: "GS10",
      code: "OC", limit: 7,
    }, signal)).resolves.toEqual({
      catalogAvailable: true,
      items: [{
        doc_id: "GS10",
        manufacturer: "AutomationDirect",
        series: "GS10",
        kind: "fault",
        code: "OC",
        title: "Overcurrent",
        pdf_page: "43",
        printed_page: "4-7",
        pdf_sha256: PDF,
        provenance_tier: "manual_cited",
        trust_tier: "candidate_manual_cited",
        source_url: "https://example.com/gs10.pdf",
        source_title: "Demo GS10 drive manual",
        source_publication: "GS10M",
        source_revision: "C",
      }],
    });

    expect(mocks.tenantContext).toHaveBeenCalledExactlyOnceWith(
      TENANT, expect.any(Function), { readOnly: true, signal },
    );
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(params).toEqual([expect.any(Array), "overcurrent", ["fault"], "AutomationDirect", "GS10", "OC", 7]);
    expect(sql).toContain("lower(a.pdf_sha256) = lower(p.pdf_sha256)");
    expect(sql).toContain("lower(a.extraction_sha256) = lower(p.extraction_sha256)");
    expect(sql).toContain("a.revoked_at IS NULL");
    expect(sql).toContain("canonical_drive_pack_registry:extraction-bound-v1");
    expect(sql).not.toContain("i.body");
    expect(sql).not.toContain("i.excerpt");
  });

  it("withholds rows without an approved edition, approved public source or positive page", async () => {
    mocks.query.mockResolvedValue({ rows: [
      catalogRow({ approved_revision: false }),
      catalogRow({ provenance_tier: "tenant" }),
      catalogRow({ trust_tier: "unverified" }),
      catalogRow({ pdf_sha256: "" }),
      catalogRow({ extraction_sha256: "wrong digest" }),
      catalogRow({ pdf_page: "0" }),
      catalogRow({ source_file: "/private/cache/drive.pdf" }),
      catalogRow({ source_file: SOURCE.replace("example.com", "127.0.0.1") }),
    ] });
    await expect(lookupPartnerItems(TENANT, { kind: "specs", q: "braking", limit: 8 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    expect(mocks.query.mock.calls[0][1]).toContainEqual(["spec", "parameter", "safety_caution"]);
  });

  it("checks both independent crosswalk approvals and uses the cited item on each side", async () => {
    const approvedPair = {
      concept_id: "fault:overcurrent",
      kind: "fault",
      label: "Overcurrent",
      source: catalogRow(),
      target: catalogRow({ doc_id: "GS20", series: "GS20", code: "ocA", pdf_page: "125", printed_page: "" }),
    };
    mocks.query.mockResolvedValue({ rows: [
      approvedPair,
      { ...approvedPair, source: catalogRow({ approved_revision: false }) },
      { ...approvedPair, target: catalogRow({ source_file: "/private/target.pdf" }) },
    ] });

    await expect(lookupPartnerCrosswalk(TENANT, {
      concept: "fault:overcurrent", fromSeries: "GS10", toSeries: "GS20", limit: 5,
    })).resolves.toEqual({
      catalogAvailable: true,
      items: [{
        concept_id: "fault:overcurrent",
        kind: "fault",
        label: "Overcurrent",
        source: expect.objectContaining({ doc_id: "GS10", pdf_page: "43" }),
        target: expect.objectContaining({ doc_id: "GS20", pdf_page: "125", printed_page: null }),
      }],
    });

    const [sql, params] = mocks.query.mock.calls[0];
    expect(params).toEqual([expect.any(Array), "fault:overcurrent", null, "GS10", "GS20", 5]);
    expect(sql).toContain("i.id = m.item_id AND i.doc_id = m.doc_id");
    expect(sql).toContain("lower(m.provenance_tier) = ANY($1::text[])");
    expect(sql).toContain("s.doc_id <> t.doc_id");
  });

  it.each(["42P01", "42703"])("fails closed if catalog tables or migration columns are missing (%s)", async (code) => {
    mocks.query.mockRejectedValue({ code });
    await expect(lookupPartnerCrosswalk(TENANT, { q: "overcurrent", limit: 8 }))
      .resolves.toEqual({ catalogAvailable: false, items: [] });
  });

  it("leaves unexpected connection errors to the caller", async () => {
    const failure = new Error("unavailable database");
    mocks.query.mockRejectedValue(failure);
    await expect(lookupPartnerItems(TENANT, { kind: "faults", q: "OC", limit: 8 })).rejects.toBe(failure);
  });
});
