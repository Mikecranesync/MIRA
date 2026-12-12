// #6030 native review 3 (verdict 7241549271): regression tests written red before each fix.
import { afterEach, describe, expect, it, vi } from "vitest";

const verifierSpy = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("@/capabilities/claim-verifier", async (orig) => {
  const actual = await orig<typeof import("@/capabilities/claim-verifier")>();
  return {
    ...actual,
    verifyAnswer: (...args: Parameters<typeof actual.verifyAnswer>) => {
      verifierSpy.calls.push(args[0]);
      return actual.verifyAnswer(...args);
    },
  };
});

import { extractPageReferences } from "@/capabilities/referenced-pages";
import { checkAnswerHygiene } from "@/capabilities/answer-hygiene";
import { shadowVerifyCitedTurnResult } from "@/capabilities/claim-verifier-shadow";

const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const row = (code: string, text: string) => `| ${code} | ${pad(text, 70)} |`;

describe("F3 MEDIUM: a Unicode-dash compound page label is read whole or not at all", () => {
  it.each(["See page 12–34.", "See page 12‑34.", "See page 12−34.", "See pages 3 and 12–34."])("%s never yields page 12", (s) => {
    expect(extractPageReferences(s).labels).not.toContain("12");
  });
  it("control: a standalone page and an ASCII chapter label still resolve", () => {
    expect(extractPageReferences("See page 12.").labels).toEqual(["12"]);
    expect(extractPageReferences("See page 12-34.").labels).toEqual(["12-34"]);
  });
});

describe("F15 MEDIUM: a manual's Correction heading is not drafting residue", () => {
  it("passes a cited corrective-action answer headed Correction:", () => {
    expect(checkAnswerHygiene("**Correction:** Inspect the disconnected cable for wear [1].", { question: "How do I fix F081?" })).toEqual({ ok: true });
    expect(checkAnswerHygiene("Correction: replace the fan [2].", { question: "How do I fix F082?" })).toEqual({ ok: true });
  });
  it("control: a self-edit is still withheld", () => {
    for (const t of [
      "Correction: I made a mistake above. The value is 5 A.",
      "**Correction:** I was wrong earlier, the value is 5 A [1].",
      "The limit is 5 A [1]. correction: the limit is 6 A [1].",
      "Let me correct that: the value is 5 A.",
      "Rewrite: the drive trips.",
    ]) {
      expect(checkAnswerHygiene(t, { question: "What is the limit?" }).ok).toBe(false);
    }
  });
});

describe("F1 LOW: the shadow verifier receives only the evidence the model was shown", () => {
  afterEach(() => {
    delete process.env.NOTEBOOK_CLAIM_VERIFIER;
    verifierSpy.calls.length = 0;
  });
  it("passes the line-broken copy once, never the flattened duplicate of the same passage", () => {
    const lines = ["## Limits", "| Code | Limit |", "| --- | --- |", row("F001", "Trip at 77 A on the output stage"), row("F081", "Trip after 5 s without the adapter")];
    const structured = lines.join("\n");
    const flat = structured.replace(/\n/g, " ");
    expect(structured.length).toBeLessThan(1200); // precondition: both copies are shown whole, no bound involved
    process.env.NOTEBOOK_CLAIM_VERIFIER = "shadow";
    const base = { sourceUrl: "https://m/a.pdf", sourcePage: 4, docId: "d1" };
    shadowVerifyCitedTurnResult({ question: "What is the F081 limit?", answer: "F081 trips after 5 s [1].", citationIds: ["1"], chunks: [{ ...base, content: flat }, { ...base, content: structured }] });
    expect(verifierSpy.calls).toHaveLength(1);
    const seen = JSON.stringify(verifierSpy.calls[0]);
    expect(seen).toContain(JSON.stringify(structured).slice(1, -1));
    expect(seen).not.toContain(JSON.stringify(flat).slice(1, -1));
  });
});
