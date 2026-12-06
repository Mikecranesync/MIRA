/**
 * Automatic Shift Passdown (Slice 1) — pure deterministic draft builder,
 * opened-page tracker, and meaning-changing correction diff helper.
 *
 * Zero LLM calls: works identically during an AI outage.
 * Strict provenance separation:
 *   - `page_opened` establishes ONLY that the technician opened that OEM page.
 *   - `photo_attached` establishes that a photo was attached to this job.
 *   - `technician_input` is explicit verification status + note (never inferred).
 */

import type { FixCitedPage, FixDraftCorrection, FixEvidence, FixVerificationStatus } from "./evidence";

export interface OpenedPageEvent {
  fileId: string;
  page: number;
  docId?: string | null;
  filename?: string | null;
  printedLabel?: string | null;
  openedAt: string;
}

export interface PassdownDraftInput {
  machineName?: string | null;
  symptom?: string | null;
  faultCode?: string | null;
  openedPages: readonly OpenedPageEvent[];
  attachedPhotoIds: readonly string[];
  verificationStatus?: FixVerificationStatus;
  verificationNote?: string | null;
  optionalAnswerSummary?: string | null;
  sourceTurnId?: string | null;
}

export interface PassdownDraft {
  symptom: string;
  faultCode: string;
  fix: string;
  citedPages: FixCitedPage[];
  photoFileIds: string[];
  verificationStatus: FixVerificationStatus;
  verificationNote: string;
  sourceTurnId: string | null;
  recordMode: "direct_passdown" | "turn_linked";
}

export type EditablePassdown = Pick<PassdownDraft, "symptom" | "faultCode" | "fix" | "verificationStatus" | "verificationNote">;

export type PassdownApprovalPayload = {
  symptom: string;
  faultCode: string | null;
  fix: string;
  verificationStatus: FixVerificationStatus;
  verificationNote: string | null;
  draftCorrections: FixDraftCorrection[];
  evidence: FixEvidence;
  sourceTurnId: string | null;
  recordMode: PassdownDraft["recordMode"];
};

/** Convert exactly what the technician approved to the fixes API contract. */
export function preparePassdownApproval(draft: PassdownDraft, edits: EditablePassdown): PassdownApprovalPayload | null {
  const approved = {
    symptom: edits.symptom.trim(),
    faultCode: edits.faultCode.trim(),
    fix: edits.fix.trim(),
    verificationStatus: edits.verificationStatus,
    verificationNote: edits.verificationNote.trim(),
  };
  if (!approved.symptom || !approved.fix) return null;
  return {
    ...approved,
    faultCode: approved.faultCode || null,
    verificationNote: approved.verificationNote || null,
    draftCorrections: computeCorrectionDeltas(draft, approved),
    evidence: { citedPages: draft.citedPages, photoFileIds: draft.photoFileIds },
    sourceTurnId: draft.sourceTurnId,
    recordMode: draft.recordMode,
  };
}

/** Parse `/v3/source/?file=<fileId>&page=<page>` or `/api/.../files/<fileId>#page=<page>`. */
export function parseOpenedPdfHref(href: string | null | undefined): { fileId: string; page: number } | null {
  if (!href) return null;
  try {
    const u = new URL(href, "https://app.factorylm.com");
    const qFile = u.searchParams.get("file")?.trim();
    const qPage = Number(u.searchParams.get("page") ?? "0");
    if (qFile && Number.isInteger(qPage) && qPage >= 1) {
      return { fileId: qFile, page: qPage };
    }
    const m = u.pathname.match(/\/files\/([^/]+)\/?$/);
    const hashPage = Number((u.hash.match(/page=(\d+)/i) ?? [])[1] ?? "0");
    if (m && m[1] && Number.isInteger(hashPage) && hashPage >= 1) {
      return { fileId: decodeURIComponent(m[1]), page: hashPage };
    }
  } catch {
    return null;
  }
  return null;
}

/** Build the same-origin `/v3/source/` URL that opens the exact OEM PDF page. */
export function citedPageViewerHref(fileId: string, page: number): string {
  const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
  return `/v3/source/?file=${encodeURIComponent(fileId)}&page=${safePage}`;
}

/** Record an opened OEM page without duplicating `(fileId, page)`. Newest timestamp wins. */
export function recordPageOpened(
  current: readonly OpenedPageEvent[],
  next: OpenedPageEvent,
): OpenedPageEvent[] {
  const fileId = next.fileId.trim();
  if (!fileId || !Number.isInteger(next.page) || next.page < 1) return [...current];
  const filtered = current.filter((p) => !(p.fileId === fileId && p.page === next.page));
  return [...filtered, { ...next, fileId }].slice(-12);
}

/** Deterministic pre-populated draft for "Record what fixed it" — works in an AI outage. */
export function buildPassdownDraft(input: PassdownDraftInput): PassdownDraft {
  const citedPages: FixCitedPage[] = input.openedPages.slice(0, 12).map((p) => ({
    fileId: p.fileId,
    page: p.page,
    docId: p.docId ?? null,
    filename: p.filename ?? null,
    printedLabel: p.printedLabel ?? null,
    openedAt: p.openedAt,
    provenance: "page_opened",
  }));
  const photoFileIds = [...new Set(input.attachedPhotoIds.map((id) => id.trim()).filter(Boolean))].slice(0, 8);
  const symptom =
    input.symptom?.trim() ||
    (input.machineName?.trim() ? `Shift work on ${input.machineName.trim()}` : "Shift troubleshooting & repair");

  const draftLines: string[] = [];
  if (input.optionalAnswerSummary?.trim()) {
    draftLines.push(input.optionalAnswerSummary.trim().slice(0, 400));
  }
  if (citedPages.length > 0) {
    const refs = citedPages.map((p) => `${p.filename ?? "OEM manual"} ${formatCitedPageLabel(p.printedLabel, p.page)}`).join(", ");
    draftLines.push(`Referenced manual page(s): ${refs}.`);
  }
  if (photoFileIds.length > 0) {
    draftLines.push(`Attached ${photoFileIds.length} job photo${photoFileIds.length === 1 ? "" : "s"}.`);
  }
  const verificationNote = input.verificationNote?.trim() ?? "";
  const verificationStatus: FixVerificationStatus =
    input.verificationStatus ?? (verificationNote ? "pending_verification" : "unverified");

  const sourceTurnId = input.sourceTurnId?.trim() || null;
  return {
    symptom,
    faultCode: input.faultCode?.trim() ?? "",
    fix: draftLines.join(" ").trim(),
    citedPages,
    photoFileIds,
    verificationStatus,
    verificationNote,
    sourceTurnId,
    recordMode: sourceTurnId ? "turn_linked" : "direct_passdown",
  };
}

/** Record only meaning-changing edits between the pre-populated draft and what the tech approved. */
export function computeCorrectionDeltas(
  draft: EditablePassdown,
  approved: EditablePassdown,
): FixDraftCorrection[] {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const pairs: Array<[string, string, string]> = [
    ["symptom", draft.symptom, approved.symptom],
    ["faultCode", draft.faultCode, approved.faultCode],
    ["fix", draft.fix, approved.fix],
    ["verificationStatus", draft.verificationStatus, approved.verificationStatus],
    ["verificationNote", draft.verificationNote, approved.verificationNote],
  ];
  const out: FixDraftCorrection[] = [];
  for (const [field, before, after] of pairs) {
    if (norm(before) !== norm(after)) {
      out.push({ field, draftValue: before.trim(), approvedValue: after.trim() });
    }
  }
  return out;
}

/**
 * Format an OEM page chip label cleanly without doubling prefixes like
 * "p. p. 3" or "Page p. 3" when `printedLabel` already carries "p." / "Page".
 */
export function formatCitedPageLabel(printedLabel: string | null | undefined, page: number): string {
  const raw = printedLabel?.trim();
  if (!raw) return `p. ${page}`;
  const stripped = raw.replace(/^(?:pages?|pp?\.?)\s+/i, "").trim();
  return `p. ${stripped || page}`;
}
