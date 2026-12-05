"use client";
/**
 * Automatic Shift Passdown (Slice 1) — pre-populated, deterministic shift
 * passdown & fix-approval sheet.
 *
 * Replaces the blank `window.prompt` in hub-host.tsx while keeping zero LLM
 * dependency (works identically during an AI outage). Every pre-filled fact
 * displays its provenance explicitly:
 *   - Opened OEM pages -> "Opened in viewer (not verification)"
 *   - Attached photos  -> "Attached photo"
 *   - Verification     -> explicit technician input
 *
 * Uses shared --fl-* tokens only (no hardcoded hex/rgb colors).
 */
import { useState, type CSSProperties, type FormEvent } from "react";
import type { FixDraftCorrection, FixVerificationStatus } from "@/capabilities/fix-records";
import { computeCorrectionDeltas, formatCitedPageLabel, type PassdownDraft } from "./passdown-draft";
import { useMenuItem } from "./notebook-actions-menu";

const PASSDOWN_MENU_ITEM = {
  id: "record-shift-passdown",
  label: "Record shift passdown",
  description: "Approve what fixed it for next shift (works even if AI is offline)",
} as const;

/** Child mounted inside <NotebookActionsMenuProvider> so direct passdown works even during an AI outage. */
export function PassdownMenuAction({ enabled, onOpen }: { enabled: boolean; onOpen: () => void }) {
  useMenuItem(enabled ? PASSDOWN_MENU_ITEM : null, onOpen);
  return null;
}

const SHEET_STYLE: CSSProperties = {
  position: "fixed",
  inset: "auto 0 0 0",
  maxHeight: "88dvh",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  zIndex: 70,
  background: "var(--fl-workspace-surface)",
  color: "var(--fl-workspace-ink)",
  borderTop: "1px solid var(--fl-workspace-line-strong)",
  borderTopLeftRadius: "var(--fl-workspace-radius-card)",
  borderTopRightRadius: "var(--fl-workspace-radius-card)",
  boxShadow: "var(--fl-workspace-shadow-pop)",
  fontFamily: "var(--fl-workspace-font)",
};

const SHEET_HEADER_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: 12,
  flex: "0 0 auto",
  padding: "16px 20px 12px",
  borderBottom: "1px solid var(--fl-workspace-line)",
};

const SHEET_FORM_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: "1 1 auto",
  minHeight: 0,
  overflow: "hidden",
};

const SHEET_BODY_STYLE: CSSProperties = {
  flex: "1 1 auto",
  overflowY: "auto",
  padding: "12px 20px 16px",
};

const SHEET_FOOTER_STYLE: CSSProperties = {
  flex: "0 0 auto",
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "12px 20px",
  borderTop: "1px solid var(--fl-workspace-line)",
  background: "var(--fl-workspace-surface)",
};

const LABEL_STYLE: CSSProperties = {
  display: "block",
  fontSize: "var(--fl-workspace-fs-sm)",
  fontWeight: 600,
  color: "var(--fl-workspace-muted)",
  marginTop: 12,
  marginBottom: 4,
};

const INPUT_STYLE: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "10px 12px",
  borderRadius: "var(--fl-workspace-radius)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-bg)",
  color: "var(--fl-workspace-ink)",
  fontFamily: "var(--fl-workspace-font)",
  fontSize: "var(--fl-workspace-fs-body)",
};

const BUTTON_STYLE: CSSProperties = {
  minHeight: 44,
  padding: "8px 16px",
  borderRadius: "var(--fl-workspace-radius)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-surface)",
  color: "var(--fl-workspace-ink)",
  fontWeight: 600,
  cursor: "pointer",
};

const PRIMARY_BUTTON_STYLE: CSSProperties = {
  ...BUTTON_STYLE,
  borderColor: "var(--fl-workspace-accent)",
  background: "var(--fl-workspace-accent)",
  color: "var(--fl-workspace-surface)",
};

const CHIP_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 10px",
  borderRadius: "var(--fl-workspace-radius-pill)",
  border: "1px solid var(--fl-workspace-line-strong)",
  background: "var(--fl-workspace-bg)",
  color: "var(--fl-workspace-ink)",
  fontSize: "var(--fl-workspace-fs-sm)",
  marginRight: 6,
  marginBottom: 6,
};

export interface PassdownApprovalPayload {
  symptom: string;
  faultCode: string | null;
  fix: string;
  verificationStatus: FixVerificationStatus;
  verificationNote: string | null;
  draftCorrections: FixDraftCorrection[];
  evidence: {
    citedPages: PassdownDraft["citedPages"];
    photoFileIds: string[];
  };
  sourceTurnId: string | null;
  recordMode: PassdownDraft["recordMode"];
}

export interface PassdownDraftSheetProps {
  draft: PassdownDraft;
  machineName?: string | null;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onApprove: (payload: PassdownApprovalPayload) => void | Promise<void>;
}

export function PassdownDraftSheet(props: PassdownDraftSheetProps) {
  const { draft, machineName, busy, error, onCancel, onApprove } = props;
  const [symptom, setSymptom] = useState(draft.symptom);
  const [faultCode, setFaultCode] = useState(draft.faultCode);
  const [fix, setFix] = useState(draft.fix);
  const [verificationStatus, setVerificationStatus] = useState<FixVerificationStatus>(draft.verificationStatus);
  const [verificationNote, setVerificationNote] = useState(draft.verificationNote);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedSymptom = symptom.trim();
    const trimmedFix = fix.trim();
    if (!trimmedSymptom || !trimmedFix || busy) return;
    const corrections = computeCorrectionDeltas(draft, {
      symptom: trimmedSymptom,
      faultCode: faultCode.trim(),
      fix: trimmedFix,
      verificationStatus,
      verificationNote: verificationNote.trim(),
    });
    void onApprove({
      symptom: trimmedSymptom,
      faultCode: faultCode.trim() || null,
      fix: trimmedFix,
      verificationStatus,
      verificationNote: verificationNote.trim() || null,
      draftCorrections: corrections,
      evidence: {
        citedPages: draft.citedPages,
        photoFileIds: draft.photoFileIds,
      },
      sourceTurnId: draft.sourceTurnId,
      recordMode: draft.recordMode,
    });
  };

  return (
    <section
      role="dialog"
      aria-modal="true"
      aria-label="Approve shift passdown"
      style={SHEET_STYLE}
      data-testid="passdown-draft-sheet"
    >
      <header style={SHEET_HEADER_STYLE}>
        <div>
          <h2 style={{ margin: 0, fontSize: "var(--fl-workspace-fs-title)" }}>
            Record what fixed it{machineName ? ` · ${machineName}` : ""}
          </h2>
          <p style={{ margin: "4px 0 0", fontSize: "var(--fl-workspace-fs-sm)", color: "var(--fl-workspace-muted)" }}>
            Pre-filled from your opened manual pages, photos, and notes. Review before saving for next shift.
          </p>
        </div>
        <button type="button" aria-label="Close shift passdown" style={BUTTON_STYLE} onClick={onCancel} disabled={busy}>
          Close
        </button>
      </header>

      <form onSubmit={handleSubmit} style={SHEET_FORM_STYLE}>
        <div style={SHEET_BODY_STYLE}>
          <label style={{ ...LABEL_STYLE, marginTop: 0 }} htmlFor="passdown-symptom">
            Problem / symptom
          </label>
          <input
            id="passdown-symptom"
            data-testid="passdown-symptom-input"
            type="text"
            maxLength={500}
            required
            style={INPUT_STYLE}
            value={symptom}
            onChange={(e) => setSymptom(e.target.value)}
          />

          <label style={LABEL_STYLE} htmlFor="passdown-fault-code">
            Fault code (optional)
          </label>
          <input
            id="passdown-fault-code"
            data-testid="passdown-fault-code-input"
            type="text"
            maxLength={64}
            style={INPUT_STYLE}
            value={faultCode}
            onChange={(e) => setFaultCode(e.target.value)}
          />

          <label style={LABEL_STYLE} htmlFor="passdown-fix">
            What fixed it / shift handoff summary
          </label>
          <textarea
            id="passdown-fix"
            data-testid="passdown-fix-input"
            rows={3}
            maxLength={2000}
            required
            style={INPUT_STYLE}
            value={fix}
            onChange={(e) => setFix(e.target.value)}
          />

          {draft.citedPages.length > 0 && (
            <div style={{ marginTop: 12 }} data-testid="passdown-cited-pages">
              <div style={LABEL_STYLE}>
                Manual pages opened (opened in viewer — does not verify completion)
              </div>
              <div>
                {draft.citedPages.map((p) => (
                  <span key={`${p.fileId}:${p.page}`} style={CHIP_STYLE}>
                    {p.filename ?? "OEM manual"} · {formatCitedPageLabel(p.printedLabel, p.page)}
                  </span>
                ))}
              </div>
            </div>
          )}

          {draft.photoFileIds.length > 0 && (
            <div style={{ marginTop: 8 }} data-testid="passdown-attached-photos">
              <span style={CHIP_STYLE}>
                Attached photos: {draft.photoFileIds.length} (job attachment)
              </span>
            </div>
          )}

          <label style={LABEL_STYLE} htmlFor="passdown-verification-status">
            Verification status
          </label>
          <select
            id="passdown-verification-status"
            data-testid="passdown-verification-status"
            style={INPUT_STYLE}
            value={verificationStatus}
            onChange={(e) => setVerificationStatus(e.target.value as FixVerificationStatus)}
          >
            <option value="pending_verification">Pending verification (Shift 2 follow-up needed)</option>
            <option value="verified">Verified by technician</option>
            <option value="unverified">Unverified</option>
          </select>

          <label style={LABEL_STYLE} htmlFor="passdown-verification-note">
            Verification note (what was checked or still needs checking)
          </label>
          <textarea
            id="passdown-verification-note"
            data-testid="passdown-verification-note"
            rows={2}
            maxLength={1000}
            style={INPUT_STYLE}
            value={verificationNote}
            onChange={(e) => setVerificationNote(e.target.value)}
            placeholder="e.g. Checked under no-load; Shift 2 needs 10-min full-load run check."
          />

          {error && (
            <p role="alert" style={{ color: "var(--fl-workspace-fault-ink)", marginTop: 10, fontWeight: 600 }}>
              {error}
            </p>
          )}
        </div>

        <footer style={SHEET_FOOTER_STYLE} data-testid="passdown-sticky-footer">
          <button
            type="submit"
            style={PRIMARY_BUTTON_STYLE}
            disabled={busy || !symptom.trim() || !fix.trim()}
            data-testid="passdown-approve-button"
          >
            {busy ? "Saving…" : "Approve & save passdown"}
          </button>
          <button type="button" style={BUTTON_STYLE} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </footer>
      </form>
    </section>
  );
}
