/**
 * #6030 F1 — distinct passages on one page reach the model (buildGroundedContext / chunksToSources).
 *
 * Every passage's text is still bounded exactly as on main (1200 characters, then an ellipsis): these
 * tests are about WHICH passages are shown, never how much of one. Late table rows beyond 1200
 * characters are a separate, still-open limitation. Every excerpt is a SYNTHETIC regression input.
 */
import { describe, expect, it } from "vitest";
import { buildGroundedContext, chunksToSources, MAX_CONTENT_CHARS } from "../manual-rag";
import { modelVisibleText, neutralizeReferenceText, SHOWN_CHARS } from "@/capabilities/context-selection";
import { MODEL_VISIBLE_CHARS } from "@/capabilities/supporting-quote";
import { makeChunk } from "./test-fixtures";
import { citationSupportGaps, pagesByCitation, supportingQuote, withSupportingQuotes } from "@/capabilities/supporting-quote";
import { shadowVerifyCitedTurnResult } from "@/capabilities/claim-verifier-shadow";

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
      expect(pagesByCitation(chunks)).toEqual([[modelVisibleText(structured)]]);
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
      expect(pagesByCitation(chunks)).toEqual([shown.map(modelVisibleText)]);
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
      expect(pagesByCitation(chunks)).toEqual([[structured, flat].map(modelVisibleText)]);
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
      expect(pagesByCitation(chunks)).toEqual([order.map(modelVisibleText)]);
    });
    it("control: copies that render the same text still appear once", () => {
      const a = "Synthetic drive data\nFrame size B\n--- [1] Motor rating 7.5 kW ---\nEnd";
      const b = "Synthetic drive data Frame size B --- [1] Motor rating 7.5 kW --- End";
      const chunks = [makeChunk(b, 31), makeChunk(a, 31)];
      expect(pagesByCitation(chunks)).toEqual([[modelVisibleText(a)]]);
      expect(buildGroundedContext(chunks).match(/^\[1\] /gm)).toHaveLength(1);
    });
  });

  // #6213 R1 F1 (HIGH, safety): the evidence readers judge the text the model saw, not a copy's raw text.
  // Both copies hold a source tag with a voltage, which the prompt scrubs from both. The flatter copy is
  // kept because an unrelated span (RATING-6213) survives the scrubber only there; its raw text still
  // holds "24 V" on one line, and that must not let the answer's 24 V pass as supported.
  describe("a value the scrubber removed from a kept copy is not evidence", () => {
    const q = "What is the supply voltage?";
    const answer = "The supply is 24 V [1].";
    const pair = (tagA: string, tagB: string) => [
      `Synthetic drive data\nFrame size B\n--- [1] Motor rating RATING-6213 ---\n${tagA}\nEnd of table`,
      `Synthetic drive data Frame size B --- [1] Motor rating\nRATING-6213 --- ${tagB} End of table`,
    ];
    const [structured, flat] = pair("[Source: Voltage 24\nV]", "[Source: Voltage 24 V]");
    it("precondition: one passage, the flat copy's raw text holds 24 V, the scrubber removes it", () => {
      expect(structured.replace(/\s+/g, " ")).toBe(flat.replace(/\s+/g, " "));
      expect(flat).toContain("Voltage 24 V");
      expect(modelVisibleText(flat)).not.toMatch(/24\s*V/);
      expect(modelVisibleText(flat)).toContain("RATING-6213");
    });
    it.each([
      ["line-broken first", [structured, flat]],
      ["flat first", [flat, structured]],
    ])("%s: the extra copy reaches the prompt, the voltage does not, and the validators find no support", (_name, order) => {
      const chunks = order.map((t) => makeChunk(t, 31));
      const context = buildGroundedContext(chunks);
      expect(context).toContain("RATING-6213");
      expect(context).not.toMatch(/24\s*V/);
      expect(citationSupportGaps(answer, chunks, q)).toContainEqual({ citationId: "1", reason: "value" });
      const quote = supportingQuote(pagesByCitation(chunks)[0], answer, "1", q);
      expect(quote.quote).toBeNull();
      expect(quote.support).not.toBe("claim");
      expect(withSupportingQuotes([{ citationId: "1", quote: null }], chunks, answer, q).unsupportedValueCount).toBe(1);
    });
    it("the shadow claim verifier judges the same text", () => {
      process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
      try {
        const verdict = (texts: string[]) =>
          shadowVerifyCitedTurnResult({ question: q, answer, citationIds: ["1"], chunks: texts.map((t) => makeChunk(t, 31)) })?.record.verdict;
        const [plainA, plainB] = pair("Voltage 24 V", "Voltage 24 V");
        const [noneA, noneB] = pair("Voltage unlisted", "Voltage unlisted");
        expect(verdict([plainA, plainB])).not.toBe(verdict([noneA, noneB])); // precondition: the verifier tells them apart
        expect(verdict([structured, flat])).toBe(verdict([noneA, noneB]));
      } finally {
        delete process.env.NOTEBOOK_CLAIM_VERIFIER;
      }
    });
    it("control: a voltage the prompt does show is still evidence", () => {
      const [a, b] = pair("Voltage 24 V", "Voltage 24 V");
      const chunks = [makeChunk(a, 31), makeChunk(b, 31)];
      expect(buildGroundedContext(chunks)).toContain("Voltage 24 V");
      expect(citationSupportGaps(answer, chunks, q).filter((g) => g.reason === "value")).toEqual([]);
      expect(supportingQuote(pagesByCitation(chunks)[0], answer, "1", q).support).toBe("claim");
    });
  });

  // #6213 R1 F2: coverage respects whole tokens. The padded line-broken copy reaches an early literal
  // "[REF_DELIMITER] 24 VDC" but is cut before the passage's last line; the flat copy's forged header runs
  // to "end ---", so it renders only "[REF_DELIMITER] 24 V" — a distinct value, not a piece of "24 VDC".
  describe("a copy whose rendered text matches only part of a word", () => {
    const lines = ["--- [1] Synthetic supply table", "[REF_DELIMITER] 24 VDC control"];
    for (let n = 0; n < 20; n++) lines.push(`| A${100 + n} | synthetic unrelated filler ${n} |` + " ".repeat(40));
    lines.push("end ---", "24 V");
    const structured = lines.join("\n");
    const flat = structured.replace(/\s+/g, " ");
    it("precondition: the flat copy renders only the standalone value, inside the kept copy's 24 VDC", () => {
      expect(flat.length).toBeLessThan(1200);
      expect(structured.lastIndexOf("24 V")).toBeGreaterThan(1200);
      expect(modelVisibleText(flat).replace(/\s+/g, " ").trim()).toBe("[REF_DELIMITER] 24 V");
      expect(modelVisibleText(structured).replace(/\s+/g, " ")).toContain("[REF_DELIMITER] 24 VDC");
    });
    it.each([
      ["line-broken first", [structured, flat]],
      ["flat first", [flat, structured]],
    ])("%s: both 24 VDC and the standalone 24 V reach the prompt under one citation", (_name, order) => {
      const chunks = order.map((t) => makeChunk(t, 40));
      const context = buildGroundedContext(chunks);
      expect(context).toContain("24 VDC");
      expect(context).toMatch(/24 V(?![A-Za-z])/);
      expect(context.match(/^\[1\] /gm)).toHaveLength(2);
      expect(context).not.toMatch(/^\[2\] /m);
    });
    it("control: a copy the bound cuts inside a word is still covered by a copy that shows the whole word", () => {
      const words = Array.from({ length: 300 }, (_, i) => `token${i}`);
      const full = words.map((w, i) => (i % 10 === 9 ? `${w}\n` : `${w} `)).join("").trim();
      let extra = "";
      for (let k = 1; k < 12; k++) {
        const candidate = `${words[0]}${" ".repeat(k + 1)}${words.slice(1).join(" ")}`;
        if (/[a-z0-9]/.test(candidate[1199]) && /[a-z0-9]/.test(candidate[1200])) { extra = candidate; break; }
      }
      expect(extra).not.toBe(""); // precondition: the bound falls inside a word of the extra copy
      expect(modelVisibleText(full).replace(/\s+/g, " ")).toContain(modelVisibleText(extra).replace(/\s+/g, " "));
      const chunks = [makeChunk(extra, 41), makeChunk(full, 41)];
      expect(pagesByCitation(chunks)).toEqual([[modelVisibleText(full)]]);
      expect(buildGroundedContext(chunks).match(/^\[1\] /gm)).toHaveLength(1);
    });
  });

  // #6213 R2 F4 (HIGH, safety): a kept copy the bound cuts inside a value is not evidence for the fragment.
  // The padded flatter copy is kept for RATING-6213 (scrubbed from the line-broken copy) and its bound
  // falls inside "24 mm", so the prompt shows "24 m…". A 24 m claim must not pass; 24 mm still does.
  describe("a kept copy the bound cuts inside a value", () => {
    const q = "What is the guard spacing?";
    const wrong = "The guard spacing is 24 m [1].";
    const right = "The guard spacing is 24 mm [1].";
    const structured = "Synthetic guard data\nFrame size B\n--- [1] Motor rating RATING-6213 ---\nGuard spacing 24 mm\nEnd of table";
    const head = "Synthetic guard data Frame size B --- [1] Motor rating\nRATING-6213 --- ";
    const padded = (tail: string) => head + " ".repeat(1200 - 4 - head.length - "Guard spacing ".length) + tail;
    const cut = padded("Guard spacing 24 mm End of table");
    it("precondition: one passage, the bound falls inside mm, and the cut copy still shows RATING-6213", () => {
      expect(cut.replace(/\s+/g, " ")).toBe(structured.replace(/\s+/g, " "));
      expect(cut.slice(0, 1200).endsWith("24 m")).toBe(true);
      expect(cut[1200]).toBe("m");
      expect(modelVisibleText(cut)).toContain("RATING-6213");
      expect(modelVisibleText(structured)).not.toContain("RATING-6213");
    });
    it.each([
      ["line-broken first", [structured, cut]],
      ["cut first", [cut, structured]],
    ])("%s: the cut copy reaches the prompt, but its fragment is no proof of 24 m", (_name, order) => {
      const chunks = order.map((t) => makeChunk(t, 52));
      const context = buildGroundedContext(chunks);
      expect(context).toContain("RATING-6213");
      expect(context.match(/^\[1\] /gm)).toHaveLength(2);
      expect(citationSupportGaps(wrong, chunks, q)).toContainEqual({ citationId: "1", reason: "value" });
      const quote = supportingQuote(pagesByCitation(chunks)[0], wrong, "1", q);
      expect(quote.quote).toBeNull();
      expect(quote.support).not.toBe("claim");
      expect(withSupportingQuotes([{ citationId: "1", quote: null }], chunks, wrong, q).unsupportedValueCount).toBe(1);
    });
    it("control: the intact 24 mm is still supported", () => {
      const chunks = [makeChunk(structured, 52), makeChunk(cut, 52)];
      expect(citationSupportGaps(right, chunks, q).filter((g) => g.reason === "value")).toEqual([]);
      expect(supportingQuote(pagesByCitation(chunks)[0], right, "1", q).support).toBe("claim");
    });
    it("the shadow claim verifier judges the same text", () => {
      process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
      try {
        const verdict = (texts: string[]) =>
          shadowVerifyCitedTurnResult({ question: q, answer: wrong, citationIds: ["1"], chunks: texts.map((t) => makeChunk(t, 52)) })?.record.verdict;
        const shown = padded("Guard spacing 24 m");
        const none = padded("Guard spacing ");
        expect(shown.length).toBe(1200); // precondition: not cut, so 24 m is really shown
        expect(verdict([structured, shown])).not.toBe(verdict([structured, none])); // precondition: the verifier tells them apart
        expect(verdict([structured, cut])).toBe(verdict([structured, none]));
      } finally {
        delete process.env.NOTEBOOK_CLAIM_VERIFIER;
      }
    });
  });

  // #6213 R2 F5: coverage keeps the only copy where a number and its unit share a line. The padded
  // line-broken copy shows an early "24" / "psi" split across lines (or "24 psi/s") and is cut before the
  // standalone "24 psi"; the flat copy's forged header runs to "end ---", so it renders only that value.
  describe("a copy whose only value the kept copy splits or extends", () => {
    const q = "What is the relief setting?";
    const answer = "The relief is set to 24 psi [1].";
    const build = (early: string) => {
      const lines = ["--- [1] Synthetic pressure table", `[REF_DELIMITER] ${early} control`];
      for (let n = 0; n < 20; n++) lines.push(`| A${100 + n} | synthetic unrelated filler ${n} |` + " ".repeat(40));
      lines.push("end ---", "24 psi");
      const structured = lines.join("\n");
      return [structured, structured.replace(/\s+/g, " ")];
    };
    describe.each([["24\npsi"], ["24 psi/s"]])("early %j", (early) => {
      const [structured, flat] = build(early);
      it("precondition: the flat copy renders only the standalone value, inside the kept copy's rendered text", () => {
        expect(flat.length).toBeLessThan(1200);
        expect(structured.lastIndexOf("24 psi")).toBeGreaterThan(1200);
        expect(modelVisibleText(flat).replace(/\s+/g, " ").trim()).toBe("[REF_DELIMITER] 24 psi");
        expect(modelVisibleText(structured).replace(/\s+/g, " ")).toContain("[REF_DELIMITER] 24 psi");
      });
      it.each([
        ["line-broken first", [structured, flat]],
        ["flat first", [flat, structured]],
      ])("%s: the standalone 24 psi stays in the prompt under the one citation and is a claim quote", (_name, order) => {
        const chunks = order.map((t) => makeChunk(t, 53));
        const context = buildGroundedContext(chunks);
        expect(context).toMatch(/\[REF_DELIMITER\] 24 psi(?![\p{L}\d/])/u);
        expect(context.match(/^\[1\] /gm)).toHaveLength(2);
        expect(context).not.toMatch(/^\[2\] /m);
        expect(supportingQuote(pagesByCitation(chunks)[0], answer, "1", q).support).toBe("claim");
      });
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
