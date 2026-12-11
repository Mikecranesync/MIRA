import { describe, expect, it, vi } from "vitest";
import {
  APPROVED_PACK_PROVENANCE_TIERS,
  extractCodeTokens,
  isApprovedOemPackItem,
  itemMatchesNamedModels,
  lookupOemConceptCrosswalk,
  lookupOemPackItems,
  oemPackItemsToManualChunks,
  type OemPackQueryable,
} from "./oem-pack-lookup";

function sampleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    doc_id: "MAGNETEK_IMPULSE_G_MINI",
    manufacturer: "Magnetek",
    series: "IMPULSE G+ Mini",
    kind: "fault",
    code: "OC",
    title: "Overcurrent",
    body: "Output current exceeded limit.",
    pdf_page: "41",
    printed_page: "4-3",
    excerpt: "OC Overcurrent",
    provenance_tier: "colab_verified",
    manifest_trust_tier: "colab_verified",
    manifest_pdf_sha256: "abc123def456",
    concepts: "fault:overcurrent",
    rank: 2.5,
    ...overrides,
  };
}

describe("extractCodeTokens", () => {
  it("extracts industrial fault and parameter codes without duplicates", () => {
    expect(extractCodeTokens("PowerFlex 525 F004 and GS10 P01.12 or F004")).toEqual([
      "525",
      "f004",
      "gs10",
      "p01.12",
    ]);
  });

  it("extracts Siemens and ABB codes", () => {
    expect(extractCodeTokens("Siemens G120 r2131 F30011 ABB 2202")).toEqual([
      "g120",
      "r2131",
      "f30011",
      "2202",
    ]);
  });
});

describe("itemMatchesNamedModels (F1)", () => {
  it("rejects sibling prefix models like PowerFlex 40 for a PowerFlex 4 question", () => {
    expect(
      itemMatchesNamedModels(
        { docId: "ROCKWELL_PF40", manufacturer: "Rockwell Automation", series: "PowerFlex 40" },
        ["POWERFLEX 4"],
      ),
    ).toBe(false);
    expect(
      itemMatchesNamedModels(
        { docId: "ROCKWELL_PF4", manufacturer: "Rockwell Automation", series: "PowerFlex 4" },
        ["POWERFLEX 4"],
      ),
    ).toBe(true);
  });

  it("rejects GS10 for a GS1 question and PowerFlex 525 for a PowerFlex 755 question", () => {
    expect(
      itemMatchesNamedModels(
        { docId: "AUTOMATIONDIRECT_GS10", manufacturer: "AutomationDirect", series: "GS10" },
        ["GS1"],
      ),
    ).toBe(false);
    expect(
      itemMatchesNamedModels(
        { docId: "ROCKWELL_PF525", manufacturer: "Rockwell Automation", series: "PowerFlex 525" },
        ["POWERFLEX 755"],
      ),
    ).toBe(false);
  });
});

describe("isApprovedOemPackItem (F2)", () => {
  it("requires manifest trust tier, manifest PDF SHA-256, item tier, and PDF page", () => {
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: "deadbeef",
        pdfPage: "14",
      }),
    ).toBe(true);
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "",
        manifestPdfSha256: "",
        pdfPage: "14",
      }),
    ).toBe(false);
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: "deadbeef",
        pdfPage: "",
      }),
    ).toBe(false);
  });
});

describe("lookupOemPackItems", () => {
  it("returns empty array for blank query without hitting DB", async () => {
    const query = vi.fn();
    const res = await lookupOemPackItems({ query } as OemPackQueryable, "   ");
    expect(res).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("enforces revision-bound manifest approval in SQL and post-filter (F2)", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        sampleRow({ id: 1, manifest_trust_tier: "colab_verified", manifest_pdf_sha256: "sha1" }),
        sampleRow({ id: 2, manifest_trust_tier: "", manifest_pdf_sha256: "" }),
      ],
    });

    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "Magnetek overcurrent",
      { manufacturer: "Magnetek", kind: "fault", approvedOnly: true, limit: 5 },
    );

    expect(items.map((i) => i.id)).toEqual([1]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("JOIN oem_pack_manifests p ON p.doc_id = i.doc_id");
    expect(sql).toContain("lower(p.trust_tier) = ANY($3::text[])");
    expect(sql).toContain("p.pdf_sha256 <> ''");
    expect(sql).toContain("lower(i.manufacturer) LIKE $4");
    expect(sql).toContain("lower(i.kind) = $5");
    expect(params).toEqual([
      "Magnetek overcurrent",
      [],
      [...APPROVED_PACK_PROVENANCE_TIERS],
      "%magnetek%",
      "fault",
      5,
    ]);
  });

  it("allows scoped exact-code lookup on natural-language questions while rejecting sibling models (F1, F6)", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        sampleRow({
          id: 101,
          doc_id: "ROCKWELL_PF40",
          manufacturer: "Rockwell Automation",
          series: "PowerFlex 40",
          code: "F004",
          title: "UnderVoltage",
        }),
        sampleRow({
          id: 102,
          doc_id: "ROCKWELL_PF4",
          manufacturer: "Rockwell Automation",
          series: "PowerFlex 4",
          code: "F004",
          title: "UnderVoltage",
        }),
      ],
    });

    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "What does F004 mean on a PowerFlex 4?",
      { manufacturer: "Rockwell Automation", approvedOnly: true, limit: 6 },
    );

    expect(items.map((i) => i.id)).toEqual([102]);
    const [sql] = query.mock.calls[0];
    expect(sql).toContain("OR (cardinality($2::text[]) > 0 AND lower(i.code) = ANY($2::text[]))");
  });

  it("fails open with [] when migration 121 tables do not exist yet (42P01)", async () => {
    const err = Object.assign(new Error('relation "oem_pack_items" does not exist'), {
      code: "42P01",
    });
    const query = vi.fn().mockRejectedValue(err);
    const items = await lookupOemPackItems({ query } as OemPackQueryable, "Allen-Bradley F004");
    expect(items).toEqual([]);
  });

  it("rethrows non-42P01 database errors", async () => {
    const err = Object.assign(new Error("connection reset"), { code: "08006" });
    const query = vi.fn().mockRejectedValue(err);
    await expect(
      lookupOemPackItems({ query } as OemPackQueryable, "Allen-Bradley F004"),
    ).rejects.toThrow("connection reset");
  });
});

describe("lookupOemConceptCrosswalk", () => {
  it("returns mapped cross-vendor entries and filters by targetSeries", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          concept_id: "fault:overcurrent",
          concept_label: "Overcurrent",
          doc_id: "ROCKWELL_PF525",
          manufacturer: "Rockwell Automation",
          series: "PowerFlex 525",
          code: "F012",
          title: "HW OverCurrent",
          page_ref: "p.160",
          provenance_tier: "colab_verified",
        },
      ],
    });

    const rows = await lookupOemConceptCrosswalk(
      { query } as OemPackQueryable,
      "fault:overcurrent",
      { targetSeries: "PowerFlex", limit: 10 },
    );

    expect(rows).toEqual([
      {
        conceptId: "fault:overcurrent",
        conceptLabel: "Overcurrent",
        docId: "ROCKWELL_PF525",
        manufacturer: "Rockwell Automation",
        series: "PowerFlex 525",
        code: "F012",
        title: "HW OverCurrent",
        pageRef: "p.160",
        provenanceTier: "colab_verified",
      },
    ]);
  });

  it("fails open with [] when migration 121 tables do not exist yet", async () => {
    const err = Object.assign(new Error("undefined table"), { code: "42P01" });
    const query = vi.fn().mockRejectedValue(err);
    expect(
      await lookupOemConceptCrosswalk({ query } as OemPackQueryable, "fault:overcurrent"),
    ).toEqual([]);
  });
});

describe("oemPackItemsToManualChunks", () => {
  it("derives verified flag from the same manifest+item+hash+page approval rule (F2)", () => {
    const chunks = oemPackItemsToManualChunks([
      {
        id: 1,
        docId: "MAGNETEK_IMPULSE_G_MINI",
        manufacturer: "Magnetek",
        series: "IMPULSE G+ Mini",
        kind: "spec",
        code: "DC_BUS_WAIT",
        title: "DC Bus Discharge Wait Time",
        body: "Wait at least 5 minutes after power removal before servicing.",
        pdfPage: "14",
        printedPage: "1-6",
        excerpt: "Wait 5 minutes",
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: "abc123",
        concepts: "safety:dc_bus_discharge",
        rank: 1.9,
      },
      {
        id: 2,
        docId: "UNAPPROVED_DOC",
        manufacturer: "Magnetek",
        series: "IMPULSE G+ Mini",
        kind: "spec",
        code: "DC_BUS_WAIT",
        title: "DC Bus Discharge Wait Time",
        body: "Unverified row.",
        pdfPage: "14",
        printedPage: "1-6",
        excerpt: "Wait",
        provenanceTier: "colab_verified",
        manifestTrustTier: "",
        manifestPdfSha256: "",
        concepts: "",
        rank: 1.0,
      },
    ]);

    expect(chunks[0].verified).toBe(true);
    expect(chunks[1].verified).toBe(false);
  });
});
