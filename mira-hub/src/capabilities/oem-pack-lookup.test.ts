import { describe, expect, it, vi } from "vitest";
import { buildGroundedContext, chunksToSources } from "@/lib/manual-rag";
import {
  APPROVED_PACK_PROVENANCE_TIERS,
  extractCodeTokens,
  extractEquipmentModelHints,
  isApprovedOemPackItem,
  isBareCodeOnlyQuery,
  itemMatchesNamedModels,
  lookupOemConceptCrosswalk,
  lookupOemPackItems,
  oemPackItemsToManualChunks,
  type OemPackQueryable,
} from "./oem-pack-lookup";

const VALID_SHA = "a".repeat(64);
const OTHER_VALID_SHA = "b".repeat(64);
const VALID_EXTRACTION_SHA = "c".repeat(64);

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
    manifest_pdf_sha256: VALID_SHA,
    manifest_extraction_sha256: VALID_EXTRACTION_SHA,
    approved_revision: true,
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
  it("rejects sibling specific catalog identifiers that share a family token like GS10-21P0 vs GS10-42P0 (F1)", () => {
    // modelIdentitiesInText("GS10-21P0") yields BOTH "GS10" and "GS10-21P0".
    // A sibling item carrying "GS10-42P0" must NOT match via the shared "GS10" root.
    expect(
      itemMatchesNamedModels(
        { docId: "AUTOMATIONDIRECT_GS10-42P0", manufacturer: "AutomationDirect", series: "GS10-42P0" },
        ["GS10", "GS10-21P0"],
      ),
    ).toBe(false);
    expect(
      itemMatchesNamedModels(
        { docId: "AUTOMATIONDIRECT_GS10-21P0", manufacturer: "AutomationDirect", series: "GS10-21P0" },
        ["GS10", "GS10-21P0"],
      ),
    ).toBe(true);
    // A family-wide GS10 manual (no specific hyphenated catalog ID) is admitted
    // only under explicit family-wide coverage, and rejected when disabled.
    expect(
      itemMatchesNamedModels(
        { docId: "AUTOMATIONDIRECT_GS10", manufacturer: "AutomationDirect", series: "GS10" },
        ["GS10", "GS10-21P0"],
        { allowFamilyWideCoverage: true },
      ),
    ).toBe(true);
    expect(
      itemMatchesNamedModels(
        { docId: "AUTOMATIONDIRECT_GS10", manufacturer: "AutomationDirect", series: "GS10" },
        ["GS10", "GS10-21P0"],
        { allowFamilyWideCoverage: false },
      ),
    ).toBe(false);
  });

  it("does not mistake internal -FULL filename suffixes for a conflicting GS10 model (F12)", () => {
    expect(
      itemMatchesNamedModels(
        {
          docId: "AUTOMATIONDIRECT-GS10-FULL",
          manufacturer: "AutomationDirect",
          series: "AutomationDirect DuraPulse GS10 AC Drive (Full Manual)",
        },
        ["GS10", "GS10-21P0"],
      ),
    ).toBe(true);
    expect(
      itemMatchesNamedModels(
        {
          docId: "AUTOMATIONDIRECT-GS10-42P0",
          manufacturer: "AutomationDirect",
          series: "GS10-42P0",
        },
        ["GS10", "GS10-21P0"],
      ),
    ).toBe(false);
  });
});

describe("isApprovedOemPackItem (F2, F10)", () => {
  it("requires independent extraction-bound approval, 64-hex PDF + extraction digests, eligible tiers, and positive integer PDF page", () => {
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: true,
        pdfPage: "14",
      }),
    ).toBe(true);
    // F10: real compiler output (candidate_manual_cited / manual_cited) IS eligible once independently approved.
    expect(
      isApprovedOemPackItem({
        provenanceTier: "manual_cited",
        manifestTrustTier: "candidate_manual_cited",
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: true,
        pdfPage: "14",
      }),
    ).toBe(true);
    // Rejects identically labeled artifact row that lacks independent oem_pack_approvals record.
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: false,
        pdfPage: "14",
      }),
    ).toBe(false);
    // F2: Rejects missing or non-64-hex extraction digest.
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: "",
        approvedRevision: true,
        pdfPage: "14",
      }),
    ).toBe(false);
    // Rejects placeholder non-64-hex hashes like "deadbeef".
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: "deadbeef",
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: true,
        pdfPage: "14",
      }),
    ).toBe(false);
    // Rejects non-integer or missing PDF page.
    expect(
      isApprovedOemPackItem({
        provenanceTier: "colab_verified",
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: true,
        pdfPage: "p.14",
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

  it("enforces independent revision-bound approval in SQL and post-filter (F2)", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        sampleRow({ id: 1, manifest_pdf_sha256: VALID_SHA, approved_revision: true }),
        sampleRow({ id: 2, manifest_pdf_sha256: OTHER_VALID_SHA, approved_revision: false }),
        sampleRow({ id: 3, manifest_pdf_sha256: "deadbeef", approved_revision: true }),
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
    expect(sql).toContain("LEFT JOIN oem_pack_approvals a");
    expect(sql).toContain("lower(a.extraction_sha256) = lower(p.extraction_sha256)");
    expect(sql).toContain("a.doc_id IS NOT NULL");
    expect(sql).toContain("p.pdf_sha256 ~* '^[0-9a-f]{64}$'");
    expect(sql).toContain("lower(i.manufacturer) LIKE $3");
    expect(sql).toContain("lower(i.kind) = $4");
    expect(params).toEqual([
      "Magnetek overcurrent",
      [...APPROVED_PACK_PROVENANCE_TIERS],
      "%magnetek%",
      "fault",
      5,
    ]);
  });

  it("sends contiguous parameter slots with no unused $2 on unscoped text search (F9)", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [sampleRow({ id: 7 })] });
    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "Magnetek overcurrent",
      { approvedOnly: true, limit: 6 },
    );
    expect(items.map((i) => i.id)).toEqual([7]);
    const [sql, params] = query.mock.calls[0];
    const refs = new Set(Array.from(sql.matchAll(/\$(\d+)/g), (m) => Number(m[1])));
    for (let i = 1; i <= params.length; i += 1) {
      expect(refs.has(i)).toBe(true);
    }
  });

  it("blocks wrong-model Siemens V20 F4 on a G120 question and returns [] when only Siemens is selected with no model (F1)", async () => {
    expect(extractEquipmentModelHints("What does F4 mean on a SINAMICS G120?")).toContain("G120");
    const query = vi.fn().mockResolvedValue({
      rows: [
        sampleRow({
          id: 201,
          doc_id: "SIEMENS_V20",
          manufacturer: "Siemens",
          series: "SINAMICS V20",
          code: "F4",
          title: "Inverter Overtemperature",
        }),
        sampleRow({
          id: 202,
          doc_id: "SIEMENS_G120",
          manufacturer: "Siemens",
          series: "SINAMICS G120",
          code: "F4",
          title: "G120 Fault 4",
        }),
      ],
    });

    const g120Items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "What does F4 mean on a SINAMICS G120?",
      { manufacturer: "Siemens", approvedOnly: true, limit: 6 },
    );
    expect(g120Items.map((i) => i.id)).toEqual([202]);

    query.mockClear();
    const vendorOnlyItems = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "What does F4 mean?",
      { manufacturer: "Siemens", approvedOnly: true, limit: 6 },
    );
    expect(vendorOnlyItems).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("pushes model pre-filtering into SQL before LIMIT so 250+ sibling rows never hide the applicable row (F8)", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        sampleRow({
          id: 251,
          doc_id: "SIEMENS_G120",
          manufacturer: "Siemens",
          series: "SINAMICS G120",
          code: "F4",
        }),
      ],
    });
    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "SINAMICS G120 F4",
      { manufacturer: "Siemens", approvedOnly: true, limit: 6 },
    );
    expect(items.map((i) => i.id)).toEqual([251]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("LIKE ANY(");
    expect(params).toContainEqual(expect.arrayContaining(["%g120%"]));
  });

  it("rejects bare fault-code queries with no equipment scope so unrelated devices never enter context (F6)", async () => {
    expect(isBareCodeOnlyQuery("F004", ["f004"])).toBe(true);
    expect(isBareCodeOnlyQuery("What does fault F004 mean on this drive?", ["f004"])).toBe(true);
    expect(isBareCodeOnlyQuery("What does fault F004 mean on a PowerFlex 525?", ["f004", "525"])).toBe(false);

    const query = vi.fn().mockResolvedValue({ rows: [sampleRow({ id: 99, code: "F004" })] });
    const bare = await lookupOemPackItems({ query } as OemPackQueryable, "F004", { approvedOnly: true });
    expect(bare).toEqual([]);
    expect(query).not.toHaveBeenCalled();

    const genericBare = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "What does fault F004 mean?",
      { approvedOnly: true },
    );
    expect(genericBare).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("pages deterministically past 18 earlier sibling rows to find the only applicable model row (F8)", async () => {
    const siblingRows = Array.from({ length: 18 }, (_, idx) =>
      sampleRow({
        id: idx + 1,
        doc_id: `AUTOMATIONDIRECT_GS10-4${idx + 1}P0`,
        manufacturer: "AutomationDirect",
        series: `GS10-4${idx + 1}P0`,
        code: "ocA",
        title: "Overcurrent during accel",
        rank: 2.5,
      }),
    );
    const targetRow = sampleRow({
      id: 19,
      doc_id: "AUTOMATIONDIRECT_GS10-21P0",
      manufacturer: "AutomationDirect",
      series: "GS10-21P0",
      code: "ocA",
      title: "Overcurrent during accel",
      rank: 2.5,
    });
    const allRows = [...siblingRows, targetRow];
    const query = vi.fn().mockImplementation((_sql: string, params: unknown[]) => {
      const pageSize = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      return Promise.resolve({ rows: allRows.slice(offset, offset + pageSize) });
    });

    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "GS10-21P0 ocA fault",
      { manufacturer: "AutomationDirect", approvedOnly: true, limit: 6 },
    );

    expect(items.map((i) => i.id)).toEqual([19]);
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
    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "Allen-Bradley PowerFlex 525 F004",
    );
    expect(items).toEqual([]);
  });

  it("rethrows non-42P01 database errors", async () => {
    const err = Object.assign(new Error("connection reset"), { code: "08006" });
    const query = vi.fn().mockRejectedValue(err);
    await expect(
      lookupOemPackItems({ query } as OemPackQueryable, "Allen-Bradley PowerFlex 525 F004"),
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
        manifestPdfSha256: VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: true,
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
        manifestTrustTier: "colab_verified",
        manifestPdfSha256: OTHER_VALID_SHA,
        manifestExtractionSha256: VALID_EXTRACTION_SHA,
        approvedRevision: false,
        concepts: "",
        rank: 1.0,
      },
    ]);

    expect(chunks[0].verified).toBe(true);
    expect(chunks[1].verified).toBe(false);
    // F11: two distinct manuals sharing PDF page 14 must receive distinct [1] and [2] markers.
    const ctx = buildGroundedContext(chunks);
    const sources = chunksToSources(chunks);
    expect(ctx).toContain("[1] Magnetek IMPULSE G+ Mini, p.14");
    expect(ctx).toContain("[2] Magnetek IMPULSE G+ Mini, p.14");
    expect(sources.map((s) => s.index)).toEqual([1, 2]);
  });
});
