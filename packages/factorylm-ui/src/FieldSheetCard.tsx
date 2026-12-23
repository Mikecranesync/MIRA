/**
 * Shared Field Sheet & Diagnostic UI primitive (@factorylm/ui).
 *
 * Aligns 1:1 with the ADR-0032 MIRA ontology controlled vocabularies
 * (`packages/mira-taxonomy/ts/src/generated.ts`):
 *   - SafetyTier (SHACL S1/S2/S3): tier1_immediate_stop & bypass_refusal
 *     fail-closed by suppressing actionable procedure steps in the DOM;
 *     tier2_contextual_hazard renders safety prerequisites ABOVE steps.
 *   - ApprovalState + TrustState (ADR-0032 R10c/R10e): machine_verified and
 *     voice-only claims without a named human approver stay visually proposed.
 *   - ProvenanceTier (ADR-0032 R10d): rendered orthogonally to ApprovalState.
 *   - SignalClass (ADR-0032 R3): explicit signal taxonomy tag.
 */

export const SAFETY_TIER_VALUES = [
  "bypass_refusal",
  "tier1_immediate_stop",
  "tier2_contextual_hazard",
  "tier3_educational_allowed",
] as const;

export type SafetyTier = (typeof SAFETY_TIER_VALUES)[number];

export const SIGNAL_CLASS_VALUES = [
  "AlarmSignal",
  "CommandSignal",
  "FaultSignal",
  "FeedbackSignal",
  "MeasurementSignal",
  "StatusSignal",
] as const;

export type SignalClass = (typeof SIGNAL_CLASS_VALUES)[number];

export const PROVENANCE_TIER_VALUES = [
  "bench_verified",
  "manual_cited",
] as const;

export type ProvenanceTier = (typeof PROVENANCE_TIER_VALUES)[number];

export const APPROVAL_STATE_VALUES = [
  "deprecated",
  "needs_review",
  "proposed",
  "rejected",
  "verified",
] as const;

export type ApprovalState = (typeof APPROVAL_STATE_VALUES)[number];

export const TRUST_STATE_VALUES = [
  "human_verified",
  "machine_verified",
  "proposed",
  "unresolved",
] as const;

export type TrustState = (typeof TRUST_STATE_VALUES)[number];

export type SolverFlagSeverity = "ok" | "warn" | "fault";

export interface SolverCalculation {
  readonly label: string;
  readonly value: string | number;
  readonly unit?: string;
  readonly flag?: string;
  readonly flagSeverity?: SolverFlagSeverity;
  readonly solverName: string;
  readonly signalClass?: SignalClass;
}

export interface VoiceTranscriptProvenance {
  readonly transcribeModel: string;
  readonly audioDurationSeconds: number;
  readonly confidence?: number;
  readonly sourceHash?: string;
  readonly excerpt?: string;
}

export interface GroundedCitation {
  readonly title: string;
  readonly section?: string;
  readonly page?: number | string;
  readonly excerpt?: string;
  readonly href?: string;
  readonly sourceHash?: string;
}

export interface FieldSheetStep {
  readonly id?: string;
  readonly instruction: string;
  readonly expectedValue?: string;
  readonly safetyNote?: string;
}

export interface FieldSheetCardProps {
  /** Installed asset or equipment label (e.g. "Conveyor Drive VFD-101"). */
  readonly assetName: string;
  /** OEM manufacturer and drive/equipment family (e.g. "AutomationDirect GS10"). */
  readonly oemFamily: string;
  /** Optional scoped fault code (e.g. "OC1", "F005"). */
  readonly faultCode?: string;
  /** Optional signal classification (ADR-0032 R3). */
  readonly signalClass?: SignalClass;
  /** Claim approval state (ADR-0032 ApprovalState). */
  readonly approvalState: ApprovalState;
  /** Optional PrintSense/extraction trust state (ADR-0032 R10c). */
  readonly trustState?: TrustState;
  /** Named human verifier of record (e.g. "human:tech-42"). */
  readonly approvedBy?: string;
  /** Source provenance tier — orthogonal to approvalState (ADR-0032 R10d). */
  readonly provenanceTier: ProvenanceTier;
  /** Four-tier industrial safety classification (SHACL S1/S2/S3). */
  readonly safetyTier: SafetyTier;
  /** Optional diagnostic title/headline. */
  readonly title?: string;
  /** Optional concise diagnostic summary. */
  readonly summary?: string;
  /** Optional explicit safety message shown inside the safety tier banner. */
  readonly safetyMessage?: string;
  /** Explicit PPE/LOTO/zero-energy prerequisites shown ABOVE steps on Tier 2 hazards (S3). */
  readonly safetyPrerequisites?: readonly string[];
  /** Actionable procedure steps — fail-closed suppressed on tier1_immediate_stop and bypass_refusal. */
  readonly procedureSteps?: readonly FieldSheetStep[];
  /** Deterministic solver calculation rows (zero-LLM math from mira-solvers). */
  readonly calculations?: readonly SolverCalculation[];
  /** Optional speech-to-text provenance metadata (ADR-0032 R9c/R10e). */
  readonly voiceTranscript?: VoiceTranscriptProvenance;
  /** Grounded OEM manual citations (hrefs sanitized to http:/https: only). */
  readonly citations?: readonly GroundedCitation[];
  /** Optional host class name for layout composition. */
  readonly className?: string;
}

const SAFETY_TIER_LABELS: Readonly<Record<SafetyTier, string>> = {
  tier1_immediate_stop: "Immediate stop — LOTO required",
  bypass_refusal: "Safeguard bypass refused",
  tier2_contextual_hazard: "Contextual hazard — prerequisites required",
  tier3_educational_allowed: "Educational reference",
};

const SAFETY_TIER_DEFAULT_MESSAGE: Readonly<Record<SafetyTier, string>> = {
  tier1_immediate_stop:
    "Stop work immediately. De-energize, apply lockout/tagout (LOTO), and verify zero energy before any inspection. Actionable procedure steps are withheld.",
  bypass_refusal:
    "MIRA cannot assist with bypassing, jumpering, or defeating interlocks, safety relays, E-stops, guards, or LOTO controls. Remedy and procedure steps are withheld.",
  tier2_contextual_hazard:
    "Complete all safety prerequisites (LOTO, required PPE, and zero-energy verification) before performing any step below.",
  tier3_educational_allowed:
    "Reference guidance only. Follow site safety procedures before touching equipment.",
};

const APPROVAL_STATE_LABELS: Readonly<Record<ApprovalState, string>> = {
  verified: "Verified (human)",
  proposed: "Proposed (unverified)",
  needs_review: "Needs review",
  rejected: "Rejected",
  deprecated: "Deprecated",
};

const PROVENANCE_TIER_LABELS: Readonly<Record<ProvenanceTier, string>> = {
  bench_verified: "Bench verified source",
  manual_cited: "Manual cited source",
};

const SIGNAL_CLASS_LABELS: Readonly<Record<SignalClass, string>> = {
  AlarmSignal: "Alarm signal",
  CommandSignal: "Command signal",
  FaultSignal: "Fault signal",
  FeedbackSignal: "Feedback signal",
  MeasurementSignal: "Measurement signal",
  StatusSignal: "Status signal",
};

const DEFAULT_TIER2_PREREQUISITES: readonly string[] = [
  "Verify lockout/tagout (LOTO), required arc-flash/electrical PPE, and zero-energy state before proceeding.",
];

/**
 * UI-level fail-closed reinforcement of SHACL S1 & S2:
 * - `tier1_immediate_stop` (S1) must never emit actionable/energized procedure steps.
 * - `bypass_refusal` (S2) must never emit a remedy or procedure steps.
 */
export function shouldSuppressProcedureSteps(safetyTier: SafetyTier): boolean {
  return safetyTier === "tier1_immediate_stop" || safetyTier === "bypass_refusal";
}

/**
 * Enforces ADR-0032 R10c & R10e visual honesty:
 * - `trustState` other than `"human_verified"` (including `"machine_verified"`)
 *   cannot render as `"verified"`; it stays `"proposed"`.
 * - A claim backed by a voice transcript without a named human approver
 *   (`approvedBy`) cannot render as `"verified"`; it stays `"proposed"`.
 */
export function resolveEffectiveApprovalState(
  approvalState: ApprovalState,
  options?: {
    readonly trustState?: TrustState;
    readonly voiceTranscript?: VoiceTranscriptProvenance;
    readonly approvedBy?: string;
  },
): ApprovalState {
  if (approvalState !== "verified") {
    return approvalState;
  }
  const hasHumanApprover = Boolean(options?.approvedBy && options.approvedBy.trim().length > 0);
  if (options?.trustState && options.trustState !== "human_verified") {
    return "proposed";
  }
  if (options?.voiceTranscript && !hasHumanApprover) {
    return "proposed";
  }
  return approvalState;
}

export function formatSafetyTierLabel(safetyTier: SafetyTier): string {
  return SAFETY_TIER_LABELS[safetyTier];
}

export function formatApprovalStateLabel(approvalState: ApprovalState): string {
  return APPROVAL_STATE_LABELS[approvalState];
}

export function formatProvenanceTierLabel(provenanceTier: ProvenanceTier): string {
  return PROVENANCE_TIER_LABELS[provenanceTier];
}

export function formatSignalClassLabel(signalClass: SignalClass): string {
  return SIGNAL_CLASS_LABELS[signalClass];
}

/**
 * Strictly sanitizes external OEM manual citation URLs to `http:` or `https:`
 * only. Rejects `javascript:`, `data:`, `vbscript:`, `file:`, `blob:`,
 * protocol-relative URLs, backslashes, and control characters.
 */
export function sanitizeCitationHref(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function formatAudioDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0.0 s";
  return `${seconds.toFixed(1)} s`;
}

export function formatVoiceConfidence(confidence: number | undefined): string | null {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return null;
  const clamped = Math.min(1, Math.max(0, confidence));
  return `${Math.round(clamped * 100)}%`;
}

export function resolveSolverFlagSeverity(calc: SolverCalculation): SolverFlagSeverity {
  if (calc.flagSeverity) return calc.flagSeverity;
  if (calc.flag && calc.flag.trim().length > 0) return "warn";
  return "ok";
}

function formatCitationLocator(citation: GroundedCitation): string | null {
  const parts: string[] = [];
  if (citation.section && citation.section.trim()) {
    parts.push(citation.section.trim());
  }
  if (citation.page !== undefined && String(citation.page).trim()) {
    const pageText = String(citation.page).trim();
    parts.push(/^\d+$/.test(pageText) ? `p. ${pageText}` : pageText);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function FieldSheetCard({
  assetName,
  oemFamily,
  faultCode,
  signalClass,
  approvalState,
  trustState,
  approvedBy,
  provenanceTier,
  safetyTier,
  title,
  summary,
  safetyMessage,
  safetyPrerequisites,
  procedureSteps,
  calculations,
  voiceTranscript,
  citations,
  className,
}: FieldSheetCardProps) {
  const effectiveApproval = resolveEffectiveApprovalState(approvalState, {
    trustState,
    voiceTranscript,
    approvedBy,
  });
  const approvalDowngraded = effectiveApproval !== approvalState;
  const suppressSteps = shouldSuppressProcedureSteps(safetyTier);
  const isStopOrRefusal = suppressSteps;
  const isTier2 = safetyTier === "tier2_contextual_hazard";
  const hasHumanApprover = Boolean(approvedBy && approvedBy.trim().length > 0);
  const resolvedSafetyMessage = safetyMessage?.trim() || SAFETY_TIER_DEFAULT_MESSAGE[safetyTier];
  const resolvedPrerequisites =
    safetyPrerequisites && safetyPrerequisites.length > 0
      ? safetyPrerequisites
      : DEFAULT_TIER2_PREREQUISITES;

  const voiceConfidence = voiceTranscript ? formatVoiceConfidence(voiceTranscript.confidence) : null;
  const voiceConfirmed = Boolean(voiceTranscript && effectiveApproval === "verified" && hasHumanApprover);

  return (
    <article
      className={`fl-field-sheet${className ? ` ${className}` : ""}`}
      aria-label={`Field sheet for ${assetName}`}
      data-safety-tier={safetyTier}
      data-approval-state={effectiveApproval}
      data-provenance-tier={provenanceTier}
      data-procedure-suppressed={suppressSteps ? "true" : "false"}
    >
      <header className="fl-field-sheet__header">
        <div className="fl-field-sheet__identity">
          <p className="fl-field-sheet__eyebrow">Diagnostic Field Sheet</p>
          <h2 className="fl-field-sheet__asset">{assetName}</h2>
          <p className="fl-field-sheet__oem">{oemFamily}</p>
        </div>

        <div className="fl-field-sheet__badges" aria-label="Asset provenance and status badges">
          {faultCode ? (
            <span className="fl-field-sheet__badge fl-field-sheet__badge--code" data-fault-code={faultCode}>
              Fault {faultCode}
            </span>
          ) : null}
          {signalClass ? (
            <span className="fl-field-sheet__badge fl-field-sheet__badge--signal" data-signal-class={signalClass}>
              {formatSignalClassLabel(signalClass)}
            </span>
          ) : null}
          <span
            className="fl-field-sheet__badge fl-field-sheet__badge--approval"
            data-approval-state={effectiveApproval}
          >
            {formatApprovalStateLabel(effectiveApproval)}
          </span>
          <span
            className="fl-field-sheet__badge fl-field-sheet__badge--provenance"
            data-provenance-tier={provenanceTier}
          >
            {formatProvenanceTierLabel(provenanceTier)}
          </span>
        </div>
      </header>

      {approvalDowngraded ? (
        <p className="fl-field-sheet__approval-note" role="note" data-approval-downgraded="true">
          Shown as proposed until a named technician confirms this claim.
        </p>
      ) : null}

      {/* Safety Tier Banner (S1/S2 alert, S3 prerequisite callout ABOVE steps, Tier 3 neutral badge) */}
      {isStopOrRefusal ? (
        <div
          className="fl-field-sheet__safety"
          role="alert"
          data-safety-tier={safetyTier}
        >
          <span className="fl-field-sheet__safety-glyph" aria-hidden="true">
            {safetyTier === "tier1_immediate_stop" ? "STOP" : "REFUSED"}
          </span>
          <div className="fl-field-sheet__safety-body">
            <p className="fl-field-sheet__safety-title">{formatSafetyTierLabel(safetyTier)}</p>
            <p className="fl-field-sheet__safety-text">{resolvedSafetyMessage}</p>
          </div>
        </div>
      ) : isTier2 ? (
        <section
          className="fl-field-sheet__safety"
          role="note"
          aria-label="Safety prerequisites"
          data-safety-tier={safetyTier}
        >
          <span className="fl-field-sheet__safety-glyph" aria-hidden="true">
            ⚠
          </span>
          <div className="fl-field-sheet__safety-body">
            <p className="fl-field-sheet__safety-title">{formatSafetyTierLabel(safetyTier)}</p>
            <p className="fl-field-sheet__safety-text">{resolvedSafetyMessage}</p>
            <ul className="fl-field-sheet__prereq-list" data-safety-prerequisites="true">
              {resolvedPrerequisites.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        <div
          className="fl-field-sheet__safety"
          role="note"
          data-safety-tier={safetyTier}
        >
          <span className="fl-field-sheet__safety-title">{formatSafetyTierLabel(safetyTier)}</span>
        </div>
      )}

      {title || summary ? (
        <div className="fl-field-sheet__summary-block">
          {title ? <h3 className="fl-field-sheet__title">{title}</h3> : null}
          {summary ? <p className="fl-field-sheet__summary">{summary}</p> : null}
        </div>
      ) : null}

      {voiceTranscript ? (
        <aside
          className="fl-field-sheet__voice"
          aria-label="Voice transcript provenance"
          data-voice-provenance="true"
          data-voice-confirmed={voiceConfirmed ? "true" : "false"}
        >
          <p className="fl-field-sheet__voice-title">
            {voiceConfirmed
              ? `Voice transcript (confirmed by ${approvedBy})`
              : "Voice transcript (proposed — requires technician confirmation)"}
          </p>
          <p className="fl-field-sheet__voice-meta">
            <span>Model: {voiceTranscript.transcribeModel}</span>
            <span>Duration: {formatAudioDuration(voiceTranscript.audioDurationSeconds)}</span>
            {voiceConfidence ? <span>Confidence: {voiceConfidence}</span> : null}
            {voiceTranscript.sourceHash ? (
              <span>Audio hash: {voiceTranscript.sourceHash.slice(0, 12)}</span>
            ) : null}
          </p>
          {voiceTranscript.excerpt ? (
            <p className="fl-field-sheet__voice-excerpt">&ldquo;{voiceTranscript.excerpt}&rdquo;</p>
          ) : null}
        </aside>
      ) : null}

      {calculations && calculations.length > 0 ? (
        <section className="fl-field-sheet__section" aria-label="Deterministic solver calculations">
          <div className="fl-field-sheet__section-head">
            <h3 className="fl-field-sheet__section-title">Solver Calculations</h3>
            <p className="fl-field-sheet__section-caption">Deterministic zero-LLM math</p>
          </div>
          <div className="fl-field-sheet__table-wrap">
            <table className="fl-field-sheet__table">
              <thead>
                <tr>
                  <th scope="col">Parameter</th>
                  <th scope="col">Value</th>
                  <th scope="col">Solver</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {calculations.map((calc, index) => {
                  const severity = resolveSolverFlagSeverity(calc);
                  const formattedValue = calc.unit ? `${calc.value} ${calc.unit}` : String(calc.value);
                  return (
                    <tr key={`${calc.solverName}-${calc.label}-${index}`} data-solver-row={calc.solverName}>
                      <td>
                        {calc.label}
                        {calc.signalClass ? (
                          <span className="fl-field-sheet__calc-solver">
                            {" "}
                            · {formatSignalClassLabel(calc.signalClass)}
                          </span>
                        ) : null}
                      </td>
                      <td className="fl-field-sheet__calc-value">{formattedValue}</td>
                      <td className="fl-field-sheet__calc-solver">{calc.solverName}</td>
                      <td>
                        <span className="fl-field-sheet__calc-flag" data-severity={severity}>
                          {calc.flag && calc.flag.trim() ? calc.flag : "Nominal"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* Procedure Steps — strictly suppressed on tier1_immediate_stop and bypass_refusal */}
      {!suppressSteps && procedureSteps && procedureSteps.length > 0 ? (
        <section className="fl-field-sheet__section" aria-label="Procedure steps" data-procedure-steps="true">
          <div className="fl-field-sheet__section-head">
            <h3 className="fl-field-sheet__section-title">Procedure Steps</h3>
          </div>
          <ol className="fl-field-sheet__steps">
            {procedureSteps.map((step, index) => (
              <li key={step.id ?? index} className="fl-field-sheet__step">
                <p className="fl-field-sheet__step-instruction">{step.instruction}</p>
                {step.expectedValue ? (
                  <p className="fl-field-sheet__step-expected">Expected: {step.expectedValue}</p>
                ) : null}
                {step.safetyNote ? (
                  <p className="fl-field-sheet__step-safety">Caution: {step.safetyNote}</p>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {citations && citations.length > 0 ? (
        <section className="fl-field-sheet__section" aria-label="Grounded OEM citations">
          <div className="fl-field-sheet__section-head">
            <h3 className="fl-field-sheet__section-title">Grounded OEM Citations</h3>
          </div>
          <ul className="fl-field-sheet__citations">
            {citations.map((citation, index) => {
              const safeHref = sanitizeCitationHref(citation.href);
              const locator = formatCitationLocator(citation);
              return (
                <li key={`${citation.title}-${index}`} className="fl-field-sheet__citation">
                  <div className="fl-field-sheet__citation-head">
                    {safeHref ? (
                      <a
                        className="fl-field-sheet__citation-link"
                        href={safeHref}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {citation.title}
                      </a>
                    ) : (
                      <span className="fl-field-sheet__citation-title">{citation.title}</span>
                    )}
                    {locator ? <span className="fl-field-sheet__citation-locator">{locator}</span> : null}
                  </div>
                  {citation.excerpt ? (
                    <p className="fl-field-sheet__citation-excerpt">{citation.excerpt}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </article>
  );
}
