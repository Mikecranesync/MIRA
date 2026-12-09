import { afterEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { retrieveNodeChunks } from "@/lib/manual-rag";
import {
  buildRetrievalQuery,
  buildTopicHint,
  classifyIntent,
  expandIndustrialQuery,
  rerankChunks,
  type ChatHistoryTurn,
} from "@/lib/notebook-query";

// Abridged Modicon M172 hardware-guide passages (EIO0000002015.11, printed
// pages). Ranks simulate an initially stronger lexical match on a nearby topic.
function m172Chunk(sourcePage: number, rank: number, content: string) {
  return { sourcePage, rank, content, docId: "m172-hardware-guide" };
}

function rankFor(query: string, ...chunks: ReturnType<typeof m172Chunk>[]) {
  return rerankChunks(expandIndustrialQuery(query), chunks, { intent: classifyIntent(query) });
}

describe("shop-floor specification shorthand", () => {
  it("surfaces the M172 ambient operating ratings for #6079's max-temp question", () => {
    const question = "the ahu panel is outside n gets hot. max temp its rated for?";
    const operating = m172Chunk(52, 0.8,
      "Ambient operating temperature: −20…55 °C, −20…60 °C, or −20…65 °C depending on model. " +
      "Some models have lower limits when mounted other than horizontally on a vertical plane.");
    const storage = m172Chunk(52, 1, "Ambient storage temperature: −30…70 °C.");
    const expanded = expandIndustrialQuery(question);

    expect(expanded.variants[0]).toBe(question);
    expect(expanded.variants.join(" ")).toMatch(/ambient operating temperature/i);
    expect(rankFor(question, storage, operating)[0]).toBe(operating);
  });

  it.each(["485 cable length", "How far can I run the 485 cable"])(
    "surfaces the RS-485 length row for %s ahead of the CAN cable-length section",
    (question) => {
      const rs485 = m172Chunk(99, 0.8,
        "RS-485 maximum length of bus: 1000 m (3280.83 ft) at 19200 bps with a shielded and twisted cable.");
      const can = m172Chunk(94, 1, "CAN bus maximum cable length depends on the communication speed set in baud.");
      const expanded = expandIndustrialQuery(question);

      expect(expanded.variants[0]).toBe(question);
      expect(expanded.variants.join(" ")).toMatch(/\brs-485\b/i);
      expect(expanded.variants.join(" ")).toMatch(/maximum cable length/i);
      expect(rankFor(question, can, rs485)[0]).toBe(rs485);
    },
  );

  it("surfaces 5 V input current consumption over the analog-output rating", () => {
    const question = "5v draw";
    // #6079 follow-up report, Premium SCY module specifications (printed p.101).
    const consumption = { ...m172Chunk(101, 0.8, "Current consumption at 5 V: 350 mA typical, 420 mA maximum."), docId: "premium-scy-guide" };
    const output = { ...m172Chunk(11, 1, "5 V analog reference output current capacity: 50 mA."), docId: "synthetic-module-spec" };
    const expanded = expandIndustrialQuery(question);

    expect(expanded.variants[0]).toBe(question);
    expect(expanded.variants.join(" ")).toMatch(/\b5\s*v\s+current consumption\b/i);
    expect(rankFor(question, output, consumption)[0]).toBe(consumption);
  });

  it("expands misspelled fuse-sizing queries and ranks the PowerFlex 4M fuse table (#6403)", () => {
    const question = "wat size fues for 240v 1hp";
    const fuseTable = {
      ...m172Chunk(
        18,
        0.75,
        "Fuse and Circuit Breaker Ratings — 200-240V AC Input: 22F-A4P2N103 0.75 kW (1.0 HP) — Max Fuse 15 A, Circuit Breaker 15 A, Branch Circuit Protection.",
      ),
      docId: "pf4m-22f-um001e",
    };
    const genericInstall = {
      ...m172Chunk(
        12,
        1.0,
        "PowerFlex 4M installation overview: mount drive vertically with clearance for 240V AC supply wiring.",
      ),
      docId: "pf4m-22f-um001e",
    };

    const expanded = expandIndustrialQuery(question);
    const terms = expanded.variants.join(" ");
    expect(classifyIntent(question)).toBe("spec");
    expect(expanded.variants[0]).toBe(question);
    expect(terms).toMatch(/\bfuse\b/i);
    expect(terms).toMatch(/\bcircuit breaker\b/i);
    expect(terms).toMatch(/\b200-240V\b/i);
    expect(terms).toMatch(/\b0\.75 kW\b/i);
    expect(rankFor(question, genericInstall, fuseTable)[0]).toBe(fuseTable);
  });

  it("parses leading-dot horsepower (.5hp) identically to 0.5hp and avoids 5 HP leakage (#6422 F2)", () => {
    const dotHalf = expandIndustrialQuery("fues size for 240v .5hp");
    const zeroHalf = expandIndustrialQuery("fues size for 240v 0.5hp");

    expect(dotHalf.variants.at(-1)).toEqual(zeroHalf.variants.at(-1));
    const terms = dotHalf.variants.join(" ");
    expect(terms).toContain("0.5 HP");
    expect(terms).toContain("0.4 kW");
    expect(terms).not.toMatch(/\b3\.7 kW\b|\b4\.0 kW\b|(?<![\d.])5 HP\b/);

    const halfHpRow = {
      ...m172Chunk(
        18,
        0.75,
        "Fuse and Circuit Breaker Ratings — 200-240V AC Input: 22F-A2P5N103 0.4 kW (0.5 HP) — Max Fuse 10 A, Circuit Breaker 10 A.",
      ),
      docId: "pf4m-22f-um001e",
    };
    const fiveHpRow = {
      ...m172Chunk(
        18,
        0.85,
        "Fuse and Circuit Breaker Ratings — 200-240V AC Input: 22F-A017N103 3.7 kW / 4.0 kW (5 HP) — Max Fuse 40 A, Circuit Breaker 40 A.",
      ),
      docId: "pf4m-22f-um001e",
    };
    expect(rankFor("fues size for 240v .5hp", fiveHpRow, halfHpRow)[0]).toBe(halfHpRow);
  });

  it("parses fractional and mixed horsepower (1/2 hp, 1-1/2 hp, 1/3 hp) without denominator leakage (#6422 R2 F2)", () => {
    const fracHalf = expandIndustrialQuery("fues size for 240v 1/2 hp");
    const unicodeHalf = expandIndustrialQuery("fues size for 240v ½ hp");
    const zeroHalf = expandIndustrialQuery("fues size for 240v 0.5hp");

    expect(fracHalf.variants.at(-1)).toEqual(zeroHalf.variants.at(-1));
    expect(unicodeHalf.variants.at(-1)).toEqual(zeroHalf.variants.at(-1));
    expect(fracHalf.phrases).toEqual(zeroHalf.phrases);
    expect(fracHalf.variants.join(" ")).toContain("0.5 HP");
    expect(fracHalf.variants.join(" ")).toContain("0.4 kW");
    expect(fracHalf.variants.join(" ")).not.toMatch(/(?<![\d.])2 HP\b|\b1\.5 kW\b/);

    const mixedOneHalf = expandIndustrialQuery("fues size for 240v 1-1/2 hp");
    const decimalOneHalf = expandIndustrialQuery("fues size for 240v 1.5hp");
    expect(mixedOneHalf.variants.at(-1)).toEqual(decimalOneHalf.variants.at(-1));
    expect(mixedOneHalf.phrases).toEqual(decimalOneHalf.phrases);
    expect(mixedOneHalf.variants.join(" ")).toContain("1.5 HP");
    expect(mixedOneHalf.variants.join(" ")).toContain("1.1 kW");

    const unsupportedFrac = expandIndustrialQuery("fues size for 240v 1/3 hp");
    expect(unsupportedFrac.variants.join(" ")).not.toMatch(/(?<![\d.])3 HP\b|\b2\.2 kW\b/);

    const halfHpRow = {
      ...m172Chunk(
        18,
        0.75,
        "Fuse and Circuit Breaker Ratings — 200-240V AC Input: 22F-A2P5N103 0.4 kW (0.5 HP) — Max Fuse 10 A, Circuit Breaker 10 A.",
      ),
      docId: "pf4m-22f-um001e",
    };
    const twoHpRow = {
      ...m172Chunk(
        18,
        0.85,
        "Fuse and Circuit Breaker Ratings — 200-240V AC Input: 22F-A8P0N103 1.5 kW (2 HP) — Max Fuse 20 A, Circuit Breaker 20 A.",
      ),
      docId: "pf4m-22f-um001e",
    };
    expect(rankFor("fues size for 240v 1/2 hp", twoHpRow, halfHpRow)[0]).toBe(halfHpRow);
  });
});

describe("shop-floor follow-up retrieval", () => {
  const rs485History: ChatHistoryTurn[] = [
    { role: "user", content: "What does F004 mean on the drive?" },
    { role: "assistant", content: "That is an undervoltage fault. [1]" },
    { role: "user", content: "485 cable length" },
    { role: "assistant", content: "Use a shielded twisted-pair cable for that bus. [2]" },
  ];

  const stationLimit = m172Chunk(99, 0.8,
    "RS-485 maximum number of devices without a repeater: 32 devices, including 31 slaves.");
  const cable = m172Chunk(97, 1,
    "RS-485: use a shielded, twisted-pair cable. Separate data wiring from power wiring.");

  it.each(["and how many drops on it", "how many short drops?", "how many short drops can i have?"])(
    "retrieves the documented station limit for %s after the RS-485 exchange",
    (question) => {
      const query = buildRetrievalQuery(question, rs485History);
      const expanded = expandIndustrialQuery(query);
      const terms = expanded.variants.join(" ");

      expect(query).toMatch(/\brs-485\b/i);
      expect(terms).toMatch(/\b(?:stations?|devices?|nodes?)\b/i);
      expect(terms).not.toMatch(/\b(?:32|31|f004|undervoltage)\b/i);
      expect(buildTopicHint(question, rs485History)).toMatch(/\brs-485\b/i);
      expect(rankFor(query, cable, stationLimit)[0]).toBe(stationLimit);
    },
  );

  afterEach(() => vi.unstubAllEnvs());

  it("passes station-count vocabulary to the selected-document lexical query", async () => {
    vi.stubEnv("NOTEBOOK_LEXICAL_V2", "0");
    vi.stubEnv("NOTEBOOK_HYBRID_RETRIEVAL", "0");
    vi.stubEnv("NOTEBOOK_RERANK", "0");
    const docId = "33333333-3333-4333-8333-333333333333";
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (!sql.includes("content_tsv @@") || !/\brs-485\b.*\b(?:stations?|devices?|nodes?)\b/i.test(String(params[1]))) {
        return { rows: [] };
      }
      expect(params).toContainEqual([docId]);
      return {
        rows: [{
          content: stationLimit.content,
          rank: stationLimit.rank,
          doc_id: docId,
          source_page: stationLimit.sourcePage,
          page_start: stationLimit.sourcePage,
          filename: "se-m172-hardware-guide-EIO0000002015.pdf",
          verified: true,
        }],
      };
    });
    const question = "and how many drops on it";
    const chunks = await retrieveNodeChunks(
      { query } as unknown as PoolClient,
      "tenant-1",
      buildRetrievalQuery(question, rs485History),
      { nodeId: "node-1", unsPath: null, rawQuery: question, docIds: [docId], validatedDocScope: true },
    );

    expect(chunks[0]).toMatchObject({ docId, sourcePage: stationLimit.sourcePage, content: stationLimit.content });
  });

  it("keeps an older RS-485 topic out after an intervening enclosure exchange", () => {
    const history: ChatHistoryTurn[] = [
      ...rs485History.slice(-2),
      { role: "user", content: "Does this enclosure fit?" },
      { role: "assistant", content: "Check the enclosure dimensions. [3]" },
    ];
    const question = "how many short drops?";
    const query = buildRetrievalQuery(question, history);

    expect(expandIndustrialQuery(query).variants.join(" ")).not.toMatch(/\brs-?485\b|\b(?:stations?|devices?|nodes?)\b/i);
    expect(buildTopicHint(question, history)).not.toMatch(/\brs-?485\b/i);
  });

  it("keeps explicit voltage drops separate from RS-485 station count", () => {
    const question = "what causes short voltage drops on the 5 V supply?";
    const query = buildRetrievalQuery(question, rs485History);

    expect(query).toBe(question);
    expect(expandIndustrialQuery(query).variants.join(" ")).not.toMatch(/\brs-?485\b|\b(?:stations?|devices?|nodes?)\b/i);
  });

  it("retains the X80 output-load subject in the original #6106 follow-up", () => {
    const history: ChatHistoryTurn[] = [
      { role: "user", content: "can the output card drive a 800 ohm valve positioner on 4-20" },
      { role: "assistant", content: "The current output load for the AMO 0210 is limited to 600 Ω. [1]" },
    ];
    const query = buildRetrievalQuery("huh so wat do i do then", history);

    expect(query).toMatch(/\boutput\b/i);
    expect(query).toMatch(/\b(?:ohm|load|positioner)\b/i);
    expect(query).not.toMatch(/\brs-?485\b/i);
  });
});
