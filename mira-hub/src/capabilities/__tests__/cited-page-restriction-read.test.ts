/**
 * #6430 R10 F3 — the cited-page read hands the diagnostic-row check every restriction-candidate
 * chunk of a cited page, and says when it could not read them all. The notice chunk it returns
 * is chosen exactly as before.
 *
 * Run: npx vitest run src/capabilities/__tests__/cited-page-restriction-read.test.ts
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANDIDATE_PATTERN,
  CITED_PAGE_RESTRICTION_CHUNKS,
  RESTRICTION_READ_PATTERN,
  retrieveCitedPageChunks,
  type CitedPageRestrictionRead,
} from "@/lib/manual-rag";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const page = { docId: DOC, sourceUrl: "pf525.pdf", page: 2 };
const row = (n: number, content: string) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  doc_id: DOC,
  source_url: "pf525.pdf",
  page: 2,
  page_chunk_order: String(n),
  content,
});
function dbClient(rows: ReturnType<typeof row>[]) {
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (/SET LOCAL/.test(sql)) return { rows: [] };
    const pattern = new RegExp(String(params[4]), "i");
    const after = /AND id > /.test(sql) ? String(params[params.length - 1]) : "";
    return { rows: rows.filter((r) => pattern.test(r.content) && r.id > after).slice(0, 200) };
  });
  return { client: { query } as never, query };
}
const fresh = (): CitedPageRestrictionRead => ({ chunks: [], incomplete: false });
const UNRELATED = "WARNING: Do not touch the heatsink while it is hot.";
const APPLICABLE = "WARNING: Do not check the input fuses with power applied.";
const UNMARKED = "Never check the input fuses with power applied.";

afterEach(() => vi.restoreAllMocks());

describe("cited-page read for the diagnostic-row check (#6430 R10 F3)", () => {
  it("hands over both warnings of one page, in either storage order, and still returns one notice chunk", async () => {
    for (const rows of [[row(1, UNRELATED), row(2, APPLICABLE)], [row(1, APPLICABLE), row(2, UNRELATED)]]) {
      const read = fresh();
      const out = await retrieveCitedPageChunks(dbClient(rows).client, TENANT, [page], { restrictions: read });
      expect(read.chunks.map((c) => c.content).sort()).toEqual([APPLICABLE, UNRELATED].sort());
      expect(read.incomplete).toBe(false);
      // The notice: the first explicit warning in storage order, as without the option.
      expect(out.map((c) => c.content)).toEqual([rows[0].content]);
      expect(await retrieveCitedPageChunks(dbClient(rows).client, TENANT, [page])).toEqual(out);
    }
  });

  it("hands over an unmarked prohibition the notice pattern does not match, without making it the notice", async () => {
    expect(new RegExp(CANDIDATE_PATTERN, "i").test(UNMARKED)).toBe(false);
    expect(new RegExp(RESTRICTION_READ_PATTERN, "i").test(UNMARKED)).toBe(true);
    const rows = [row(1, UNMARKED), row(2, "Torque the lugs to 5 Nm.")];
    const read = fresh();
    const { client, query } = dbClient(rows);
    const out = await retrieveCitedPageChunks(client, TENANT, [page], { restrictions: read });
    expect(read.chunks.map((c) => c.content)).toEqual([UNMARKED]);
    expect(out).toEqual([]);
    expect(String(query.mock.calls.find(([sql]) => /content ~\* /.test(sql))![1][4])).toContain(RESTRICTION_READ_PATTERN);
  });

  it("control: without the option the read asks for notice candidates only", async () => {
    const { client, query } = dbClient([row(1, UNMARKED), row(2, UNRELATED)]);
    const out = await retrieveCitedPageChunks(client, TENANT, [page]);
    expect(out.map((c) => c.content)).toEqual([UNRELATED]);
    expect(query.mock.calls.find(([sql]) => /content ~\* /.test(sql))![1][4]).toBe(CANDIDATE_PATTERN);
  });

  it("reports the read incomplete past the per-page cap and at the deadline, and complete otherwise", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const many = Array.from({ length: CITED_PAGE_RESTRICTION_CHUNKS + 1 }, (_, i) => row(i + 1, `Do not open cover ${i}.`));
    const capped = fresh();
    await retrieveCitedPageChunks(dbClient(many).client, TENANT, [page], { restrictions: capped });
    expect(capped.chunks).toHaveLength(CITED_PAGE_RESTRICTION_CHUNKS);
    expect(capped.incomplete).toBe(true);

    const exact = fresh();
    await retrieveCitedPageChunks(dbClient(many.slice(0, CITED_PAGE_RESTRICTION_CHUNKS)).client, TENANT, [page], { restrictions: exact });
    expect(exact.incomplete).toBe(false);

    const twoBatches = Array.from({ length: 250 }, (_, i) => row(i + 1, i === 249 ? APPLICABLE : `Please wait (${i}).`));
    const late = fresh();
    let calls = 0;
    await retrieveCitedPageChunks(dbClient(twoBatches).client, TENANT, [page], { restrictions: late, now: () => (calls++ < 1 ? 0 : 10_000) });
    expect(late.incomplete).toBe(true);
    expect(late.chunks.map((c) => c.content)).not.toContain(APPLICABLE);
  });

  it("does not stop at the first explicit warning when a later batch holds the applicable one", async () => {
    const rows = [row(1, UNRELATED), ...Array.from({ length: 220 }, (_, i) => row(i + 2, `Please wait (${i}).`)), row(900, UNMARKED)];
    const read = fresh();
    const { client, query } = dbClient(rows);
    await retrieveCitedPageChunks(client, TENANT, [page], { restrictions: read });
    expect(query.mock.calls.filter(([sql]) => /content ~\* /.test(sql))).toHaveLength(2);
    // 222 candidates on one page: more than the cap, so the read says it is incomplete.
    expect(read.incomplete).toBe(true);
    // Control: the notice-only read still stops once the page has its explicit warning.
    const plain = dbClient(rows);
    await retrieveCitedPageChunks(plain.client, TENANT, [page]);
    expect(plain.query.mock.calls.filter(([sql]) => /content ~\* /.test(sql))).toHaveLength(1);
  });
});
