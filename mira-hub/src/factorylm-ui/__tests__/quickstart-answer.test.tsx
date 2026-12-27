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
  isVerifiedPublicHttpsUrl,
  safeExternalHref,
  type QuickstartCitation,
} from "../QuickstartAnswer";

const MAGNETEK_CITATION: QuickstartCitation = {
  index: 1,
  title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual",
  url: "https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
  page: 206,
  edition: { publication: "144-23910", revision: "R8, Nov 2022" },
  verified: true,
};

const INTERNAL_CITATION: QuickstartCitation = {
  index: 2,
  title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)",
  url: "gdrive://drives-g-vg-4-manual.pdf",
  page: null,
  verified: false,
  unverifiedReason: "unresolved_source_locator",
};

describe("QuickstartAnswer — Markdown rendering", () => {
  it("renders **bold**, *italic*, bullet lists, headings, inline code, and soft breaks without raw asterisks", () => {
    const md = [
      "## Most likely cause",
      "",
      "**BE1 Rollback Detect (Torque Proving Fault)** occurs when encoder pulses exceed `C08-05` during *Rollback Timer* (`C08-04`) [1].",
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
    expect(html).toContain("BE1 Rollback Detect (Torque Proving Fault)</strong>");
    expect(html).toContain("motor and drive torque capacity</strong>");
    expect(html).toContain("<em");
    expect(html).toContain("Rollback Timer</em>");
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

  it("safeExternalHref and isVerifiedPublicHttpsUrl reject invalid, plaintext, credentialed, and private HTTP(S) URLs", () => {
    expect(safeExternalHref("https://example.com/manual.pdf")).toBe("https://example.com/manual.pdf");
    expect(safeExternalHref("http://example.com")).toBe("http://example.com");
    expect(safeExternalHref("mailto:support@factorylm.com")).toBe("mailto:support@factorylm.com");
    expect(safeExternalHref("javascript:alert(1)")).toBeNull();
    expect(safeExternalHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeExternalHref("gdrive://drives-g-vg-4-manual.pdf")).toBeNull();
    expect(safeExternalHref("https://")).toBeNull();
    expect(safeExternalHref("https://bad host/manual.pdf")).toBeNull();
    expect(safeExternalHref("https://127.0.0.1/manual.pdf")).toBeNull();
    expect(safeExternalHref("https://localhost/manual.pdf")).toBeNull();
    expect(safeExternalHref("https://user:pass@www.magnetekdrives.com/manual.pdf")).toBeNull();

    expect(
      isVerifiedPublicHttpsUrl(
        "https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      ),
    ).toBe(true);
    for (const bad of [
      "http://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://",
      "https://bad host/drives-g-vg-4-manual.pdf",
      "https://127.0.0.1/drives-g-vg-4-manual.pdf",
      "https://localhost/drives-g-vg-4-manual.pdf",
      "https://[::1]/drives-g-vg-4-manual.pdf",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/drives-g-vg-4-manual.pdf",
      "https://user:pass@www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://www.magnetekdrives.com:8443/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
      "https://intranet/drives-g-vg-4-manual.pdf",
      "gdrive://drives-g-vg-4-manual.pdf",
    ]) {
      expect(isVerifiedPublicHttpsUrl(bad)).toBe(false);
    }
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
      'aria-label="Source 1: Magnetek IMPULSE G+/VG+ Series 4 Technical Manual, p.206"',
    );
    expect(html).toContain('data-testid="quickstart-citation-pill-2"');
    expect(html).toContain(
      'aria-label="Source 2: Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022) (unverified source)"',
    );
    // Unmatched [9] never becomes a pill
    expect(html).toContain("Unmatched [9] stays plain.");
    expect(html).not.toContain("quickstart-citation-pill-9");

    // Source footnotes display full OEM manual title + exact edition + page
    expect(html).toContain('id="quickstart-source-1"');
    expect(html).toContain("Magnetek IMPULSE G+/VG+ Series 4 Technical Manual");
    expect(html).toContain("144-23910 (R8, Nov 2022)");
    expect(html).toContain("p.206");
    expect(html).toContain('href="https://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf"');
    expect(html).not.toContain('data-testid="quickstart-citation-unverified-1"');

    // Unresolved gdrive:// citation renders plain text (no dead anchor) + explicit "Unverified source" badge
    expect(html).toContain("Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)");
    expect(html).toContain('data-testid="quickstart-citation-unverified-2"');
    expect(html).toContain("Unverified source");
    expect(html).not.toContain('href="gdrive://');
  });

  it("renders invalid/plaintext/loopback HTTP citation URLs as plain text with explicit Unverified source badges", () => {
    const invalidCitations: QuickstartCitation[] = [
      {
        index: 1,
        title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)",
        url: "http://www.magnetekdrives.com/wp-content/uploads/sites/7/drives-g-vg-4-manual.pdf",
        page: 206,
        verified: true,
      },
      {
        index: 2,
        title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)",
        url: "https://127.0.0.1/drives-g-vg-4-manual.pdf",
        page: 206,
        verified: true,
      },
      {
        index: 3,
        title: "Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022)",
        url: "https://",
        page: 206,
        verified: true,
      },
    ];

    const html = renderToStaticMarkup(
      <QuickstartAnswer
        answer="BE1 fault details [1] [2] [3]."
        citations={invalidCitations}
        provider="groq"
      />,
    );

    for (const i of [1, 2, 3]) {
      expect(html).toContain(`data-testid="quickstart-citation-unverified-${i}"`);
      expect(html).toContain(`aria-label="Source ${i}: Magnetek IMPULSE G+/VG+ Series 4 Technical Manual (144-23910 R8, Nov 2022), p.206 (unverified source)"`);
    }
    expect(html).not.toContain('href="http://');
    expect(html).not.toContain('href="https://127.0.0.1');
    expect(html).not.toContain('href="https://"');
  });

  it("never renders an orphaned page number without a manual title when citation.title is empty or a raw URL", () => {
    const bareUrlCite: QuickstartCitation = {
      index: 1,
      title: "",
      url: "gdrive://drives-g-vg-4-manual.pdf",
      page: 206,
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
    expect(displayCitationPage({ page: 206, pageLabel: "206" })).toBe("p.206");

    const html = renderToStaticMarkup(
      <QuickstartAnswer
        answer="Fault details [1] and additional notes [2]."
        citations={[bareUrlCite, completelyBlankCite]}
        provider="groq"
      />,
    );

    expect(html).toContain("drives g vg 4 manual");
    expect(html).toContain("p.206");
    expect(html).toContain("OEM Manual");
    expect(html).toContain("p.12");
    expect(html).toContain('data-testid="quickstart-citation-unverified-1"');
    expect(html).toContain('data-testid="quickstart-citation-unverified-2"');
    expect(html).not.toContain('href="gdrive://');
  });
});
