import { describe, expect, it, vi } from "vitest";
import { buildGroundedContext, chunksToSources } from "@/lib/manual-rag";
import {
  APPROVED_PACK_PROVENANCE_TIERS,
  extractCodeTokens,
  extractEquipmentModelHints,
  isApprovedOemPackItem,
  lookupOemPackItems,
  oemPackItemToApprovedReference,
  type OemPackQueryable,
} from "./oem-pack-lookup";

const PDF = "a".repeat(64);
const EXTRACTION = "b".repeat(64);

function source(url = "https://cdn.automationdirect.com/manuals/gs10.pdf") {
  return JSON.stringify({
    kind: "public_oem_source",
    publication: "GS10M",
    revision: "Rev. C",
    title: "DURApulse GS10 User Manual",
    url,
  });
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    doc_id: "AUTOMATIONDIRECT_GS10",
    manufacturer: "AutomationDirect",
    series: "GS10",
    kind: "fault",
    code: "EF",
    title: "External fault",
    body: "The manual defines this external fault.",
    pdf_page: "41",
    printed_page: "4-3",
    excerpt: "EF External fault",
    provenance_tier: "manual_cited",
    manifest_trust_tier: "manual_cited",
    manifest_pdf_sha256: PDF,
    manifest_extraction_sha256: EXTRACTION,
    approved_revision: true,
    canonical_pack_ref: "GS10@2026-12",
    source_file: source(),
    concepts: "fault:external_fault",
    rank: 2.5,
    ...overrides,
  };
}

function mockDb(rows: ReturnType<typeof row>[] = []) {
  const query = vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: typeof rows }>>(async () => ({ rows }));
  return { db: { query } as unknown as OemPackQueryable, query };
}

describe("equipment and code extraction", () => {
  it.each([
    ["PowerFlex 4 F004", ["PF4"]],
    ["Danfoss FC 302 ALARM 14", ["FC302"]],
    ["FC302 ALARM 14", ["FC302"]],
    ["GS-10 EF", ["GS10"]],
    ["GS10 - 21P0 EF", ["GS10-21P0"]],
    ["Siemens G120 CU240B-2 F30011", ["G120-CU240B-2"]],
    ["What does EF mean on an AutomationDirect drive?", []],
  ])("extracts exact scope from %s", (text, expected) => {
    expect(extractEquipmentModelHints(text)).toEqual(expected);
  });

  it("reads compound, letter-only and numeric fault codes without repeats", () => {
    expect(extractCodeTokens("ALARM 14 EF r2131 F30011 2202 F30011")).toEqual([
      "alarm 14", "r2131", "f30011", "2202", "ef",
    ]);
    expect(extractCodeTokens("What does fault ef mean?")).toEqual(["ef"]);
  });
});

describe("lookupOemPackItems", () => {
  it.each([
    ["", undefined],
    ["EF", undefined],
    ["What does EF mean on this drive?", "AutomationDirect"],
    ["Why is it tripping?", "AutomationDirect"],
    ["Which cause applies on GS2 or GS10 EF?", "AutomationDirect"],
  ])("refuses unscoped or ambiguous catalog retrieval for %s", async (question, manufacturer) => {
    const { db, query } = mockDb([row(), row({ series: "GS2" })]);
    await expect(lookupOemPackItems(db, question, { manufacturer })).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it.each<[string, string, string[], string]>([
    ["PF4 F004", "Rockwell Automation PowerFlex 4", ["PF40", "PowerFlex 4M", "PowerFlex 4-112"], "f004"],
    ["PowerFlex 4 F004", "Rockwell Automation PowerFlex 4", ["PF40", "PowerFlex 4M"], "f004"],
    ["G120 F30011", "Siemens SINAMICS G120", ["SINAMICS G120C", "G120 CU240B-2", "G120-1"], "f30011"],
    ["Danfoss FC 302 ALARM 14", "VLT AutomationDrive FC302", ["VLT Micro Drive FC 51", "FC302A"], "alarm 14"],
    ["FC302 ALARM 14", "VLT AutomationDrive FC 302", ["FC51", "FC302-2"], "alarm 14"],
    ["GS2 EF", "GS2", ["GS10", "GS21"], "ef"],
    ["GS-10 EF", "DURApulse GS10", ["GS1", "GS10-21P0"], "ef"],
    ["GS10 EF", "DURApulse GS-10", ["GS1", "GS-10-21P0"], "ef"],
    ["GS10-21P0 fault EF", "GS10 - 21P0", ["GS10", "GS10-42P0"], "ef"],
    ["G120 CU240B-2 F30011", "SINAMICS G120 CU240B-2", ["G120", "G120 CU240E-2"], "f30011"],
  ])("uses one exact series predicate before ranking for %s", async (question, exact, siblings, code) => {
    const earlierSiblings = Array.from({ length: 300 }, (_, id) => row({
      id, series: siblings[id % siblings.length], rank: 50,
    }));
    const exactRow = row({ id: 301, series: exact, rank: 1 });
    const query = vi.fn(async (sql: string, params: unknown[]) => {
      const filter = sql.indexOf("lower(i.series) ~ $2");
      expect(filter).toBeGreaterThan(-1);
      expect(filter).toBeLessThan(sql.indexOf("ORDER BY rank"));
      expect(filter).toBeLessThan(sql.indexOf("LIMIT $"));
      expect(sql).not.toContain("OFFSET");
      expect(sql).toContain("lower(i.code) = ANY($3::text[])");
      const match = new RegExp(String(params[1]), "i");
      expect(params[2]).toEqual([code]);
      // Apply the bound predicate to this fixture before rotating into the ranking window.
      const limit = Number(params.at(-1));
      return { rows: [...earlierSiblings, exactRow].filter((item) => match.test(item.series)).slice(0, limit) };
    });
    const result = await lookupOemPackItems({ query } as unknown as OemPackQueryable, question, { limit: 1 });
    expect(result.map((item) => item.id)).toEqual([301]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("requires exact, unrevoked canonical approval and eligible tiers", async () => {
    const { db, query } = mockDb([
      row({ id: 1, approved_revision: "false" }),
      row({ id: 2, approved_revision: false }),
      row({ id: 3, provenance_tier: "needs_review" }),
      row({ id: 4, manifest_extraction_sha256: "" }),
      row({ id: 5, pdf_page: "0" }),
      row({ id: 6, series: "GS2" }),
      row({ id: 7, provenance_tier: "candidate_manual_cited" }),
    ]);
    const results = await lookupOemPackItems(db, "GS10 EF", { approvedOnly: true, limit: 8 });
    expect(results.map((item) => item.id)).toEqual([7]);
    expect(isApprovedOemPackItem(results[0])).toBe(true);
    const [sql, args] = query.mock.calls[0];
    expect(sql).toContain("a.doc_id = p.doc_id");
    expect(sql).toContain("lower(a.pdf_sha256) = lower(p.pdf_sha256)");
    expect(sql).toContain("lower(a.extraction_sha256) = lower(p.extraction_sha256)");
    expect(sql).toContain("a.revoked_at IS NULL");
    expect(sql).toContain("btrim(a.approved_by) <> ''");
    expect(sql).toContain("btrim(a.canonical_pack_ref) <> ''");
    expect(sql).toContain("a.approval_source = 'canonical_drive_pack_registry:extraction-bound-v1'");
    expect(args).toContainEqual([...APPROVED_PACK_PROVENANCE_TIERS]);
  });

  it("uses contiguous bound parameters on model-scoped full text", async () => {
    const { db, query } = mockDb([row()]);
    const results = await lookupOemPackItems(db, "How does GS10 communicate?", { approvedOnly: true, limit: 1 });
    expect(results.map((item) => item.id)).toEqual([42]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain("lower(i.code)");
    const references = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    expect(references).toEqual(params.map((_, i) => i + 1));
  });

  it.each(["42P01", "42703"])("can omit the catalog while the schema is rolling out (%s)", async (code) => {
    const { db, query } = mockDb();
    query.mockRejectedValue({ code });
    await expect(lookupOemPackItems(db, "GS10 EF")).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("lets the caller handle unrelated database failures", async () => {
    const { db, query } = mockDb();
    query.mockRejectedValue({ code: "57014" });
    await expect(lookupOemPackItems(db, "GS10 EF")).rejects.toEqual({ code: "57014" });
  });
});

describe("approved citation metadata", () => {
  it.each([
    "/Users/operator/gs10.pdf",
    "https://operator:password@cdn.automationdirect.com/gs10.pdf",
    "https://127.0.0.1/gs10.pdf",
    "http://cdn.automationdirect.com/gs10.pdf",
  ])("rejects an unsafe public locator %s before grounding", async (url) => {
    const { db } = mockDb([row({ source_file: source(url) })]);
    await expect(lookupOemPackItems(db, "GS10 EF", { requirePublicSource: true })).resolves.toEqual([]);
  });

  it.each([
    { source_file: "/Users/operator/gs10.pdf" },
    { source_file: "{malformed JSON}" },
    { source_file: source().replace("GS10M", "").replace("Rev. C", "") },
    { canonical_pack_ref: "" },
    { approved_revision: false },
  ])("rejects a legacy, incomplete or unapproved source %j before grounding", async (overrides) => {
    const { db } = mockDb([row(overrides)]);
    await expect(lookupOemPackItems(db, "GS10 EF", { requirePublicSource: true })).resolves.toEqual([]);
  });

  it("keeps extraction revisions of the same manual page distinct", async () => {
    const secondExtraction = "c".repeat(64);
    const { db } = mockDb([row(), row({ id: 43, manifest_extraction_sha256: secondExtraction })]);
    const rows = await lookupOemPackItems(db, "GS10 EF", { requirePublicSource: true });
    const references = rows.map((item) => oemPackItemToApprovedReference(item)!);
    const chunks = references.map((ref) => ref.chunk);
    expect(chunks.map((chunk) => chunk.verified)).toEqual([true, true]);
    expect(chunksToSources(chunks).map((citation) => citation.index)).toEqual([1, 2]);
    expect(buildGroundedContext(chunks)).toContain("[1] AutomationDirect GS10, p.41");
    expect(buildGroundedContext(chunks)).toContain("[2] AutomationDirect GS10, p.41");
    expect(references[1].citation).toMatchObject({
      edition: { publication: "GS10M", revision: "Rev. C" },
      provenance: { pdfSha256: PDF, extractionSha256: secondExtraction },
    });
  });
});

describe("unified v2 equipment identity & clean-room structured_facts parity", () => {
  it("sanitizes structured_facts on OemPackItem and omits forbidden prose keys", async () => {
    const { db } = mockDb([
      row({
        structured_facts: {
          fault_class: "external_fault",
          reset_mode: "manual",
          body: "forbidden body prose",
          excerpt: "forbidden excerpt",
          verbatim_excerpt: "forbidden verbatim",
          raw_text: "forbidden raw",
          prose: "forbidden prose",
        },
      }),
    ]);
    const results = await lookupOemPackItems(db, "GS10 EF", { requirePublicSource: true });
    expect(results).toHaveLength(1);
    expect(results[0].structured_facts).toEqual({
      fault_class: "external_fault",
      reset_mode: "manual",
    });
    const ref = oemPackItemToApprovedReference(results[0])!;
    expect(ref.chunk.content).toContain("Structured facts:");
    expect(ref.chunk.content).toContain("external_fault");
    expect(ref.chunk.content).not.toContain("forbidden");
  });

  it("expands canonical manufacturer aliases and fails closed on wildcard-only manufacturer input", async () => {
    const { db, query } = mockDb([
      row({
        id: 77,
        doc_id: "ROCKWELL_PF525",
        manufacturer: "Rockwell Automation",
        series: "PowerFlex 525",
        code: "F004",
      }),
    ]);
    const results = await lookupOemPackItems(db, "PF525 F004", {
      manufacturer: "Allen-Bradley",
      approvedOnly: true,
    });
    expect(results.map((item) => item.id)).toEqual([77]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("ESCAPE '\\'");
    expect(params).toContainEqual(expect.arrayContaining(["rockwell automation", "allen-bradley"]));
    const refs = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    expect(refs).toEqual(params.map((_, i) => i + 1));

    const wildcardMock = mockDb([row()]);
    await expect(lookupOemPackItems(wildcardMock.db, "GS10 EF", { manufacturer: "%%%" }))
      .resolves.toEqual([]);
    expect(wildcardMock.query).not.toHaveBeenCalled();
  });

  it("handles Altivar-ATV320, CU240E_2, MultiControl AI/BI, and PST(B)30...1050 bounds without model substitution", async () => {
    const atvDb = mockDb([
      row({ id: 10, manufacturer: "Schneider Electric", series: "Altivar Machine ATV320", code: "OCF" }),
      row({ id: 11, manufacturer: "Schneider Electric", series: "Altivar Machine ATV340", code: "OCF" }),
    ]);
    const atv = await lookupOemPackItems(atvDb.db, "Altivar-ATV320 OCF", { approvedOnly: true });
    expect(atv.map((item) => item.id)).toEqual([10]);

    const cuDb = mockDb([
      row({ id: 20, manufacturer: "Siemens", series: "SINAMICS G120 CU240E-2", code: "F30011" }),
      row({ id: 21, manufacturer: "Siemens", series: "SINAMICS G120 CU240B-2", code: "F30011" }),
    ]);
    const cu = await lookupOemPackItems(cuDb.db, "CU240E_2 F30011", { approvedOnly: true });
    expect(cu.map((item) => item.id)).toEqual([20]);

    const mcDb = mockDb([
      row({ id: 30, manufacturer: "Interroll", series: "Interroll MultiControl AI/BI", code: "E01" }),
      row({ id: 31, manufacturer: "Interroll", series: "Interroll MultiControl CI", code: "E01" }),
    ]);
    const mc = await lookupOemPackItems(mcDb.db, "MultiControl BI E01", { approvedOnly: true });
    expect(mc.map((item) => item.id)).toEqual([30]);

    const pstInRangeDb = mockDb([
      row({ id: 40, manufacturer: "ABB", series: "PST(B)30...1050", code: "F01" }),
    ]);
    const pstOk = await lookupOemPackItems(pstInRangeDb.db, "PSTB142 F01", { approvedOnly: true });
    expect(pstOk.map((item) => item.id)).toEqual([40]);

    const pstOutRangeDb = mockDb([
      row({ id: 40, manufacturer: "ABB", series: "PST(B)30...1050", code: "F01" }),
    ]);
    const pstBad = await lookupOemPackItems(pstOutRangeDb.db, "PSTB2000 F01", { approvedOnly: true });
    expect(pstBad).toEqual([]);
  });

  it("preserves multi-model ambiguity guard on GS10-20 vs PST(B)30...1050 and avoids false range extraction (P1-1)", async () => {
    expect(extractEquipmentModelHints("GS10-20 vs PST(B)30...1050")).toEqual(
      expect.arrayContaining(["GS10-20", "PST(B)30...1050"]),
    );
    const ambigDb = mockDb([row({ series: "PST(B)30...1050" })]);
    await expect(lookupOemPackItems(ambigDb.db, "GS10-20 vs PST(B)30...1050 F01")).resolves.toEqual([]);
    expect(ambigDb.query).not.toHaveBeenCalled();

    expect(extractEquipmentModelHints("What does drive 10-20 fault mean?")).toEqual([]);
  });

  it("prevents series override on conflicting manufacturer, checks manifest_manufacturer, and over-fetches SQL limit (P1-3)", async () => {
    const db = mockDb([
      row({
        id: 80,
        manufacturer: "Yaskawa",
        manifest_manufacturer: "Yaskawa",
        series: "A1000 Delta-Wye Starter",
        code: "OC",
      }),
      row({
        id: 81,
        manufacturer: "",
        manifest_manufacturer: "Delta Electronics",
        series: "A1000",
        code: "OC",
      }),
    ]);
    const res = await lookupOemPackItems(db.db, "A1000 OC", {
      manufacturer: "Delta",
      approvedOnly: true,
      limit: 2,
    });
    expect(res.map((item) => item.id)).toEqual([81]);
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toContain("COALESCE(p.manufacturer, '') AS manifest_manufacturer");
    expect(params.at(-1)).toBe(8); // over-fetched limit * 4
  });

  it("achieves full Hub/Partner series parity for CU240E 2, PST 30, Unicode ellipsis, generic ranges, and bare/multi-unit CU (P1-4)", async () => {
    const cuSpacedDb = mockDb([
      row({ id: 90, manufacturer: "Siemens", series: "CU240E-2", code: "F30011" }),
      row({ id: 91, manufacturer: "Siemens", series: "G120 Control Units CU240B-2 / CU240E-2", code: "F30011" }),
      row({ id: 92, manufacturer: "Siemens", series: "SINAMICS G120 CU240B-2", code: "F30011" }),
    ]);
    const g120Cu = await lookupOemPackItems(cuSpacedDb.db, "G120 CU240E 2 F30011", { approvedOnly: true });
    expect(g120Cu.map((item) => item.id)).toEqual([90, 91]);

    const unicodePstDb = mockDb([
      row({ id: 93, manufacturer: "ABB", series: "PST(B)30\u20261050", code: "F01" }),
    ]);
    const pstSpaced = await lookupOemPackItems(unicodePstDb.db, "PST 30 F01", { approvedOnly: true });
    expect(pstSpaced.map((item) => item.id)).toEqual([93]);

    const genericRangeDb = mockDb([
      row({ id: 94, manufacturer: "ABB", series: "PSE18...370", code: "F01" }),
    ]);
    const pseOk = await lookupOemPackItems(genericRangeDb.db, "PSE 142 F01", { approvedOnly: true });
    expect(pseOk.map((item) => item.id)).toEqual([94]);
    const pseOut = await lookupOemPackItems(genericRangeDb.db, "PSE500 F01", { approvedOnly: true });
    expect(pseOut).toEqual([]);

    const pstDashParenDb = mockDb([
      row({ id: 95, manufacturer: "ABB", series: "PST(B)30-1050", code: "F01" }),
    ]);
    const pstDashOk = await lookupOemPackItems(pstDashParenDb.db, "PSTB142 F01", { approvedOnly: true });
    expect(pstDashOk.map((item) => item.id)).toEqual([95]);
  });

  it.each<[string, string, string[]]>([
    ["ACS580 F001", "ABB ACS580", ["ACS880-01", "ACS550-01", "ACS355-03"]],
    ["ATV320 OCF", "Altivar Machine ATV320", ["ATV340-01", "ATV630-07"]],
    ["Micro820 F001", "Micro820", ["Micro850-20"]],
    ["PSTB142 F01", "PST(B)30-1050", ["PSTB2000-600", "PST30-600"]],
  ])(
    "never lets range recall match bare hyphenated sibling catalog models for %s (R2-P0-1)",
    async (question, exact, forbiddenSiblings) => {
      const siblingRows = forbiddenSiblings.map((series, idx) => row({ id: idx + 1, series }));
      const exactRow = row({ id: 100, series: exact });
      const { db, query } = mockDb([...siblingRows, exactRow]);
      const res = await lookupOemPackItems(db, question, { approvedOnly: true, limit: 10 });
      expect(res.map((item) => item.id)).toEqual([100]);
      // Verify the SQL regex itself rejects every bare hyphenated sibling before LIMIT.
      const sqlRegex = new RegExp(String(query.mock.calls[0][1][1]), "i");
      for (const sibling of forbiddenSiblings) {
        expect(sqlRegex.test(sibling)).toBe(false);
      }
      expect(sqlRegex.test(exact)).toBe(true);
    },
  );
});
