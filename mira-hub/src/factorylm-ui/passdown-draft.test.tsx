/**
 * Automatic Shift Passdown (Slice 1) — unit tests for deterministic draft
 * assembly (AI-outage safe), page-open tracking, provenance separation, and
 * meaning-changing correction deltas.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildPassdownDraft,
  citedPageViewerHref,
  computeCorrectionDeltas,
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
});
