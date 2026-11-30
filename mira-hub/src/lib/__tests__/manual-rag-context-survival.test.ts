/**
 * #6030 F1 — distinct passages on one page reach the model (buildGroundedContext / chunksToSources).
 *
 * Every passage's text is still bounded exactly as on main (1200 characters, then an ellipsis): these
 * tests are about WHICH passages are shown, never how much of one. Late table rows beyond 1200
 * characters are a separate, still-open limitation. Every excerpt is a SYNTHETIC regression input.
 */
import { describe, expect, it } from "vitest";
import { buildGroundedContext, chunksToSources, MAX_CONTENT_CHARS } from "../manual-rag";
import { neutralizeReferenceText, SHOWN_CHARS } from "@/capabilities/context-selection";
import { MODEL_VISIBLE_CHARS } from "@/capabilities/supporting-quote";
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

  // #6201 Codex R1 F1 (HIGH): a copy is dropped only when the copy kept SHOWS everything it would
  // have shown. A padded line-broken copy's 1200-character prefix can reach less of the passage than
  // the flattened copy's prefix; main showed the flattened copy, so its reach must not be lost.
  describe("a padded line-broken copy that shows less than the flattened copy", () => {
    const lines = ["# Synthetic fault table"];
    for (let n = 0; n < 20; n++) lines.push(`| A${100 + n} | synthetic unrelated filler ${n} |` + " ".repeat(40));
    lines.push("| F081 | DSI Comm Loss | Type 2 |");
    const structured = lines.join("\n");
    const flat = structured.replace(/\s+/g, " ");
    it.each([
      ["flattened first", [flat, structured], [flat, structured]],
      ["line-broken first", [structured, flat], [structured, flat]],
    ])("%s: the answer main showed still reaches the model and the validators, under one citation", (_name, order, shown) => {
      expect(structured.indexOf("DSI Comm Loss")).toBeGreaterThan(1200); // precondition: past the line-broken copy's bound
      expect(flat.indexOf("DSI Comm Loss")).toBeLessThan(1200); // precondition: inside the flattened copy's bound
      const chunks = order.map((t) => makeChunk(t, 88));
      const context = buildGroundedContext(chunks);
      expect(context).toContain("DSI Comm Loss");
      expect(context).toContain("\n| A101 |"); // the line-broken copy is still shown too
      expect(context.match(/^\[1\] /gm)).toHaveLength(2);
      expect(context).not.toMatch(/^\[2\] /m);
      expect(pagesByCitation(chunks)).toEqual([shown]);
    });
    it("the reach comparison uses the prompt's real bound", () => {
    expect(SHOWN_CHARS).toBe(MAX_CONTENT_CHARS);
    expect(SHOWN_CHARS).toBe(MODEL_VISIBLE_CHARS);
  });
  it("#6213: a third copy another kept copy covers is not shown twice, whatever the order", () => {
      const half = [lines.slice(0, 11).map((l) => l.trimEnd()).join(" "), ...lines.slice(11)].join("\n");
      const reach = (t: string) => t.slice(0, 1200).replace(/\s+/g, " ").trim().length;
      expect(half.replace(/\s+/g, " ")).toBe(flat); // precondition: one passage
      expect(half.split("\n").length).toBeLessThan(structured.split("\n").length);
      expect(reach(half)).toBeGreaterThan(reach(structured)); // precondition: adds over the line-broken copy
      expect(reach(half)).toBeLessThan(reach(flat)); // precondition: the flat copy covers it
      const chunks = [half, structured, flat].map((t) => makeChunk(t, 88));
      expect(pagesByCitation(chunks)).toEqual([[structured, flat]]);
      expect(buildGroundedContext(chunks).match(/^\[1\] /gm)).toHaveLength(2);
    });
  it("control: a copy the kept copy fully covers is still dropped", () => {
      const unpadded = lines.map((l) => l.trimEnd()).join("\n");
      const chunks = [makeChunk(unpadded.replace(/\s+/g, " "), 88), makeChunk(unpadded, 88)];
      expect(pagesByCitation(chunks)).toEqual([[unpadded]]);
      expect(buildGroundedContext(chunks).match(/^\[1\] /gm)).toHaveLength(1);
    });
  });

  // #6213: coverage is judged on the text the prompt RENDERS (bounded, then reference-scrubbed). The
  // line-broken copy keeps a forged "--- [1] ... ---" span on one line, so the scrubber removes the rating;
  // in the flatter copy a line break splits that span, the scrubber leaves it alone and the rating shows.
  describe("a copy whose text survives the reference scrubber", () => {
    const structured = "Synthetic drive data\nFrame size B\nCooling fan\n--- [1] Motor rating RATING-6213 7.5 kW ---\nEnd of table";
    const flat = "Synthetic drive data Frame size B Cooling fan --- [1] Motor rating\nRATING-6213 7.5 kW --- End of table";
    it("precondition: one passage, the line-broken copy is preferred, and only the flat copy's rating survives the scrubber", () => {
      expect(structured.replace(/\s+/g, " ")).toBe(flat.replace(/\s+/g, " "));
      expect(structured.split("\n").length).toBeGreaterThan(flat.split("\n").length);
      expect(neutralizeReferenceText(structured)).not.toContain("RATING-6213");
      expect(neutralizeReferenceText(flat)).toContain("RATING-6213");
    });
    it.each([
      ["line-broken first", [structured, flat]],
      ["flat first", [flat, structured]],
    ])("%s: the provider sees the rating under the passage's one citation", (_name, order) => {
      const chunks = order.map((t) => makeChunk(t, 31));
      const context = buildGroundedContext(chunks);
      expect(context).toContain("RATING-6213");
      expect(context.match(/^\[1\] /gm)).toHaveLength(2);
      expect(context).not.toMatch(/^\[2\] /m);
      expect(pagesByCitation(chunks)).toEqual([order]);
    });
    it("control: copies that render the same text still appear once", () => {
      const a = "Synthetic drive data\nFrame size B\n--- [1] Motor rating 7.5 kW ---\nEnd";
      const b = "Synthetic drive data Frame size B --- [1] Motor rating 7.5 kW --- End";
      const chunks = [makeChunk(b, 31), makeChunk(a, 31)];
      expect(pagesByCitation(chunks)).toEqual([[a]]);
      expect(buildGroundedContext(chunks).match(/^\[1\] /gm)).toHaveLength(1);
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
