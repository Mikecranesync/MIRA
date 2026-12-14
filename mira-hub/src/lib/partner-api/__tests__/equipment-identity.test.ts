import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildManufacturerSqlFilter,
  buildSeriesSqlFilter,
  escapeLike,
  expandManufacturerAliases,
  extractSeriesRangeSpans,
  hasMeaningfulToken,
  isBareBrandOrGenericSeries,
  matchesEquipmentManufacturer,
  matchesManufacturer,
  matchesSeriesModel,
  MAX_FACTS_DEPTH,
  MAX_FACTS_KEYS,
  MAX_FACTS_LIST_LENGTH,
  MAX_FACTS_STRING_LENGTH,
  MIN_SUBSTRING_MATCH_LENGTH,
  parseSeriesRange,
  sanitizeCleanRoomFacts,
} from "@/lib/partner-api/equipment-identity";

describe("manufacturer alias expansion", () => {
  it.each<[string, string]>([
    ["Allen-Bradley", "Rockwell Automation"],
    ["Rockwell Automation", "Allen-Bradley"],
    ["Schneider Electric", "Altivar"],
    ["Altivar", "Schneider Electric"],
    ["AutomationDirect", "DURApulse"],
    ["DURApulse", "AutomationDirect"],
    ["Magnetek", "Columbus McKinnon"],
    ["Columbus McKinnon", "Magnetek"],
    ["Siemens", "SINAMICS"],
    ["Siemens", "SIMATIC"],
    ["SINAMICS", "Siemens"],
    ["ABB", "Baldor"],
    ["Baldor", "ABB"],
    ["Emerson", "GE Fanuc"],
    ["Emerson", "PACSystems"],
    ["GE Fanuc", "Emerson"],
    ["Danfoss", "Vacon"],
    ["Vacon", "Danfoss"],
    ["Eaton", "Cutler-Hammer"],
    ["Eaton", "Moeller"],
    ["Cutler-Hammer", "Eaton"],
    ["Demag", "Konecranes"],
    ["Konecranes", "Demag"],
    ["Mitsubishi", "Mitsubishi Electric"],
    ["Mitsubishi Electric", "Mitsubishi"],
  ])("matches canonical bidirectional alias %s <-> %s", (query, stored) => {
    expect(matchesManufacturer(stored, query)).toBe(true);
    expect(expandManufacturerAliases(query)).toContain(stored.toLowerCase());
  });

  it("recognizes Fuji, WAGO, and Interroll cleanly", () => {
    expect(matchesManufacturer("Fuji Electric", "Fuji")).toBe(true);
    expect(matchesManufacturer("WAGO", "wago")).toBe(true);
    expect(matchesManufacturer("Interroll", "INTERROLL")).toBe(true);
  });

  it("keeps Yaskawa strictly distinct from Omron", () => {
    expect(matchesManufacturer("Yaskawa", "Omron")).toBe(false);
    expect(matchesManufacturer("Omron", "Yaskawa")).toBe(false);
    expect(expandManufacturerAliases("Yaskawa")).not.toContain("omron");
    expect(expandManufacturerAliases("Omron")).not.toContain("yaskawa");
  });

  it("requires len >= 3 for substring LIKE matching and escapes LIKE wildcards", () => {
    expect(MIN_SUBSTRING_MATCH_LENGTH).toBe(3);

    const shortFilter = buildManufacturerSqlFilter("GE");
    expect(shortFilter.valid).toBe(true);
    expect(shortFilter.exact).toEqual(["ge"]);
    expect(shortFilter.likePatterns).toEqual([]);

    const threeChar = buildManufacturerSqlFilter("ABB");
    expect(threeChar.valid).toBe(true);
    expect(threeChar.likePatterns).toEqual(expect.arrayContaining(["%abb%", "%baldor%"]));

    const escaped = buildManufacturerSqlFilter("100%_test\\oem");
    expect(escaped.valid).toBe(true);
    expect(escaped.likePatterns).toEqual(["%100\\%\\_test\\\\oem%"]);
    expect(escapeLike("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
  });

  it.each(["", "   ", "%", "%%%", "___", "\\", "---", null, undefined])(
    "fails closed on empty or wildcard-only manufacturer input %j",
    (raw) => {
      expect(hasMeaningfulToken(raw)).toBe(false);
      expect(expandManufacturerAliases(raw)).toEqual([]);
      expect(buildManufacturerSqlFilter(raw).valid).toBe(false);
    },
  );
});

describe("normalized series/model token matching", () => {
  it.each<[string, string, boolean]>([
    // ABB PST(B)30...1050 range bounds
    ["PST(B)30...1050", "PST(B)30...1050", true],
    ["ABB PST(B)30...1050", "PST(B)30-1050", true],
    ["PST(B)30...1050", "PSTB142", true],
    ["PST(B)30...1050", "PST 30", true],
    ["PST(B)30...1050", "PSTB1050", true],
    ["PST(B)30...1050", "PSTB", true],
    ["PST(B)30...1050", "PST(B)", true],
    ["PST(B)30...1050", "PSTB29", false],
    ["PST(B)30...1050", "PSTB1051", false],
    ["PST(B)30...1050", "PSTB2000", false],
    ["PST(B)30...1050", "PSE142", false],
    // Interroll MultiControl AI/BI slash & separator variants
    ["MultiControl AI/BI", "MultiControl AI/BI", true],
    ["Interroll MultiControl AI/BI", "MultiControl AI", true],
    ["Interroll MultiControl AI/BI", "MultiControl BI", true],
    ["MultiControl AI/BI", "MultiControl_AI_BI", true],
    ["MultiControl AI/BI", "MultiControl AI-BI", true],
    ["MultiControl AI/BI", "MultiControl-AI/BI", true],
    ["MultiControl AI/BI", "MultiControl CI", false],
    ["MultiControl AI", "MultiControl BI", false],
    // Schneider Altivar-ATV320 aliases without sibling substitution
    ["Altivar Machine ATV320", "Altivar-ATV320", true],
    ["Altivar 320", "Altivar-ATV320", true],
    ["ATV320", "Altivar-ATV320", true],
    ["Altivar-ATV320", "ATV320", true],
    ["Altivar_ATV320", "Altivar 320", true],
    ["Altivar Machine ATV340", "Altivar-ATV320", false],
    ["ATV32", "Altivar-ATV320", false],
    ["ATV3200", "Altivar-ATV320", false],
    // Siemens CU240E-2 hyphen/underscore/slash without wrong CU substitution
    ["SINAMICS G120 CU240E-2", "CU240E-2", true],
    ["SINAMICS G120 CU240E-2", "CU240E_2", true],
    ["SINAMICS G120 CU240E-2", "CU240E 2", true],
    ["G120 Control Units CU240B-2 / CU240E-2", "CU240E-2", true],
    ["SINAMICS G120 CU240B-2", "CU240E-2", false],
    ["SINAMICS G120 CU240E-3", "CU240E-2", false],
    ["SINAMICS G120", "CU240E-2", false],
    ["SINAMICS G120 CU240E-2", "G120", false],
    // P1-SINAMICS hyphenated series matching with strict sibling isolation
    ["SINAMICS-G120C", "SINAMICS G120C", true],
    ["SINAMICS-G120C", "G120C", true],
    ["SINAMICS-G120C", "Siemens SINAMICS G120C", true],
    ["Siemens SINAMICS-G120C", "SINAMICS G120C", true],
    ["Siemens SINAMICS-G120C", "G120C", true],
    ["Siemens SINAMICS-G120C", "Siemens SINAMICS G120C", true],
    ["SINAMICS-G120-CU240", "SINAMICS G120 CU240", true],
    ["SINAMICS-G120-CU240", "G120 CU240", true],
    ["SINAMICS-G120-CU240", "CU240", true],
    ["Siemens SINAMICS-G120-CU240", "SINAMICS G120 CU240", true],
    ["Siemens SINAMICS-G120-CU240", "G120 CU240", true],
    ["Siemens SINAMICS-G120-CU240", "CU240", true],
    ["CU240", "SINAMICS G120 CU240", true],
    // Cross-model non-collision (G120C vs G120-CU240, GS2 vs GS20, ATV320 vs ATV312/ATV340)
    ["SINAMICS-G120C", "SINAMICS G120 CU240", false],
    ["SINAMICS-G120C", "G120-CU240", false],
    ["SINAMICS-G120C", "CU240", false],
    ["SINAMICS-G120C", "G120", false],
    ["SINAMICS-G120-CU240", "G120C", false],
    ["SINAMICS-G120-CU240", "SINAMICS G120C", false],
    ["SINAMICS-G120-CU240", "G120", false],
    ["SINAMICS-G120-CU240", "CU240E-2", false],
    ["SINAMICS G120 CU240E-2", "CU240", false],
    ["GS20", "GS2", false],
    ["GS2", "GS20", false],
    ["Altivar Machine ATV312", "ATV320", false],
    ["Altivar Machine ATV340", "ATV320", false],
    // Strict sibling isolation preserved
    ["DURApulse GS10", "GS-10", true],
    ["DURApulse GS-10", "GS10", true],
    ["GS10-21P0", "GS10", false],
    ["GS20", "GS10", false],
    ["GS10", "GS10-21P0", false],
    ["Rockwell Automation PowerFlex 4", "PF4", true],
    ["PowerFlex 4M", "PF4", false],
    ["PF40", "PF4", false],
    ["PowerFlex 4-112", "PF4", false],
    ["IMPULSE G+ Mini", "G+ Mini", true],
    ["IMPULSE VG+ Series 4", "G+ Series 4", false],
  ])("matchesSeriesModel(%j, %j) === %s", (candidate, query, expected) => {
    expect(matchesSeriesModel(candidate, query)).toBe(expected);
  });

  it("parses range specifications accurately", () => {
    expect(parseSeriesRange("PST(B)30...1050")).toEqual({
      prefixes: ["pst", "pstb"],
      min: 30,
      max: 1050,
    });
    expect(parseSeriesRange("PST(B)30\u20261050")).toEqual({
      prefixes: ["pst", "pstb"],
      min: 30,
      max: 1050,
    });
    expect(parseSeriesRange("PST(B)30-1050")).toEqual({
      prefixes: ["pst", "pstb"],
      min: 30,
      max: 1050,
    });
    expect(parseSeriesRange("PSE18...370")).toEqual({
      prefixes: ["pse"],
      min: 18,
      max: 370,
    });
    expect(parseSeriesRange("CU240E-2")).toBeNull();
    expect(extractSeriesRangeSpans("GS10-20 vs PST(B)30...1050")).toHaveLength(1);
    expect(extractSeriesRangeSpans("GS10-20 vs PST(B)30...1050")[0]?.raw).toBe("PST(B)30...1050");
    expect(extractSeriesRangeSpans("drive 10-20 fault")).toEqual([]);
  });

  it("rejects < 3 char tokens and bare brand/generic-only series queries (P1-2)", () => {
    const invalidQueries = [
      ["SINAMICS G120", "SINAMICS"],
      ["Rockwell Automation PowerFlex 4", "Rockwell"],
      ["DURApulse GS10", "DURApulse"],
      ["IMPULSE G+ Series 4", "Series"],
      ["IMPULSE G+ Mini", "Mini"],
      ["Rockwell Automation PowerFlex 4", "4"],
      ["Interroll MultiControl AI/BI", "AI"],
      ["SINAMICS G120 CU240E-2 PN", "PN"],
      ["IMPULSE G+ Mini", "G+"],
      ["VLT AutomationDrive FC302", "AutomationDrive"],
    ] as const;
    for (const [candidate, query] of invalidQueries) {
      expect(isBareBrandOrGenericSeries(query)).toBe(true);
      expect(matchesSeriesModel(candidate, query)).toBe(false);
      expect(buildSeriesSqlFilter(query).valid).toBe(false);
    }
  });

  it("supports generic range manuals, Unicode ellipsis, and reverse CU SQL recall (P1-4 & P2-3)", () => {
    expect(matchesSeriesModel("PST(B)30\u20261050", "PST 30")).toBe(true);
    expect(matchesSeriesModel("PSE18...370", "PSE142")).toBe(true);
    expect(matchesSeriesModel("PSE18...370", "PSE500")).toBe(false);
    expect(matchesSeriesModel("CU240E-2", "G120 CU240E-2")).toBe(true);
    expect(matchesSeriesModel("G120 Control Units CU240B-2 / CU240E-2", "G120 CU240E-2")).toBe(true);

    const cuFilter = buildSeriesSqlFilter("G120 CU240E-2");
    expect(cuFilter.valid).toBe(true);
    expect(cuFilter.compactPatterns).toContain("%cu240e2%");
    expect(cuFilter.spacedPatterns).toContain("%cu240e%2%");
  });

  it("prevents series strings from overriding a conflicting known manufacturer (P1-3)", () => {
    // Known manufacturer Yaskawa must NEVER be overridden by "Delta" in series
    expect(
      matchesEquipmentManufacturer("Yaskawa", "Yaskawa", "A1000 Delta-Wye Starter", "Delta"),
    ).toBe(false);
    expect(
      matchesEquipmentManufacturer("Yaskawa", "Yaskawa", "Replacement for Altivar", "Schneider Electric"),
    ).toBe(false);
    // Manifest manufacturer matches when item manufacturer is blank
    expect(
      matchesEquipmentManufacturer("", "Rockwell Automation", "PowerFlex 525", "Allen-Bradley"),
    ).toBe(true);
    // Unrecognized/blank manufacturer may fall back to unambiguous sub-brand token in series
    expect(
      matchesEquipmentManufacturer("GE", "GE", "PACSystems RX3i", "Emerson"),
    ).toBe(true);
  });

  it("builds wildcard-escaped series SQL filters and fails closed on wildcard-only input", () => {
    expect(buildSeriesSqlFilter("%%%").valid).toBe(false);
    expect(buildSeriesSqlFilter("___").valid).toBe(false);
    expect(buildSeriesSqlFilter("").valid).toBe(false);

    const altivar = buildSeriesSqlFilter("Altivar-ATV320");
    expect(altivar.valid).toBe(true);
    expect(altivar.compactPatterns).toEqual(expect.arrayContaining(["%atv320%", "%altivar320%"]));

    const pst = buildSeriesSqlFilter("PSTB142");
    expect(pst.valid).toBe(true);
    expect(pst.rangePatterns).toEqual(expect.arrayContaining(["%pst%...%", "%pst(%"]));

    const wildcardLiteral = buildSeriesSqlFilter("GS10%20_A");
    expect(wildcardLiteral.valid).toBe(true);
    expect(wildcardLiteral.spacedPatterns[0]).toContain("\\%");
  });
});

describe("clean-room structured_facts sanitizer", () => {
  it("strips forbidden prose keys at every nesting depth and enforces strict caps", () => {
    const raw: Record<string, unknown> = {
      rated_voltage_v: 480,
      phases: 3,
      reset_required: true,
      body: "Forbidden OEM paragraph",
      excerpt: "Forbidden excerpt",
      verbatim_excerpt: "Forbidden verbatim",
      raw_text: "Forbidden OCR",
      prose: "Forbidden prose",
      VerbatimExcerpt: "CamelCase forbidden",
      "raw-text": "Hyphen forbidden",
      long_note: "x".repeat(MAX_FACTS_STRING_LENGTH + 150),
      pins: Array.from({ length: MAX_FACTS_LIST_LENGTH + 10 }, (_, idx) => `T${idx}`),
      nested: {
        bus_vdc: 650,
        body: "Nested forbidden body",
        excerpt: "Nested forbidden excerpt",
        deep1: { deep2: { deep3: { deep4: { too_deep: "dropped" } } } },
      },
    };
    for (let i = 0; i < MAX_FACTS_KEYS + 15; i += 1) {
      raw[`extra_${i}`] = i;
    }

    const sanitized = sanitizeCleanRoomFacts(raw);
    expect(sanitized).not.toHaveProperty("body");
    expect(sanitized).not.toHaveProperty("excerpt");
    expect(sanitized).not.toHaveProperty("verbatim_excerpt");
    expect(sanitized).not.toHaveProperty("raw_text");
    expect(sanitized).not.toHaveProperty("prose");
    expect(sanitized).not.toHaveProperty("VerbatimExcerpt");
    expect(sanitized).not.toHaveProperty("raw-text");
    expect(sanitized.rated_voltage_v).toBe(480);
    expect(sanitized.phases).toBe(3);
    expect(sanitized.reset_required).toBe(true);
    expect(String(sanitized.long_note)).toHaveLength(MAX_FACTS_STRING_LENGTH);
    expect(sanitized.pins).toHaveLength(MAX_FACTS_LIST_LENGTH);
    expect(Object.keys(sanitized).length).toBeLessThanOrEqual(MAX_FACTS_KEYS);

    const nested = sanitized.nested as Record<string, unknown>;
    expect(nested.bus_vdc).toBe(650);
    expect(nested).not.toHaveProperty("body");
    expect(nested).not.toHaveProperty("excerpt");
    // Depth >= MAX_FACTS_DEPTH is pruned cleanly (root=0, nested=1, deep1=2, deep2=3, deep3=4 dropped)
    expect(MAX_FACTS_DEPTH).toBe(4);
    const d2 = (nested.deep1 as Record<string, unknown>).deep2 as Record<string, unknown>;
    expect(d2).toEqual({});
  });

  it("handles JSON strings, nullish inputs, malformed JSON, and non-objects safely", () => {
    expect(sanitizeCleanRoomFacts(undefined)).toEqual({});
    expect(sanitizeCleanRoomFacts(null)).toEqual({});
    expect(sanitizeCleanRoomFacts("")).toEqual({});
    expect(sanitizeCleanRoomFacts("{bad json")).toEqual({});
    expect(sanitizeCleanRoomFacts(["not", "an", "object"])).toEqual({});
    expect(
      sanitizeCleanRoomFacts('{"min_hz":0,"max_hz":400,"excerpt":"strip me"}'),
    ).toEqual({ min_hz: 0, max_hz: 400 });
  });

  it("strips local host filesystem paths, path-bearing keys, and NUL bytes (P0-1 & P2-2)", () => {
    const sanitized = sanitizeCleanRoomFacts({
      rated_v: "480\u0000V",
      source_file: "/Users/charlienode/secret.pdf",
      file_path: "/tmp/manual.pdf",
      pdf_path: "C:\\Users\\tech\\drive.pdf",
      local_path: "/home/ops/manual.pdf",
      source_path: "/private/var/pack.db",
      host_path: "/opt/mira/manual.pdf",
      disk_path: "/Volumes/Drive/m.pdf",
      absolute_path: "/etc/passwd",
      // Host paths smuggled under innocent keys and inside lists
      note_unix_users: "extracted from /Users/mike/manuals/gs20.pdf",
      note_tmp: "/tmp/scratch/pack.pdf",
      note_home: "/home/runner/work/manual.pdf",
      note_win: "see C:\\Users\\admin\\docs\\vfd.pdf",
      note_win_slash: "C:/Users/x/drive.pdf",
      note_colon_unix: "path:/Users/x/manual.pdf",
      note_colab: "/content/drive/MyDrive/x/pack.db",
      note_file_uri: "file:///Users/mike/manual.pdf",
      terminal_pin: "X2:14",
      public_doc_url: "https://example.com/manual.pdf",
      refs: [
        "Table 4-1",
        "/Users/mike/leak.pdf",
        "/tmp/leak.txt",
        "C:\\Users\\leak\\a.pdf",
        "C:/Users/x",
        "path:/Users/x",
        "/content/drive/MyDrive/x",
        "file:///etc/hosts",
        "480V\u0000 3-phase",
      ],
    });
    expect(sanitized).toEqual({
      rated_v: "480V",
      terminal_pin: "X2:14",
      public_doc_url: "https://example.com/manual.pdf",
      refs: ["Table 4-1", "480V 3-phase"],
    });
  });

  it("blocks separator, dot, acronym, prototype-pollution, and nested bypass variants (P0-2)", () => {
    const raw: Record<string, unknown> = {
      ok_fact: "clean",
      raw__text: "double underscore bypass",
      verbatim__excerpt: "double underscore verbatim",
      "raw_-text": "mixed separator bypass",
      "raw.text": "dot separator bypass",
      RAWText: "uppercase acronym bypass",
      PDFPath: "/Users/leak.pdf",
      "source..file": "foo.pdf",
      "raw\u0000_text": "nul split bypass",
      Constructor: "proto bypass",
      TOSTRING: "proto bypass",
      valueOf: "proto bypass",
      hasOwnProperty: "proto bypass",
      nested_list: [
        {
          keep: 1,
          raw__text: "nested list bypass",
          verbatim__excerpt: "nested verbatim",
          "raw.text": "nested dot",
          RAWText: "nested acronym",
          local__path: "/tmp/nested.pdf",
        },
      ],
    };
    const sanitized = sanitizeCleanRoomFacts(raw);
    expect(sanitized).toEqual({
      ok_fact: "clean",
      nested_list: [{ keep: 1 }],
    });
  });
});

describe("migration 123 structure", () => {
  it("idempotently adds structured_facts JSONB, updates search_tsv, and adds GIN index", () => {
    const migrationPath = path.resolve(
      __dirname,
      "../../../../db/migrations/123_oem_pack_structured_facts.sql",
    );
    const sql = fs.readFileSync(migrationPath, "utf8");
    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("COMMIT;");
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS structured_facts JSONB NOT NULL DEFAULT '\{\}'::jsonb/i);
    expect(sql).toContain("search_tsv");
    expect(sql).toContain("jsonb_to_tsvector");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_oem_pack_items_search_tsv");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_oem_pack_items_structured_facts");
    expect(sql).toContain("ON oem_pack_items USING GIN (structured_facts)");
    expect(sql).toContain("GRANT SELECT ON oem_pack_items TO factorylm_app;");
  });
});
