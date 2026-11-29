/**
 * #6030 F1 — distinct passages on one page reach the model (buildGroundedContext / chunksToSources).
 *
 * Every passage's text is still bounded exactly as on main (1200 characters, then an ellipsis): these
 * tests are about WHICH passages are shown, never how much of one. Late table rows beyond 1200
 * characters are a separate, still-open limitation. Every excerpt is a SYNTHETIC regression input.
 */
import { describe, expect, it } from "vitest";
import { buildGroundedContext, chunksToSources } from "../manual-rag";
import { makeChunk } from "./test-fixtures";
import { pagesByCitation } from "@/capabilities/supporting-quote";

/** main's notebook truncation, written out literally (lib/manual-rag.ts). */
const mainTruncate = (t: string) => (t.length > 1200 ? `${t.slice(0, 1200)}…` : t);

describe("F1 — distinct passages on one page are kept", () => {
  const prefix = "Common synthetic safety preface. ".repeat(12); // > 200 chars shared
  const intro = makeChunk(`${prefix}Introductory passage only.`, 162);
  const answer = makeChunk(`${prefix}| F081 | DSI Comm Loss | Type 2 |`, 162);

  it("keeps both passages under ONE citation number and ONE chip", () => {
    const context = buildGroundedContext([intro, answer]);
    expect(context).toContain("Introductory passage only.");
    expect(context).toContain("DSI Comm Loss");
    expect(context.match(/^\[1\] /gm)).toHaveLength(2);
    expect(context).not.toMatch(/^\[2\] /m);
    expect(chunksToSources([intro, answer])).toHaveLength(1);
  });

  it("control: a whitespace-only duplicate is dropped once", () => {
    const dup = { ...intro, content: intro.content.replace(/ /g, "  ") + "\n" };
    const context = buildGroundedContext([intro, dup]);
    expect(context.match(/^\[1\] /gm)).toHaveLength(1);
  });

  it("case-different passages stay distinct (4 mV vs 4 MV)", () => {
    const context = buildGroundedContext([makeChunk("Output range: 4 mV.", 10), makeChunk("Output range: 4 MV.", 10)]);
    expect(context).toContain("4 mV");
    expect(context).toContain("4 MV");
  });

  it("same text on a different page is not a duplicate", () => {
    const a = makeChunk("Synthetic identical passage.", 10);
    const b = makeChunk("Synthetic identical passage.", 11);
    expect(buildGroundedContext([a, b]).match(/Synthetic identical passage/g)).toHaveLength(2);
  });

  // Native review 2 F1: one page retrieved twice, once with its line breaks and once flattened to
  // a single line. They are the same passage shown once; whichever order they arrive in, the model
  // gets the line-broken copy (its table keeps rows and columns), bounded exactly as on main.
  describe("a flattened and a line-broken copy of one page", () => {
    const hdr = "| Model | Parameter | Meaning |\n|---|---|---|";
    const filler = Array.from({ length: 95 }, (_, i) => `| GS10 | A${100 + i} | synthetic unrelated filler ${i} |`);
    const row = "| All variants | P06.53 | This is the complete requested synthetic definition |";
    const structured = ["# GS10 parameters", hdr, ...filler, row].join("\n");
    const flat = structured.replace(/\s+/g, " ");
    it.each([
      ["flattened first", [flat, structured]],
      ["line-broken first", [structured, flat]],
    ])("%s: the line-broken copy reaches the model once, under one citation", (_name, order) => {
      expect(flat).not.toContain("\n"); // precondition: the flat copy really has no line structure
      const chunks = order.map((t) => makeChunk(t, 88));
      const context = buildGroundedContext(chunks);
      expect(structured.length).toBeGreaterThan(1200); // precondition: main's bound applies
      expect(context.split("\n").slice(1).join("\n")).toBe(mainTruncate(structured));
      expect(context).not.toContain(row); // the late row stays beyond main's bound (open follow-up)
      expect(context.match(/^\[1\] /gm)).toHaveLength(1);
      expect(context).not.toMatch(/^\[2\] /m);
    });
    it.each([
      ["flattened first", [flat, structured]],
      ["line-broken first", [structured, flat]],
    ])("%s: the validators read the same single line-broken copy the model saw", (_name, order) => {
      const chunks = order.map((t) => makeChunk(t, 88));
      expect(pagesByCitation(chunks)).toEqual([[structured]]);
    });
  });

  it("unknown-page passages are neither dropped nor merged with a numbered page", () => {
    const a = makeChunk("Unknown page passage ONE.", null as unknown as number);
    const b = makeChunk("Unknown page passage TWO.", null as unknown as number);
    const c = makeChunk("Unknown page passage ONE.", 5);
    const context = buildGroundedContext([a, b, c]);
    expect(context).toContain("passage ONE.");
    expect(context).toContain("passage TWO.");
    expect(context.match(/passage ONE\./g)).toHaveLength(2); // null-page vs p.5
  });
});
