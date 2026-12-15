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

function assertContiguousParams(sql: string, params: unknown[]) {
  const refs = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort(
    (a, b) => a - b,
  );
  expect(refs).toEqual(params.map((_, idx) => idx + 1));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tenantContext.mockImplementation(
    async (_tenantId: string, callback: (client: { query: typeof mocks.query }) => Promise<unknown>) =>
      callback({ query: mocks.query }),
  );
});

describe("partner catalog lookups", () => {
  it("reads the approved external projection in one read-only transaction with canonical alias predicates", async () => {
    mocks.query.mockResolvedValue({
      rows: [
        catalogRow({
          structured_facts: {
            trip_threshold_pct: 200,
            reset_mode: "manual",
            body: "must be stripped",
            excerpt: "must also be stripped",
          },
        }),
      ],
    });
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
        structured_facts: {
          trip_threshold_pct: 200,
          reset_mode: "manual",
        },
      }],
    });

    expect(mocks.tenantContext).toHaveBeenCalledExactlyOnceWith(
      TENANT, expect.any(Function), { readOnly: true, signal },
    );
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    assertContiguousParams(sql, params);
    expect(sql).toContain("i.structured_facts");
    expect(sql).toContain("ESCAPE '\\'");
    expect(sql).toContain("lower(a.pdf_sha256) = lower(p.pdf_sha256)");
    expect(sql).toContain("lower(a.extraction_sha256) = lower(p.extraction_sha256)");
    expect(sql).toContain("a.revoked_at IS NULL");
    expect(sql).toContain("canonical_drive_pack_registry:extraction-bound-v1");
    expect(sql).not.toContain("i.body");
    expect(sql).not.toContain("i.excerpt");
    // Canonical AutomationDirect <-> DURApulse alias expansion in SQL params
    expect(params).toContainEqual(expect.arrayContaining(["automationdirect", "durapulse"]));
    expect(params).toContainEqual(expect.arrayContaining(["%durapulse%"]));
  });

  it("handles legacy rows without structured_facts cleanly as empty object", async () => {
    mocks.query.mockResolvedValue({ rows: [catalogRow()] });
    const res = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", limit: 5,
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].structured_facts).toEqual({});
  });

  it("matches canonical manufacturer aliases and rejects wrong vendors like Omron vs Yaskawa", async () => {
    mocks.query.mockResolvedValue({
      rows: [
        catalogRow({
          doc_id: "PF525",
          manufacturer: "Rockwell Automation",
          series: "PowerFlex 525",
          code: "F004",
          title: "UnderVoltage",
        }),
        catalogRow({
          doc_id: "OMRON_MX2",
          manufacturer: "Omron",
          series: "MX2",
          code: "F004",
          title: "Unrelated vendor",
        }),
      ],
    });
    const res = await lookupPartnerItems(TENANT, {
      kind: "faults",
      q: "F004",
      manufacturer: "Allen-Bradley",
      limit: 5,
    });
    expect(res.items.map((item) => item.doc_id)).toEqual(["PF525"]);
    const [sql, params] = mocks.query.mock.calls[0];
    assertContiguousParams(sql, params);
    expect(params).toContainEqual(expect.arrayContaining(["rockwell automation", "allen-bradley"]));

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "YASKAWA_A1000", manufacturer: "Yaskawa", series: "A1000" }),
      ],
    });
    const omronRes = await lookupPartnerItems(TENANT, {
      kind: "faults",
      q: "OC",
      manufacturer: "Omron",
      limit: 5,
    });
    expect(omronRes.items).toEqual([]);

    // P1-3: series must NEVER override a conflicting known manufacturer, and
    // manifest_manufacturer matches when item manufacturer is blank, with over-fetch limit.
    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({
          doc_id: "YASKAWA_DELTA_WYE",
          manufacturer: "Yaskawa",
          manifest_manufacturer: "Yaskawa",
          series: "A1000 Delta-Wye Starter",
        }),
        catalogRow({
          doc_id: "DELTA_MS300",
          manufacturer: "",
          manifest_manufacturer: "Delta Electronics",
          series: "MS300",
        }),
      ],
    });
    const deltaRes = await lookupPartnerItems(TENANT, {
      kind: "faults",
      q: "OC",
      manufacturer: "Delta",
      limit: 3,
    });
    expect(deltaRes.items.map((item) => item.doc_id)).toEqual(["DELTA_MS300"]);
    const [deltaSql, deltaParams] = mocks.query.mock.calls.at(-1)!;
    expect(deltaSql).toContain("p.manufacturer AS manifest_manufacturer");
    expect(deltaParams.at(-1)).toBe(12); // over-fetched limit * 4 when mfgFilter is active
  });

  it("matches normalized series variants (Altivar-ATV320, PST(B)30...1050, MultiControl AI/BI, CU240E-2) without silent model substitution", async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "ATV320", manufacturer: "Schneider Electric", series: "Altivar Machine ATV320" }),
        catalogRow({ doc_id: "ATV340", manufacturer: "Schneider Electric", series: "Altivar Machine ATV340" }),
      ],
    });
    const atvRes = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", series: "Altivar-ATV320", limit: 5,
    });
    expect(atvRes.items.map((item) => item.doc_id)).toEqual(["ATV320"]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "ABB_PSTB", manufacturer: "ABB", series: "PST(B)30...1050" }),
      ],
    });
    const pstInRange = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", series: "PSTB142", limit: 5,
    });
    expect(pstInRange.items.map((item) => item.doc_id)).toEqual(["ABB_PSTB"]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "ABB_PSTB", manufacturer: "ABB", series: "PST(B)30...1050" }),
      ],
    });
    const pstOutOfRange = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", series: "PSTB2000", limit: 5,
    });
    expect(pstOutOfRange.items).toEqual([]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "MC_AIBI", manufacturer: "Interroll", series: "MultiControl AI/BI" }),
      ],
    });
    const mcRes = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", series: "MultiControl BI", limit: 5,
    });
    expect(mcRes.items.map((item) => item.doc_id)).toEqual(["MC_AIBI"]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "G120_CU240E", manufacturer: "Siemens", series: "SINAMICS G120 CU240E-2" }),
        catalogRow({ doc_id: "G120_CU240B", manufacturer: "Siemens", series: "SINAMICS G120 CU240B-2" }),
      ],
    });
    const cuRes = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "OC", series: "CU240E_2", limit: 5,
    });
    expect(cuRes.items.map((item) => item.doc_id)).toEqual(["G120_CU240E"]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "SINAMICS_G120C", manufacturer: "Siemens", series: "SINAMICS-G120C" }),
        catalogRow({ doc_id: "SINAMICS_G120_CU240", manufacturer: "Siemens", series: "SINAMICS-G120-CU240" }),
      ],
    });
    const g120cRes = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "F30001", series: "SINAMICS G120C", limit: 5,
    });
    expect(g120cRes.items.map((item) => item.doc_id)).toEqual(["SINAMICS_G120C"]);

    mocks.query.mockResolvedValueOnce({
      rows: [
        catalogRow({ doc_id: "SINAMICS_G120C", manufacturer: "Siemens", series: "SINAMICS-G120C" }),
        catalogRow({ doc_id: "SINAMICS_G120_CU240", manufacturer: "Siemens", series: "SINAMICS-G120-CU240" }),
      ],
    });
    const cu240Res = await lookupPartnerItems(TENANT, {
      kind: "faults", q: "F30001", series: "SINAMICS G120 CU240", limit: 5,
    });
    expect(cu240Res.items.map((item) => item.doc_id)).toEqual(["SINAMICS_G120_CU240"]);
  });

  it("fails closed on empty or wildcard-only filters without querying Postgres", async () => {
    await expect(lookupPartnerItems(TENANT, { kind: "faults", q: "%%%", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerItems(TENANT, { kind: "faults", q: "OC", manufacturer: "%%%", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerItems(TENANT, { kind: "faults", q: "OC", series: "___", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerItems(TENANT, { kind: "faults", q: "OC", code: "   ", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerCrosswalk(TENANT, { q: "%%%", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerCrosswalk(TENANT, { q: "LF", fromSeries: "%%%", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(lookupPartnerCrosswalk(TENANT, { q: "LF", toSeries: "___", limit: 5 }))
      .resolves.toEqual({ catalogAvailable: true, items: [] });
    expect(mocks.query).not.toHaveBeenCalled();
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

  it("checks both independent crosswalk approvals, preserves 1:N multi-code swaps (q=LF), and supports targeted reverse code lookup (q=oPL2 / code=oPL2)", async () => {
    const magnetekSource = catalogRow({
      doc_id: "MAGNETEK_G_MINI",
      manufacturer: "Magnetek",
      series: "IMPULSE G+ Mini",
      code: "LF",
      title: "Output Phase Loss",
      structured_facts: { fault_class: "output_phase_loss", excerpt: "strip" },
    });
    const pairs = ["oPL1", "oPL2", "oPL3"].map((targetCode, idx) => ({
      concept_id: "fault:output_phase_loss",
      kind: "fault",
      label: "Output Phase Loss",
      source: magnetekSource,
      target: catalogRow({
        doc_id: "GS20",
        manufacturer: "AutomationDirect",
        series: "DURApulse GS20",
        code: targetCode,
        title: `Output phase loss ${idx + 1}`,
        pdf_page: String(125 + idx),
        printed_page: "",
        structured_facts: { phase: idx + 1, verbatim_excerpt: "strip" },
      }),
    }));

    // Case A: q="LF" expands 1:N to all three target codes (oPL1, oPL2, oPL3) without truncation.
    mocks.query.mockResolvedValueOnce({
      rows: [
        ...pairs,
        { ...pairs[0], source: catalogRow({ approved_revision: false }) },
        { ...pairs[0], target: catalogRow({ source_file: "/private/target.pdf" }) },
      ],
    });
    const expandResult = await lookupPartnerCrosswalk(TENANT, {
      q: "LF",
      fromSeries: "IMPULSE G+ Mini",
      toSeries: "GS20",
      limit: 5,
    });

    expect(expandResult.catalogAvailable).toBe(true);
    expect(expandResult.items).toHaveLength(3);
    expect(expandResult.items.map((pair) => [pair.source.code, pair.target.code])).toEqual([
      ["LF", "oPL1"],
      ["LF", "oPL2"],
      ["LF", "oPL3"],
    ]);
    expect(expandResult.items[0].source.structured_facts).toEqual({ fault_class: "output_phase_loss" });
    expect(expandResult.items[1].target.structured_facts).toEqual({ phase: 2 });
    expect(expandResult.items[0].target.printed_page).toBeNull();

    const [sql, params] = mocks.query.mock.calls[0];
    assertContiguousParams(sql, params);
    expect(sql).toContain(
      "SELECT DISTINCT ON (c.concept_id, s.doc_id, t.doc_id, lower(trim(s.code)), lower(trim(t.code)))",
    );
    expect(sql).toContain(
      "ORDER BY c.concept_id, s.doc_id, t.doc_id, lower(trim(s.code)), lower(trim(t.code)), s.id, t.id",
    );
    expect(sql).toContain("lower(trim(s.code)) = lower($3)");
    expect(sql).toContain("lower(trim(t.code)) = lower($3)");
    expect(sql).toContain("i.id = m.item_id AND i.doc_id = m.doc_id");
    expect(sql).toContain("lower(m.provenance_tier) = ANY($1::text[])");
    expect(sql).toContain("s.doc_id <> t.doc_id");
    expect(sql).toContain("ESCAPE '\\'");

    // Case B: targeted reverse code lookup via code="oPL2" returns ONLY the matching pair.
    mocks.query.mockResolvedValueOnce({ rows: [pairs[1]] });
    const targetedResult = await lookupPartnerCrosswalk(TENANT, {
      code: "oPL2",
      fromSeries: "IMPULSE G+ Mini",
      toSeries: "GS20",
      limit: 5,
    });
    expect(targetedResult.items.map((pair) => [pair.source.code, pair.target.code])).toEqual([
      ["LF", "oPL2"],
    ]);
    const [targetSql, targetParams] = mocks.query.mock.calls[1];
    assertContiguousParams(targetSql, targetParams);
    expect(targetParams).toContain("oPL2");
    expect(targetSql).toContain("lower(trim(t.code)) = lower($3)");
  });

  it("constrains audited first-ramp mappings in the shared candidate relation before the result limit", async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    for (const [fromSeries, toSeries] of [["GS2", "PowerFlex 525"], ["PowerFlex 525", "GS10"]]) {
      await lookupPartnerCrosswalk(TENANT, { fromSeries, toSeries, limit: 1 });
    }

    for (const [sql, params] of mocks.query.mock.calls) {
      assertContiguousParams(sql, params);
      expect(sql).toContain("('automationdirect_gs2_direct', 'param:accel_time_1', 'p1.01')");
      expect(sql).toContain("('automationdirect_gs2_direct', 'param:decel_time_1', 'p1.02')");
      expect(sql).toContain("('automationdirect-gs2', 'param:accel_time_1', 'p1.01')");
      expect(sql).toContain("('automationdirect-gs2', 'param:decel_time_1', 'p1.02')");
      expect(sql).toContain("('automationdirect-gs10-full', 'param:accel_time_1', 'p01.12')");
      expect(sql).toContain("('automationdirect-gs10-full', 'param:decel_time_1', 'p01.13')");
      expect(sql).toContain("audited_ramp.doc_id = lower(trim(i.doc_id))");
      expect(sql).toContain("audited_ramp.concept_id = c.concept_id");
      expect(sql).toContain("audited_ramp.code IS NULL OR replace(lower(trim(i.code)), ' ', '') = audited_ramp.code");
      expect(sql).toContain("JOIN candidates s ON s.concept_id = c.concept_id");
      expect(sql).toContain("JOIN candidates t ON t.concept_id = c.concept_id");
      expect(sql).not.toContain("automationdirect_gs20");
    }
  });

  it("supports two-series-only crosswalk lookups (fromSeries + toSeries) while returning empty for single-series or zero criteria", async () => {
    const pair = {
      concept_id: "fault:overcurrent",
      kind: "fault",
      label: "Overcurrent",
      source: catalogRow({
        doc_id: "IMPULSE_G_PLUS_MINI",
        manufacturer: "Magnetek",
        series: "IMPULSE G+ Mini",
        code: "oC",
        title: "Overcurrent",
        pdf_page: "90",
        printed_page: "5-4",
        structured_facts: { trip_threshold_pct: 200, body: "must strip" },
      }),
      target: catalogRow({
        doc_id: "GS20_MANUAL",
        manufacturer: "AutomationDirect",
        series: "GS20",
        code: "ocA",
        title: "Overcurrent during accel",
        pdf_page: "125",
        printed_page: "",
        structured_facts: { voltage_v: 480, file_path: "/Users/internal/gs20.pdf" },
      }),
    };
    mocks.query.mockResolvedValueOnce({ rows: [pair] });

    const twoSeriesRes = await lookupPartnerCrosswalk(TENANT, {
      fromSeries: "IMPULSE G+ Mini",
      toSeries: "GS20",
      limit: 5,
    });

    expect(twoSeriesRes.catalogAvailable).toBe(true);
    expect(twoSeriesRes.items).toHaveLength(1);
    expect(twoSeriesRes.items[0].source.code).toBe("oC");
    expect(twoSeriesRes.items[0].source.structured_facts).toEqual({ trip_threshold_pct: 200 });
    expect(twoSeriesRes.items[0].target.code).toBe("ocA");
    expect(twoSeriesRes.items[0].target.structured_facts).toEqual({ voltage_v: 480 });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    assertContiguousParams(sql, params);
    expect(params[1]).toBeNull();

    // Single-series-only or zero criteria (no concept, q, or code) must fail closed with zero DB queries
    mocks.query.mockClear();
    await expect(
      lookupPartnerCrosswalk(TENANT, { fromSeries: "GS10", limit: 5 }),
    ).resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(
      lookupPartnerCrosswalk(TENANT, { toSeries: "GS20", limit: 5 }),
    ).resolves.toEqual({ catalogAvailable: true, items: [] });
    await expect(
      lookupPartnerCrosswalk(TENANT, { limit: 5 }),
    ).resolves.toEqual({ catalogAvailable: true, items: [] });
    expect(mocks.query).not.toHaveBeenCalled();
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
