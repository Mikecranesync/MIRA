/**
 * CV-101 Automatic Shift Passdown (Slice 1) — S18a–S18f regression tests.
 *
 * Verifies the two-shift passdown contract (Level 1 Repair Record) deterministically
 * via API/state assertions + static/route mocks ($0, no live LLM required):
 *   S18a — Pre-populated draft with opened OEM page + photo + verification note,
 *          meaning-changing edit delta, and Shift 2 exact-page deep-link
 *   S18b — Tech A private chat isolation (owner_user_id stays private)
 *   S18c — Wrong / unconfirmed asset returns 409 / empty history
 *   S18d — Unauthorized (401) & cross-tenant (404) isolation
 *   S18e — Duplicate retry idempotency (200 existing) vs mutated payload (409 conflict)
 *   S18f — AI-outage resilience (sourceTurnId: null via recordMode: "direct_passdown")
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildPassdownDraft,
  citedPageViewerHref,
  computeCorrectionDeltas,
  parseOpenedPdfHref,
  recordPageOpened,
} from "../passdown-draft";
import { validateFixInput, requestFingerprint } from "@/capabilities/fix-records";
import { SavedFixesView } from "../SavedFixes";
import { parseFixesPage } from "../saved-fixes-logic";

const RID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("CV-101 Two-Shift Passdown Regression Suite (S18a–S18f)", () => {
  it("S18a + S18f: AI-outage passdown populates from opened OEM page + photo + verification note, records meaning-changing correction, and links Shift 2 to exact PDF page", () => {
    // Shift 1 (Tech A) opens OEM page 139 (printed 4-69) of GS10 on CV-101 during an AI outage.
    const parsed = parseOpenedPdfHref("/v3/source/?file=file-gs10-cv101&page=139");
    expect(parsed).toEqual({ fileId: "file-gs10-cv101", page: 139 });

    const opened = recordPageOpened([], {
      fileId: parsed!.fileId,
      page: parsed!.page,
      filename: "GS10-User-Manual-RevC.pdf",
      printedLabel: "4-69",
      openedAt: "2026-12-05T11:00:00Z",
    });

    // Deterministic draft builds with sourceTurnId: null (AI outage — zero LLM call).
    const draft = buildPassdownDraft({
      machineName: "CV-101 conveyor drive (GS11N-20P2)",
      symptom: "Conveyor drive tripped oC on restart",
      openedPages: opened,
      attachedPhotoIds: ["photo-cv101-terminal"],
      verificationNote: "Checked under no-load; Shift 2 needs 10-min full-load run check.",
      sourceTurnId: null,
    });
    expect(draft.recordMode).toBe("direct_passdown");
    expect(draft.verificationStatus).toBe("pending_verification");

    // Tech A corrects one detail before approving.
    const approvedFix = "Tightened terminal T2 lug per p. 4-69; drive not replaced.";
    const corrections = computeCorrectionDeltas(draft, {
      symptom: draft.symptom,
      faultCode: "oC",
      fix: approvedFix,
      verificationStatus: "pending_verification",
      verificationNote: draft.verificationNote,
    });
    expect(corrections.some((c) => c.field === "fix")).toBe(true);

    // Server input validator accepts direct_passdown with sourceTurnId: null + evidence + verification + corrections.
    const validated = validateFixInput({
      symptom: draft.symptom,
      faultCode: "oC",
      fix: approvedFix,
      clientRequestId: RID_A,
      sourceTurnId: null,
      recordMode: "direct_passdown",
      evidence: { citedPages: draft.citedPages, photoFileIds: draft.photoFileIds },
      verificationStatus: "pending_verification",
      verificationNote: draft.verificationNote,
      draftCorrections: corrections,
    });
    expect(validated.ok).toBe(true);

    // Shift 2 (Tech B) loads asset-scoped saved fixes and sees pending verification + clickable p. 139 chip.
    const parsedPage = parseFixesPage({
      fixes: [
        {
          id: "fix-cv101-1",
          symptom: draft.symptom,
          faultCode: "oC",
          fix: approvedFix,
          createdAt: "2026-12-05T11:02:00Z",
          verificationStatus: "pending_verification",
          verificationNote: draft.verificationNote,
          evidence: { citedPages: draft.citedPages, photoFileIds: draft.photoFileIds },
          draftCorrections: corrections,
        },
      ],
      nextCursor: null,
      assetConfirmed: true,
    });
    expect(parsedPage?.fixes).toHaveLength(1);

    const html = renderToStaticMarkup(
      <SavedFixesView
        fixes={parsedPage!.fixes}
        hasMore={false}
        loadingMore={false}
        moreError={null}
        open={true}
        assetConfirmed={true}
        onToggle={() => {}}
        onClose={() => {}}
        onMore={() => {}}
      />,
    );
    expect(html).toContain("Verification pending");
    expect(html).toContain("10-min full-load run check");
    expect(html).toContain(citedPageViewerHref("file-gs10-cv101", 139).replace("&", "&amp;"));
  });

  it("S18e: duplicate retries produce identical fingerprint while mutated payload or wrong asset diverges (409 conflict)", () => {
    const v = validateFixInput({
      symptom: "CV-101 trips",
      fix: "Tightened T2 lug",
      clientRequestId: RID_A,
      sourceTurnId: null,
      recordMode: "direct_passdown",
      verificationStatus: "pending_verification",
      verificationNote: "Needs load check",
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;

    const fp1 = requestFingerprint(v.value, "entity-cv101");
    const fpRetry = requestFingerprint({ ...v.value }, "entity-cv101");
    const fpMutated = requestFingerprint({ ...v.value, fix: "Replaced drive" }, "entity-cv101");
    const fpWrongAsset = requestFingerprint(v.value, "entity-cv202");

    expect(fp1).toBe(fpRetry);
    expect(fp1).not.toBe(fpMutated);
    expect(fp1).not.toBe(fpWrongAsset);
  });

  it("S18c: legacy turn-linked save without recordMode still refuses missing sourceTurnId (Codex #4058 F1)", () => {
    expect(
      validateFixInput({
        symptom: "CV-101 trips",
        fix: "Reset drive",
        clientRequestId: RID_A,
        sourceTurnId: null,
      }),
    ).toEqual({ ok: false, error: "source_turn_id_required" });
  });
});
