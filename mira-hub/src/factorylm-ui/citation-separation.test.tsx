import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { attachCitationPunctuation, separateAdjacentCitations } from "../../../packages/factorylm-ui/src/answer-actions";
import { AnswerMarkdown } from "@/components/equipment/notebook-markdown";

describe("inline citation chip separation (#6404)", () => {
  const c2 = { citationId: "2", docId: "d1", sourceTitle: "PowerFlex 4M", page: 23, fileId: "f1", quote: null };
  const c3 = { citationId: "3", docId: "d1", sourceTitle: "PowerFlex 4M", page: 99, fileId: "f1", quote: null };
  const c8 = { citationId: "8", docId: "d1", sourceTitle: "PowerFlex 4M", page: 100, fileId: "f1", quote: null };

  it("renders adjacent [2][3][8] citations as three separate chips instead of running together as '238'", () => {
    const ids = new Set(["2", "3", "8"]);
    const prepared = separateAdjacentCitations(
      attachCitationPunctuation("Check RS-485 wiring [2][3][8].", ids),
      ids,
    );
    const html = renderToStaticMarkup(<AnswerMarkdown content={prepared} citations={[c2, c3, c8]} />);
    const plainText = html.replace(/<[^>]+>/g, "");

    expect(html).toContain('aria-label="Open citation 2: PowerFlex 4M, page 23"');
    expect(html).toContain('aria-label="Open citation 3: PowerFlex 4M, page 99"');
    expect(html).toContain('aria-label="Open citation 8: PowerFlex 4M, page 100"');
    expect(plainText).toContain("2 3 8");
    expect(plainText).not.toContain("238");
  });

  it("leaves unmatched brackets and inline code untouched", () => {
    const ids = new Set(["2", "3", "8"]);
    expect(separateAdjacentCitations("Unmatched [2][99] stays intact.", ids)).toBe("Unmatched [2][99] stays intact.");
    expect(separateAdjacentCitations("Code `arr[2][3]` stays literal.", ids)).toBe("Code `arr[2][3]` stays literal.");
    expect(separateAdjacentCitations("Already spaced [2] [3] stays single-spaced.", ids)).toBe("Already spaced [2] [3] stays single-spaced.");
  });
});
