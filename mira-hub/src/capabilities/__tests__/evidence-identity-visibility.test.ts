/**
 * #6030 F3/F4 — the shared source identity (document, file, page) on the real helpers.
 * Synthetic text only. Route-level counterparts: evidence-identity-visibility.route.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { citationSourceKey } from "@/capabilities/citation-source-key";
import { shadowVerifyCitedTurnResult } from "@/capabilities/claim-verifier-shadow";
import { citedPagesFor, manualSafetyStatementForCitations } from "@/capabilities/manual-safety-statement";
import { citationSupportGaps, pagesByCitation, supportingQuote, withSupportingQuotes } from "@/capabilities/supporting-quote";
import { buildGroundedContext, chunksToSources } from "@/lib/manual-rag";
import { makeChunk } from "@/lib/__tests__/test-fixtures";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const a = makeChunk("Document A holds 12 V.", 45, "same.pdf", { docId: A });
const b = makeChunk("Document B holds 24 V.", 45, "same.pdf", { docId: B });

describe("citationSourceKey", () => {
  it("document-bound chunks are keyed by (doc, file, page); a chunk without a doc keeps the legacy key", () => {
    expect(citationSourceKey({ docId: A, sourceUrl: "x.pdf", sourcePage: 3 })).toBe(`${A}::x.pdf::3`);
    expect(citationSourceKey({ sourceUrl: "x.pdf", sourcePage: 3 })).toBe("x.pdf::3");
    expect(citationSourceKey({ docId: null, sourceUrl: "x.pdf", sourcePage: null })).toBe("x.pdf::");
    expect(citationSourceKey({ docId: A, sourceUrl: "x.pdf", sourcePage: 3 })).not.toBe(citationSourceKey({ docId: B, sourceUrl: "x.pdf", sourcePage: 3 }));
  });
});

describe("every numbering site agrees: two documents sharing a file and page are two sources", () => {
  it("prompt blocks and chips", () => {
    expect(chunksToSources([a, b]).map((s) => s.index)).toEqual([1, 2]);
    const ctx = buildGroundedContext([a, b]);
    expect(ctx).toMatch(/\[1\] [^\n]*\nDocument A/);
    expect(ctx).toMatch(/\[2\] [^\n]*\nDocument B/);
  });
  it("support validator pages", () => {
    expect(pagesByCitation([a, b])).toEqual([[a.content], [b.content]]);
  });
  it("support validator: B's [2] is judged against B's page, A's value does not support it", () => {
    expect(citationSupportGaps("Document B holds 24 V [2].", [a, b], "What does B hold?")).toEqual([]);
    expect(citationSupportGaps("Document B holds 12 V [2].", [a, b], "What does B hold?")).toEqual([{ citationId: "2", reason: "value" }]);
  });
  it("cited-page reads name the cited document; the notice comes from that document's own page", () => {
    expect(citedPagesFor([{ citationId: "2", docId: B, sourceTitle: "t", page: 45 }], [a, b])).toEqual([{ docId: B, sourceUrl: "same.pdf", page: 45 }]);
    const warn = (who: string) => `WARNING! ${who}: wait 5 minutes after removing power.`;
    const entry = manualSafetyStatementForCitations(
      [{ citationId: "2", docId: B, sourceTitle: "t", page: 45 }],
      [a, b],
      [
        { content: warn("Document A"), sourceUrl: "same.pdf", sourcePage: 45, docId: A },
        { content: warn("Document B"), sourceUrl: "same.pdf", sourcePage: 45, docId: B },
      ],
    );
    expect(JSON.stringify(entry)).toContain("Document B");
    expect(JSON.stringify(entry)).not.toContain("Document A");
  });
  it("a page chunk with no document id is matched by file+page only when ONE retrieved document owns the page", () => {
    const w = [{ content: "WARNING! Legacy page read: wait 5 minutes.", sourceUrl: "same.pdf", sourcePage: 45 }];
    const cit = [{ citationId: "1", docId: A, sourceTitle: "t", page: 45 }];
    expect(manualSafetyStatementForCitations(cit, [makeChunk("plain", 45, "same.pdf", { docId: A })], w)).not.toBeNull();
    expect(manualSafetyStatementForCitations(cit, [a, b], w)).toBeNull(); // ambiguous: never guessed
  });
  describe("claim shadow", () => {
    afterEach(() => delete process.env.NOTEBOOK_CLAIM_VERIFIER);
    it("judges [2] against document B's page", () => {
      process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
      const ok = shadowVerifyCitedTurnResult({ question: "What does B hold?", answer: "Document B holds 24 V [2].", citationIds: ["2"], chunks: [a, b] });
      const wrong = shadowVerifyCitedTurnResult({ question: "What does B hold?", answer: "Document B holds 12 V [2].", citationIds: ["2"], chunks: [a, b] });
      expect(ok?.record.verdict).not.toBe(wrong?.record.verdict);
    });
  });
  it("controls: one document's passages on one page share one citation; legacy OEM chunks key by file+page", () => {
    const a2 = makeChunk("Another A passage.", 45, "same.pdf", { docId: A });
    expect(chunksToSources([a, a2])).toHaveLength(1);
    expect(pagesByCitation([a, a2])).toEqual([[a.content, a2.content]]);
    expect(chunksToSources([makeChunk("x", 3, "oem.pdf"), makeChunk("y", 3, "oem.pdf")])).toHaveLength(1);
  });
});
