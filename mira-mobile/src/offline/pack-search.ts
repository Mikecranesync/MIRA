import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from "@capacitor-community/sqlite";

export const OFFLINE_PACK_SHA256 = "57f0ab38eda6055e6b4ee1f94ede2684331cb2fb0a0153919de8815272de7581";

const DATABASE = "mira_offline_packs";
const INSTALLED_PACK_KEY = "flm.public-offline-pack.sha256.v1";
const connections = new SQLiteConnection(CapacitorSQLite);
let opening: Promise<SQLiteDBConnection> | undefined;

function openPack(): Promise<SQLiteDBConnection> {
  opening ??= (async () => {
    const installed = await Preferences.get({ key: INSTALLED_PACK_KEY }).catch(() => null);
    // Android upgrades keep the previous database file. Refresh the public pack
    // on a bundle change and record the revision only after it opens.
    const refresh = installed?.value !== OFFLINE_PACK_SHA256;
    await connections.copyFromAssets(refresh);
    const db = await connections.createConnection(DATABASE, false, "no-encryption", 1, true);
    try {
      await db.open();
      if (refresh) {
        await Preferences.set({ key: INSTALLED_PACK_KEY, value: OFFLINE_PACK_SHA256 }).catch(() => {});
      }
      return db;
    } catch (error) {
      await connections.closeConnection(DATABASE, true).catch(() => {});
      throw error;
    }
  })().catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

export interface PackItem {
  doc_id: string;
  series: string;
  kind: string;
  code: string | null;
  title: string;
  body?: string | null;
  excerpt?: string | null;
  printed_page: string | null;
  pdf_page: string | null;
  provenance_tier: string;
  trust_tier: string;
}

export interface ConceptPair {
  label: string;
  source_series: string;
  source_code: string;
  source_title?: string | null;
  source_excerpt?: string | null;
  source_page: string | null;
  source_doc_id: string;
  target_series: string;
  target_code: string;
  target_title?: string | null;
  target_excerpt?: string | null;
  target_page: string | null;
  target_doc_id: string;
}

type QueryPack = <Row>(sql: string, params: string[]) => Promise<Row[]>;

export type PackResult =
  | { kind: "lookup"; items: PackItem[] }
  | { kind: "crosswalk"; pairs: ConceptPair[] };

const CROSSWALK_MODELS = [
  { name: /\b(?:power\s*flex|pf)\s*525\b/i, series: "%powerflex 525" },
  { name: /\bgs\s*10\b/i, series: "%gs10" },
  { name: /\b(?:magnetek|impulse\s*g\+?\s*mini)\b/i, series: "%impulse g+ mini" },
  { name: /\b(?:power\s*flex|pf)\s*40\b/i, series: "%powerflex 40" },
];

const EXACT_CODE_PACK_SERIES = new Map([
  ["atv630", "altivar atv630"],
  ["movitrac lte-b", "movitrac lte-b"],
]);

const SEARCH_ITEMS = `
  SELECT i.doc_id, i.series, i.kind, i.code, i.title,
    i.body, i.excerpt,
    i.printed_page, i.pdf_page, i.provenance_tier, m.trust_tier
  FROM pack_items_fts
  JOIN pack_items AS i ON i.id = pack_items_fts.rowid
  JOIN pack_manifests AS m ON m.doc_id = i.doc_id
  WHERE pack_items_fts MATCH ?
    AND (? = '' OR instr(' ' || lower(i.code) || ' ', ' ' || ? || ' ') > 0)
    AND (? = '' OR (' ' || lower(i.series) || ' ') LIKE ?)
    AND (? = '' OR instr(?, ' ' || lower(i.code) || ' ') > 0)
    AND i.kind IN ('fault', 'parameter', 'guide', 'safety_caution', 'spec')
  ORDER BY
    CASE WHEN i.provenance_tier = 'manual_cited' AND
      (nullif(trim(i.printed_page), '') IS NOT NULL OR nullif(trim(i.pdf_page), '') IS NOT NULL)
      THEN 0 ELSE 1 END,
    bm25(pack_items_fts, 0, 4, 4, 7, 5, 0, 0, 3), i.id
  LIMIT 5`;

const CROSSWALK = `
  WITH mappings AS (
    SELECT c.label, s.series AS source_series, s.code AS source_code,
      s.title AS source_title, s.excerpt AS source_excerpt,
      s.page_ref AS source_page, s.doc_id AS source_doc_id,
      t.series AS target_series, t.code AS target_code,
      t.title AS target_title, t.excerpt AS target_excerpt,
      t.page_ref AS target_page, t.doc_id AS target_doc_id,
      row_number() OVER (PARTITION BY c.concept_id ORDER BY
        CASE WHEN nullif(trim(s.page_ref), '') IS NOT NULL AND
          nullif(trim(t.page_ref), '') IS NOT NULL THEN 0 ELSE 1 END, s.id, t.id) AS rank
    FROM concept_mappings AS s
    JOIN concept_mappings AS t ON t.concept_id = s.concept_id
    JOIN canonical_concepts AS c ON c.concept_id = s.concept_id
    WHERE lower(s.series) LIKE ? AND lower(t.series) LIKE ?
      AND (? = '' OR instr(' ' || lower(s.code) || ' ', ' ' || ? || ' ') > 0)
  )
  SELECT * FROM mappings WHERE rank = 1 ORDER BY label`;

const COMMON_WORDS = new Set([
  "a", "an", "and", "at", "can", "code", "does", "drive", "fault", "for", "get",
  "how", "i", "is", "it", "lookup", "mean", "meaning", "my", "on", "parameter",
  "please", "show", "the", "to", "what", "with",
]);

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

export async function searchPack(question: string, query: QueryPack): Promise<PackResult> {
  const normalized = normalize(question).slice(0, 500);
  const swap = normalized.split(/\s*(?:->|→)\s*|\s+(?:to|vs\.?)\s+/, 2);
  const source = CROSSWALK_MODELS.find((model) => model.name.test(swap[0]));
  if (source && swap[1]) {
    const targets = CROSSWALK_MODELS.filter((model) => model !== source && model.name.test(swap[1]));
    if (targets.length > 0) {
      const code = swap[0].match(/\b[a-z]+\d+(?:[.-]\d+)*\b/g)?.reverse().find((token) => !source.name.test(token)) ?? "";
      const pairs = await Promise.all(targets.map(({ series }) =>
        query<ConceptPair>(CROSSWALK, [source.series, series, code, code]),
      ));
      return { kind: "crosswalk", pairs: pairs.flat() };
    }
  }

  const text = source ? normalized.replace(source.name, "") : normalized;
  const tokens = (text.match(/[a-z0-9]+/g) ?? []).filter((token) => !COMMON_WORDS.has(token)).slice(0, 12);
  if (tokens.length === 0) return { kind: "lookup", items: [] };

  const code = source ? (text.match(/\b[a-z]+\d+(?:[.-]\d+)*\b/)?.[0] ?? "") : "";
  const fts = `{doc_id manufacturer series code title concepts}: (${tokens.map((token) => `"${token}"`).join(" AND ")})`;
  const series = source ? source.series.replace("%", "% ") + " %" : "";
  const items = await query<PackItem>(SEARCH_ITEMS, [fts, code, code, series, series, "", ""]);
  if (items.length || source) return { kind: "lookup", items };

  // Recognize competing model mentions as well as the approved models so a
  // comparison cannot turn into a single-model citation after a lexical miss.
  const modelMentions = normalized.match(/\batv[ -]?\d+[\w+-]*|\bmovitrac[ -]+[a-z0-9][\w+-]*|\b(?:lte|ltp)[ -]?b[\w+-]*/g) ?? [];
  const [model = ""] = modelMentions;
  const exactSeries = EXACT_CODE_PACK_SERIES.get(model);
  if (!exactSeries || modelMentions.some((mention) => mention !== model)) {
    return { kind: "lookup", items };
  }

  const codeTokens = normalized.match(/[a-z0-9]+(?:[._+-][a-z0-9]+)*\+?/g) ?? [];
  const questionCodes = ` ${codeTokens.join(" ")} `;
  const seriesFilter = ` ${exactSeries} `;
  const exactItems = await query<PackItem>(SEARCH_ITEMS, [
    `series: "${exactSeries}"`, "", "", seriesFilter, seriesFilter, questionCodes, questionCodes,
  ]);
  return {
    kind: "lookup",
    items: exactItems.every((item) => item.code === exactItems[0]?.code) ? exactItems : [],
  };
}

/** Android SQLCipher provides FTS5. Queries use the public, bundled DB in read-only mode. */
export async function searchBundledPack(question: string): Promise<PackResult> {
  if (Capacitor.getPlatform() !== "android") throw new Error("Offline drive packs require Android");
  const db = await openPack();
  return searchPack(question, async <Row>(sql: string, params: string[]) => {
    const { values } = await db.query(sql, params);
    return (values ?? []) as Row[];
  });
}
