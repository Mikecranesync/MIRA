import { describe, expect, it, vi } from "vitest";
import {
  APPROVED_PACK_PROVENANCE_TIERS,
  extractCodeTokens,
  itemMatchesNamedModels,
  lookupOemConceptCrosswalk,
  lookupOemPackItems,
  oemPackItemsToManualChunks,
  type OemPackQueryable,
} from "./oem-pack-lookup";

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

describe("lookupOemPackItems", () => {
  it("returns empty array for blank query without hitting DB", async () => {
    const query = vi.fn();
    const res = await lookupOemPackItems({ query } as OemPackQueryable, "   ");
    expect(res).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("maps rows and applies manufacturer, series, and kind filters", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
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
          concepts: "fault:overcurrent",
          rank: 2.5,
        },
      ],
    });

    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "Magnetek overcurrent",
      { manufacturer: "Magnetek", kind: "fault", approvedOnly: true, limit: 5 },
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 42,
      docId: "MAGNETEK_IMPULSE_G_MINI",
      manufacturer: "Magnetek",
      code: "OC",
      pdfPage: "41",
      rank: 2.5,
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("lower(i.provenance_tier) = ANY($3::text[])");
    expect(sql).toContain("lower(i.manufacturer) LIKE $4");
    expect(sql).toContain("lower(i.kind) = $5");
    expect(sql).not.toContain("OR (cardinality($2::text[])");
    expect(params).toEqual([
      "Magnetek overcurrent",
      [],
      [...APPROVED_PACK_PROVENANCE_TIERS],
      "%magnetek%",
      "fault",
      5,
    ]);
  });

  it("rejects wrong-series same-vendor rows when the query names a specific model (F1)", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          id: 101,
          doc_id: "ROCKWELL_PF525",
          manufacturer: "Rockwell Automation",
          series: "PowerFlex 525",
          kind: "fault",
          code: "F004",
          title: "UnderVoltage",
          body: "DC bus voltage fell below minimum.",
          pdf_page: "159",
          printed_page: "159",
          excerpt: "F004 UnderVoltage",
          provenance_tier: "colab_verified",
          concepts: "fault:undervoltage",
          rank: 2.5,
        },
      ],
    });

    const items = await lookupOemPackItems(
      { query } as OemPackQueryable,
      "PowerFlex 755 F004 fault",
      { manufacturer: "Rockwell Automation", approvedOnly: true, limit: 6 },
    );

    expect(items).toEqual([]);
    expect(
      itemMatchesNamedModels(
        { docId: "ROCKWELL_PF525", manufacturer: "Rockwell Automation", series: "PowerFlex 525" },
        ["POWERFLEX 755"],
      ),
    ).toBe(false);
    expect(
      itemMatchesNamedModels(
        { docId: "ROCKWELL_PF755", manufacturer: "Rockwell Automation", series: "PowerFlex 755" },
        ["POWERFLEX 755"],
      ),
    ).toBe(true);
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
    expect(await lookupOemConceptCrosswalk({ query } as OemPackQueryable, "fault:overcurrent")).toEqual([]);
  });
});

describe("oemPackItemsToManualChunks", () => {
  it("converts verified OEM pack items into canonical ManualChunk shape", () => {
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
        concepts: "safety:dc_bus_discharge",
        rank: 1.9,
      },
    ]);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      docId: null,
      manufacturer: "Magnetek",
      modelNumber: "IMPULSE G+ Mini",
      sourcePage: 14,
      pageLabel: "1-6",
      chunkIndex: null,
      title: "Magnetek IMPULSE G+ Mini",
      verified: true,
    });
    expect(chunks[0].content).toContain("DC_BUS_WAIT — DC Bus Discharge Wait Time");
  });
});
