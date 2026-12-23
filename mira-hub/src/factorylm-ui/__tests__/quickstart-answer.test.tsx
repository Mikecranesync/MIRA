/**
 * Frontend unit tests for /quickstart safe markdown rendering, XSS protection,
 * and full OEM manual title + page citation display.
 *
 * Run: cd mira-hub && ./node_modules/.bin/vitest run src/factorylm-ui/__tests__/quickstart-answer.test.tsx
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  QuickstartAnswer,
  displayCitationEdition,
  displayCitationPage,
  displayCitationTitle,
  safeExternalHref,
  type QuickstartCitation,
} from "../QuickstartAnswer";

const MAGNETEK_CITATION: QuickstartCitation = {
  index: 1,
  title: "Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual",
  url: "https://cdn.magnetek.example/impulse-g-vg-series-4-manual.pdf",
  page: 354,
  edition: { publication: "144-42000", revision: "Rev. F" },
  verified: true,
};

const INTERNAL_CITATION: QuickstartCitation = {
  index: 2,
  title: "PowerFlex 525 Adjustable Frequency AC Drive User Manual",
  url: "gdrive://powerflex-525-520-um001.pdf",
  page: 142,
  pageLabel: "5-18",
  verified: true,
};

describe("QuickstartAnswer — Markdown rendering", () => {
  it("renders **bold**, *italic*, bullet lists, headings, inline code, and soft breaks without raw asterisks", () => {
    const md = [
      "## Most likely cause",
      "",
      "**BE1 (Brake Release Encoder Feedback Fault)** occurs when encoder pulses exceed `C08-05` during *BE1 detection time* (`C08-04`) [1].",
      "",
      "- Verify **motor and drive torque capacity** for the hoist load [1]",
      "- Inspect encoder coupling and cable shielding",
      "",
      "Line one\nLine two",
    ].join("\n");

    const html = renderToStaticMarkup(
      <QuickstartAnswer answer={md} citations={[MAGNETEK_CITATION]} provider="groq" />,
    );

    // Bold & italic rendered semantically — zero literal **bold** asterisks
    expect(html).toContain("<strong");
    expect(html).toContain("BE1 (Brake Release Encoder Feedback Fault)</strong>");
    expect(html).toContain("motor and drive torque capacity</strong>");
    expect(html).toContain("<em");
    expect(html).toContain("BE1 detection time</em>");
    expect(html).not.toContain("**BE1");
    expect(html).not.toContain("**motor");

    // Lists, headings, inline code, soft line breaks
    expect(html).toContain("<h3");
    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain("<code");
    expect(html).toContain("C08-05");
    expect(html).toContain("<br");
    expect(html).toContain("Answered by groq");
  });

  it("renders GFM tables and fenced code blocks cleanly", () => {
    const md = [
      "| Parameter | Meaning |",
      "|---|---|",
      "| `C08-04` | BE1 detection time [1] |",
      "",
      "```text",
      "U01-10 = Brake answerback input status",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      <QuickstartAnswer answer={md} citations={[MAGNETEK_CITATION]} provider="cerebras" />,
    );

    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain("C08-04");
    expect(html).toContain("<pre");
    expect(html).toContain("U01-10 = Brake answerback input status");
  });
});

describe("QuickstartAnswer — XSS & egress sanitization", () => {
  it("escapes raw HTML tags (<script>, <img onerror>, <svg onload>) and never executes them", () => {
    const hostile = [
      "<script>alert('xss')</script>",
      "<img src=x onerror=alert(1)>",
      "<svg onload=alert(2)>",
      "Safe **bold** guidance after hostile text.",
    ].join("\n\n");

    const html = renderToStaticMarkup(
      <QuickstartAnswer answer={hostile} citations={[]} provider="groq" />,
    );

    expect(html).not.toMatch(/<(?:script|img|svg)\b/i);
    expect(html).not.toMatch(/<[a-z][^>]*\bon(?:error|load)\s*=/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;svg onload=alert(2)&gt;");
    expect(html).toContain("<strong");
    expect(html).toContain("bold</strong>");
  });

  it("neuters javascript:, data:, and vbscript: links and strips markdown <img> beacons", () => {
    const hostile = [
      "[click-js](javascript:alert(1))",
      "[click-data](data:text/html,<script>alert(1)</script>)",
      "[click-vbs](vbscript:msgbox(1))",
      "[safe](https://factorylm.com/docs)",
      "![tracker](https://evil.example/pixel.png)",
    ].join(" ");

    const html = renderToStaticMarkup(
      <QuickstartAnswer answer={hostile} citations={[]} provider="groq" />,
    );

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("vbscript:");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("evil.example");
    expect(html).toContain("[image: tracker]");
    expect(html).toContain('href="https://factorylm.com/docs"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("safeExternalHref permits only http(s) and mailto", () => {
    expect(safeExternalHref("https://example.com/manual.pdf")).toBe("https://example.com/manual.pdf");
    expect(safeExternalHref("http://example.com")).toBe("http://example.com");
    expect(safeExternalHref("mailto:support@factorylm.com")).toBe("mailto:support@factorylm.com");
    expect(safeExternalHref("javascript:alert(1)")).toBeNull();
    expect(safeExternalHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeExternalHref("gdrive://drives-g-vg-4-manual.pdf")).toBeNull();
  });
});

describe("QuickstartAnswer — Full OEM manual title & page citation display", () => {
  it("displays full OEM manual title alongside edition and page in both inline pills and source footnotes", () => {
    const html = renderToStaticMarkup(
      <QuickstartAnswer
        answer="Check brake release encoder feedback [1] and confirm wiring [2]. Unmatched [9] stays plain."
        citations={[MAGNETEK_CITATION, INTERNAL_CITATION]}
        provider="groq"
      />,
    );

    // Inline citation pills carry full manual title + page in accessible labels/titles
    expect(html).toContain('data-testid="quickstart-citation-pill-1"');
    expect(html).toContain('href="#quickstart-source-1"');
    expect(html).toContain(
      'aria-label="Source 1: Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual, p.354"',
    );
    expect(html).toContain('data-testid="quickstart-citation-pill-2"');
    expect(html).toContain(
      'aria-label="Source 2: PowerFlex 525 Adjustable Frequency AC Drive User Manual, p.5-18 (PDF p.142)"',
    );
    // Unmatched [9] never becomes a pill
    expect(html).toContain("Unmatched [9] stays plain.");
    expect(html).not.toContain("quickstart-citation-pill-9");

    // Source footnotes display full OEM manual title + edition + page
    expect(html).toContain('id="quickstart-source-1"');
    expect(html).toContain("Magnetek IMPULSE G+/VG+ Series 4 Instruction Manual");
    expect(html).toContain("144-42000 (Rev. F)");
    expect(html).toContain("p.354");
    expect(html).toContain('href="https://cdn.magnetek.example/impulse-g-vg-series-4-manual.pdf"');

    // Internal gdrive:// citation renders title as plain text (no dead anchor), still with full title + page
    expect(html).toContain("PowerFlex 525 Adjustable Frequency AC Drive User Manual");
    expect(html).toContain("p.5-18 (PDF p.142)");
    expect(html).not.toContain('href="gdrive://');
  });

  it("never renders an orphaned page number without a manual title when citation.title is empty or a raw URL", () => {
    const bareUrlCite: QuickstartCitation = {
      index: 1,
      title: "",
      url: "gdrive://drives-g-vg-4-manual.pdf",
      page: 354,
    };
    const completelyBlankCite: QuickstartCitation = {
      index: 2,
      title: "   ",
      url: null,
      page: 12,
    };

    expect(displayCitationTitle(bareUrlCite)).toBe("drives g vg 4 manual");
    expect(displayCitationTitle(completelyBlankCite)).toBe("OEM Manual");
    expect(displayCitationEdition({ publication: "520-UM001", revision: "" })).toBe("520-UM001");
    expect(displayCitationPage({ page: 354, pageLabel: "354" })).toBe("p.354");

    const html = renderToStaticMarkup(
      <QuickstartAnswer
        answer="Fault details [1] and additional notes [2]."
        citations={[bareUrlCite, completelyBlankCite]}
        provider="groq"
      />,
    );

    expect(html).toContain("drives g vg 4 manual");
    expect(html).toContain("p.354");
    expect(html).toContain("OEM Manual");
    expect(html).toContain("p.12");
  });
});
