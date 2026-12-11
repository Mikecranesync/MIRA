import { describe, expect, it, vi } from "vitest";
import { ANSWER_LANGUAGE_RULE, ENGLISH_ANSWER_RULE, withAnswerLanguage } from "@/capabilities/answer-language";
import { expectedScripts } from "@/capabilities/answer-hygiene";

describe("withAnswerLanguage", () => {
  it("appends the one language rule and keeps citations/identifiers verbatim", () => {
    const out = withAnswerLanguage("SYS");
    expect(out.startsWith("SYS\n\n")).toBe(true);
    expect(out).toContain(ANSWER_LANGUAGE_RULE);
    expect(ANSWER_LANGUAGE_RULE).toMatch(/\[n\] citations exactly as written/);
  });

  it("states English outright for an English question (panel #5956: G120 answered in Spanish 3/3)", () => {
    const out = withAnswerLanguage("SYS", "What does Siemens G120 fault F30011 mean?");
    expect(out).toBe(`SYS\n\n${ANSWER_LANGUAGE_RULE} ${ENGLISH_ANSWER_RULE}`);
  });

  it("leaves the rule unchanged for a non-English, empty or absent question", () => {
    const plain = `SYS\n\n${ANSWER_LANGUAGE_RULE}`;
    expect(withAnswerLanguage("SYS", "¿Qué significa el fallo F30011 del variador?")).toBe(plain);
    expect(withAnswerLanguage("SYS", "   ")).toBe(plain);
    expect(withAnswerLanguage("SYS")).toBe(plain);
  });
  // Native review 2 F7: an identifier-only follow-up ("F081?") has no language of its own and keeps the
  // thread's. The prompt must not tell the model "answer in English" while the output check expects
  // Japanese: both read the thread through the same rule.
  describe("an identifier-only follow-up keeps the thread's language", () => {
    const plain = `SYS\n\n${ANSWER_LANGUAGE_RULE}`;
    const english = `SYS\n\n${ANSWER_LANGUAGE_RULE} ${ENGLISH_ANSWER_RULE}`;
    it.each([
      ["Japanese", ["F081 の意味は何ですか？"]],
      ["Russian", ["Что означает F081?"]],
      ["Spanish", ["¿Qué significa el fallo F081 del variador?"]],
    ])("after a %s thread, \"F081?\" is not called English", (_name, prior) => {
      expect(withAnswerLanguage("SYS", "F081?", prior)).toBe(plain);
    });
    it("agrees with the output check: no English rule exactly when the check expects another script", () => {
      const prior = ["F081 の意味は何ですか？"];
      expect(expectedScripts({ question: "F081?", priorUserTurns: prior }).size).toBeGreaterThan(0);
      expect(withAnswerLanguage("SYS", "F081?", prior)).toBe(plain);
      expect(expectedScripts({ question: "What does F081 mean?", priorUserTurns: prior }).size).toBe(0);
      expect(withAnswerLanguage("SYS", "What does F081 mean?", prior)).toBe(english);
    });
    it.each([
      ["a clear English turn after a Japanese thread", "What does F081 mean?", ["F081 の意味は何ですか？"]],
      ["an identifier-only turn after an English thread", "F081?", ["What does F080 mean?"]],
      ["an identifier-only turn with no thread", "F081?", []],
    ])("control: %s is still called English", (_name, q, prior) => {
      expect(withAnswerLanguage("SYS", q, prior)).toBe(english);
    });
  });
});

import { englishSearchQuery, looksNonEnglish } from "@/capabilities/answer-language";

describe("englishSearchQuery (non-English questions search the English corpus in English)", () => {
  it("detects Spanish, French and German maintenance questions but not English ones", () => {
    expect(looksNonEnglish("¿Qué registro Modbus del GS10 contiene el código de falla?")).toBe(true);
    expect(looksNonEnglish("comment réinitialiser le défaut du variateur")).toBe(true);
    expect(looksNonEnglish("wie ist der Fehlercode und die Ursache")).toBe(true);
    expect(looksNonEnglish("What does fault F004 mean on a PowerFlex 525")).toBe(false);
    expect(looksNonEnglish("de-energize the drive and check the DC bus")).toBe(false);
  });

  it("translates only when the question is not English, and falls back on failure", async () => {
    const translate = vi.fn(async () => "Which GS10 Modbus register holds the fault code?");
    expect(await englishSearchQuery("¿Qué registro del GS10 tiene la falla?", translate)).toBe(
      "Which GS10 Modbus register holds the fault code?",
    );
    expect(await englishSearchQuery("What does F004 mean", translate)).toBe("What does F004 mean");
    expect(translate).toHaveBeenCalledTimes(1);
    const broken = vi.fn(async () => {
      throw new Error("provider down");
    });
    expect(await englishSearchQuery("¿Qué registro?", broken)).toBe("¿Qué registro?");
    expect(await englishSearchQuery("¿Qué registro?", vi.fn(async () => null))).toBe("¿Qué registro?");
  });
});
