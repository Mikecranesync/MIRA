/**
 * Automatic Shift Passdown (Slice 1) — unit tests for deterministic draft
 * assembly (AI-outage safe), page-open tracking, provenance separation, and
 * meaning-changing correction deltas.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildPassdownDraft,
  citedPageViewerHref,
  computeCorrectionDeltas,
  formatCitedPageLabel,
  parseOpenedPdfHref,
  recordPageOpened,
} from "./passdown-draft";
import { PassdownDraftSheet } from "./PassdownDraftSheet";

describe("Automatic Shift Passdown — deterministic draft & provenance", () => {
  it("parses same-origin /v3/source/ and /files/#page= PDF links", () => {
    expect(parseOpenedPdfHref("/v3/source/?file=file-gs10&page=139")).toEqual({
      fileId: "file-gs10",
      page: 139,
    });
    expect(parseOpenedPdfHref("/api/namespace/node/n1/files/file-m820#page=19")).toEqual({
      fileId: "file-m820",
      page: 19,
    });
    expect(parseOpenedPdfHref("https://example.com/no-page")).toBeNull();
    expect(citedPageViewerHref("file-gs10", 139)).toBe("/v3/source/?file=file-gs10&page=139");
  });

  it("records opened OEM pages without duplicates and preserves newest timestamp", () => {
    const first = recordPageOpened([], {
      fileId: "file-1",
      page: 19,
      filename: "Micro820.pdf",
      printedLabel: "19",
      openedAt: "2026-12-05T10:00:00Z",
    });
    const second = recordPageOpened(first, {
      fileId: "file-1",
      page: 19,
      filename: "Micro820.pdf",
      printedLabel: "19",
      openedAt: "2026-12-05T10:05:00Z",
    });
    expect(second).toHaveLength(1);
    expect(second[0]!.openedAt).toBe("2026-12-05T10:05:00Z");
  });

  it("builds a pre-populated passdown draft during an AI outage (sourceTurnId: null) and keeps page-open distinct from verification", () => {
    const draft = buildPassdownDraft({
      machineName: "CV-101 conveyor drive",
      openedPages: [
        {
          fileId: "file-gs10",
          page: 139,
          filename: "GS10-User-Manual-RevC.pdf",
          printedLabel: "4-69",
          openedAt: "2026-12-05T10:01:00Z",
        },
      ],
      attachedPhotoIds: ["photo-1"],
      verificationNote: "No-load test ok; Shift 2 needs 10-min full-load check.",
      sourceTurnId: null,
    });

    expect(draft.recordMode).toBe("direct_passdown");
    expect(draft.sourceTurnId).toBeNull();
    expect(draft.symptom).toContain("CV-101");
    expect(draft.fix).toContain("4-69");
    expect(draft.fix).toContain("1 job photo");
    expect(draft.citedPages[0]!.provenance).toBe("page_opened");
    // Explicit verification note defaults to pending_verification, never auto-verified from page-open.
    expect(draft.verificationStatus).toBe("pending_verification");
    expect(draft.verificationNote).toContain("10-min full-load check");

    // Static render shows explicit provenance separation & zero hardcoded colors.
    const html = renderToStaticMarkup(
      <PassdownDraftSheet draft={draft} machineName="CV-101" onCancel={() => {}} onApprove={() => {}} />,
    );
    expect(html).toContain("does not verify completion");
    expect(html).toContain("GS10-User-Manual-RevC.pdf · p. 4-69");
    expect(html).toContain("Attached photos: 1");
    expect(html).toContain("Approve &amp; save passdown");
  });

  it("records only meaning-changing edits in computeCorrectionDeltas", () => {
    const draft = buildPassdownDraft({
      machineName: "CV-101",
      symptom: "Conveyor trips on start",
      openedPages: [],
      attachedPhotoIds: [],
      optionalAnswerSummary: "Replaced relay K2",
    });
    const deltas = computeCorrectionDeltas(draft, {
      symptom: "Conveyor trips on start",
      faultCode: "",
      fix: "Tightened K2 terminal screws; relay not replaced.",
      verificationStatus: "pending_verification",
      verificationNote: "Needs load check on Shift 2",
    });
    expect(deltas.map((d) => d.field)).toEqual(["fix", "verificationStatus", "verificationNote"]);
    expect(deltas[0]).toEqual({
      field: "fix",
      draftValue: "Replaced relay K2",
      approvedValue: "Tightened K2 terminal screws; relay not replaced.",
    });
  });

  it("normalizes OEM page chip labels without doubling 'p. p. 3' (Round 3 Check 8)", () => {
    expect(formatCitedPageLabel("p. 3", 3)).toBe("p. 3");
    expect(formatCitedPageLabel("Page 3", 3)).toBe("p. 3");
    expect(formatCitedPageLabel("1315", 3)).toBe("p. 1315");
    expect(formatCitedPageLabel(null, 3)).toBe("p. 3");

    const draft = buildPassdownDraft({
      machineName: "S7-1200",
      openedPages: [
        {
          fileId: "file-s7",
          page: 3,
          filename: "S7-1200-SM1232-CM1241-spec-excerpt.pdf",
          printedLabel: "p. 3",
          openedAt: "2026-12-05T13:55:00Z",
        },
      ],
      attachedPhotoIds: [],
    });
    const html = renderToStaticMarkup(
      <PassdownDraftSheet draft={draft} machineName="S7-1200" onCancel={() => {}} onApprove={() => {}} />,
    );
    expect(html).toContain("S7-1200-SM1232-CM1241-spec-excerpt.pdf · p. 3");
    expect(html).not.toContain("p. p.");
  });

  it("mounts PassdownDraftSheet and passdown-cited-viewer exactly once in hub-host.tsx (Round 3 Check 8)", () => {
    const src = readFileSync(join(__dirname, "hub-host.tsx"), "utf8");
    expect(src.match(/<PassdownDraftSheet\b/g)).toHaveLength(1);
    expect(src.match(/data-testid="passdown-cited-viewer"/g)).toHaveLength(1);
    expect(src).not.toContain("Page {passdownCitedViewer.printedLabel");
  });

  it("renders a sticky action footer in PassdownDraftSheet and scopes fl-inline-cite in shell.css", () => {
    const draft = buildPassdownDraft({
      machineName: "S7-1200",
      openedPages: [],
      attachedPhotoIds: [],
    });
    const html = renderToStaticMarkup(
      <PassdownDraftSheet draft={draft} machineName="S7-1200" onCancel={() => {}} onApprove={() => {}} />,
    );
    expect(html).toContain('data-testid="passdown-sticky-footer"');
    expect(html).toContain('aria-label="Close shift passdown"');

    const shellCss = readFileSync(join(__dirname, "../../../packages/factorylm-ui/src/shell.css"), "utf8");
    expect(shellCss).toContain('.fl-shell button[aria-label^="Open citation "]');
    expect(shellCss).toContain("min-block-size: 20px;");
    expect(shellCss).toContain("margin-inline: 3px;");
    expect(shellCss).toContain('.fl-shell button[aria-label^="Open citation "]::after');
    expect(shellCss).toContain("inset-block: -10px;");
    expect(shellCss).toContain(".fl-theme-toggle");

    const conversationCss = readFileSync(join(__dirname, "../../../packages/factorylm-ui/src/conversation.css"), "utf8");
    expect(conversationCss).toContain("border-inline-start-width: 4px;");
    expect(conversationCss).toContain("font-variant-numeric: tabular-nums;");
    expect(conversationCss).toContain("@keyframes flViewerSlideEnd");
    expect(conversationCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(conversationCss).toMatch(/\.fl-source-viewer\s*\{[^}]*isolation:\s*isolate/);
    expect(conversationCss).toMatch(/\.fl-source-viewer\s*\{[^}]*background:\s*var\(--fl-workspace-surface,\s*var\(--fl-surface\)\)/);
    expect(conversationCss.match(/@keyframes flViewerSlideEnd\s*\{[\s\S]*?\n\}/)?.[0] ?? "").not.toMatch(/opacity:\s*0/);
    expect(conversationCss.match(/@keyframes flViewerSlideUp\s*\{[\s\S]*?\n\}/)?.[0] ?? "").not.toMatch(/opacity:\s*0/);

    const hubHost = readFileSync(join(__dirname, "hub-host.tsx"), "utf8");
    expect(hubHost).toContain('data-testid="theme-toggle"');
    expect(hubHost).toContain("fl-workspace-theme");
  });
});
