/**
 * Hub notebook-chat vocabulary → the shared interaction contract.
 *
 * The Hub already has one typed wire contract for the canonical conversation
 * backend (`POST /api/equipment-notebooks/[id]/chat`): the SSE frames in
 * `@/lib/notebook-chat-types` and the persisted-turn rows the GET route returns
 * (`notebook-chat-utils.ts`). The shared shell (`@factorylm/ui`) renders the
 * `InteractionPart` union from `packages/factorylm-interaction`. This module is
 * the ONE Hub-side mapping between them — the counterpart of mobile's
 * `src/unified/to-interaction.ts`, which maps the mobile chat-adapter vocabulary
 * onto the same union. It never touches transport, never invents evidence,
 * never upgrades provenance, and keeps the server's own words for labels.
 *
 * Trust rule: a visual observation from the chat route carries no verification
 * signal, so `verified` is always `false` here. The confirm/correct trust ladder
 * (visual-evidence-context, PR #3832/#3833) is a separate read the mount wires
 * when it is on main; this mapper must never claim it.
 */
import type {
  ContextSnapshot,
  EvidenceBasisKind,
  IdentityProposal,
  InteractionPart,
  ProgressStage,
  InteractionThread,
  InteractionTurn,
  Lifecycle,
  ManualSearchStatus,
  SourceReference,
} from "../../../packages/factorylm-interaction/src";
import { sameManufacturerModel } from "../../../packages/factorylm-interaction/src";
import type {
  EvidenceCitation,
  MachineEvidenceEntry,
  ManualSafetyStatementEntry,
  SafetyNoticeEntry,
  VisualObservationEntry,
} from "@/lib/notebook-chat-types";
import { componentAttributionText, isComponentAttributionEntry } from "@/capabilities/bench-components/attribution";
import { isTerminalSafetyNotice, safetyNoticesOf } from "@/capabilities/conversation-history";
import {
  isMachineEvidenceEntry,
  isManualSafetyStatementEntry,
  isIncidentNoticeEntry,
  type IncidentNoticeEntry,
  isOutputHygieneFailureEntry,
  isProviderFailureEntry,
  isSafetyNoticeEntry,
  isVisualObservationEntry,
  isWeakEvidenceEntry,
} from "@/lib/notebook-chat-types";
import { citationPageLabel } from "@/lib/citation-page";
import { API_BASE } from "@/lib/config";
import { hazardBanner } from "@/lib/safety-classifier";
import { viewerHref } from "./document-page-viewer-logic";
import { PROVIDER_EXHAUSTION_COPY } from "@/capabilities/provider-health";
import { OUTPUT_HYGIENE_STATUS_MESSAGE } from "@/capabilities/answer-hygiene";
import { WEAK_EVIDENCE_LABEL } from "@/capabilities/observability/jev-weak-evidence";
import type { PersistedTurn, StreamResult } from "@/components/equipment/notebook-chat-utils";
import { BASIS_LABEL, splitEvidence } from "@/components/equipment/notebook-chat-utils";

type StatusAwareStreamResult = StreamResult & { statusMessage?: string | null };

// #6030 F8: the server's output-hygiene status is technician copy too, shown live and on reload alike.
const PROVIDER_FAILURE_MESSAGES = new Set([...Object.values(PROVIDER_EXHAUSTION_COPY), OUTPUT_HYGIENE_STATUS_MESSAGE]);

const GENERIC_ABSTENTION_COPY = "I couldn't find that in the selected sources.";
const PHOTO_ABSTENTION_COPY =
  "I saw your photo, but I couldn't find anything about it in the selected sources.";

/** What the host knows about the notebook it is rendering; the server owns every field. */
export interface HubNotebookMeta {
  readonly notebookId: string;
  readonly threadId?: string | null;
  readonly title: string;
  readonly tenantId?: string | null;
  /** Confirmed machine binding (`asset.entityId`), when the notebook has one. */
  readonly asset?: { readonly id: string; readonly name: string; readonly unsPath?: string | null } | null;
  /** `identityStatus === "user_confirmed" | "verified"` AND `asset.confirmedAt` set — never inferred client-side. */
  readonly identityConfirmed: boolean;
  /**
   * The notebook's CURRENT confirmed manufacturer+model — `identityStatus`
   * `user_confirmed`/`verified`, regardless of `asset` BINDING (a separate
   * concept `identity-proposal.ts`'s confirm route never creates;
   * `identityConfirmed` above also requires that binding). Settles a
   * persisted `identity_proposal` card that no longer matches the notebook's
   * current identity (light-review fix, PR #4195) — never read for
   * grounding/authorization, which stay `identityConfirmed`'s job. `null`/
   * omitted: not (yet) confirmed.
   */
  readonly confirmedIdentity?: { readonly manufacturer: string; readonly model: string } | null;
  /** The docIds of the notebook's own sources (not rejected). The basis chip
   *  names the notebook only for an answer whose citations are all among
   *  these; omitted, it never does (#4025, Codex #4301 F1). */
  readonly notebookDocIds?: readonly string[];
  /** One ISO timestamp per hydrate/turn; the caller passes it so tests stay deterministic. */
  readonly capturedAt: string;
}

export function threadIdFor(meta: HubNotebookMeta): string {
  return meta.threadId ?? `notebook-${meta.notebookId}:thread-legacy`;
}

export function projectIdFor(meta: HubNotebookMeta): string {
  return `project-${meta.notebookId}`;
}

export function contextFor(meta: HubNotebookMeta, identityDisputed = false): ContextSnapshot {
  const asset = meta.asset ?? null;
  const trusted = asset !== null && meta.identityConfirmed && !identityDisputed;
  return {
    tenantId: meta.tenantId ?? "tenant",
    projectId: projectIdFor(meta),
    ...(asset ? { machineId: asset.id } : {}),
    machineIdentity: asset ? (trusted ? "confirmed" : "unconfirmed") : "not_applicable",
    evidenceAuthorization: asset ? (trusted ? "authorized" : "not_authorized") : "not_applicable",
    capturedAt: meta.capturedAt,
  };
}

/** The server's basis enum (migration 084) mapped 1:1. An unknown value must
 *  never become a STRONGER claim, so unknown → general_reasoning. */
const BASIS_BY_VALUE: Readonly<Record<string, EvidenceBasisKind>> = {
  live_machine_evidence: "live_machine_evidence",
  machine_history: "machine_history",
  oem_documentation: "oem_documentation",
  workspace_evidence: "workspace_evidence",
  identified_component: "identified_component",
  general_reasoning: "general_reasoning",
};

export function basisKind(basis: string): EvidenceBasisKind {
  const normalized = basis.trim().toLowerCase().replace(/\s+/g, "_");
  return BASIS_BY_VALUE[normalized] ?? "general_reasoning";
}

/** One caption per shell basis kind — the classic notebook's wording. Typed
 *  against the SHELL's kind union, so a kind added there without a caption
 *  here fails to compile instead of rendering an undefined label. */
const BASIS_CAPTION: Readonly<Record<EvidenceBasisKind, string>> = BASIS_LABEL;

/** A documentation basis whose sources this adapter cannot place. */
const CITED_DOCUMENTATION_CAPTION = "Grounded in the cited documentation.";

/** True only when every citation is one of the notebook's own sources. The
 *  route sends `oem_documentation` for a shared-library answer as well
 *  (chat/route.ts `oemRetrieval`); only its frame label told the two apart,
 *  and that label never reaches this adapter. Library chunks carry no docId
 *  (manual-rag.ts `ManualChunk.docId`), so they can never match. */
function citesOnlyNotebookSources(citations: readonly EvidenceCitation[], notebookDocIds: readonly string[] | undefined): boolean {
  if (!notebookDocIds || citations.length === 0) return false;
  return citations.every((c) => c.docId !== "" && notebookDocIds.includes(c.docId));
}

/** The answer's basis chip. Its words are a caption for the kind (#4025: it
 *  read "● oem_documentation" under a technician's own cited upload), so an
 *  unknown value reads as general guidance, never as itself. A documentation
 *  basis names the notebook only when that is provable from the citations
 *  (Codex #4301 F1); otherwise it names no scope. `authorized` is
 *  server-owned; nothing here carries it. */
function basisPart(
  basis: string,
  citations: readonly EvidenceCitation[],
  notebookDocIds: readonly string[] | undefined,
  hasMachine: boolean,
  weakEvidence = false,
): InteractionPart {
  const kind = basisKind(basis);
  let label = BASIS_CAPTION[kind];
  if (kind === "oem_documentation") {
    if (weakEvidence) label = WEAK_EVIDENCE_LABEL;
    else if (!citesOnlyNotebookSources(citations, notebookDocIds)) label = CITED_DOCUMENTATION_CAPTION;
  } else if (kind === "general_reasoning" && !hasMachine) {
    label = "General guidance — not grounded in this notebook's sources.";
  }
  return { type: "evidence_basis", basis: { kind, label, authorized: false } };
}

/**
 * A shell `SourceReference.id` is TURN-SCOPED (Codex #3839 F1). Citation numbers
 * restart at "1" in every answer, so a thread-wide id of "1" would make the
 * older answer's marker resolve to the newer answer's evidence. The number the
 * technician sees stays the citation's own (`AnswerMarkdown` matches markers
 * on `EvidenceCitation.citationId`); only the shell's identity is scoped.
 */
export function sourceIdFor(turnId: string, citationId: string): string {
  return `${turnId}:${citationId}`;
}

/** The assistant-turn id the mapper gives a persisted row (`turnsFromPersisted`). */
export function answerTurnId(rowId: string): string {
  return `${rowId}-a`;
}

/** The byte route that serves a parked original (photo or document) inline —
 *  the same door the classic notebook's photo thumbnail, its source page and
 *  the mobile file preview already use. */
export function fileUrl(fileId: string): string {
  return `${API_BASE}/api/namespace/files/${encodeURIComponent(fileId)}/`;
}

/** Where a citation opens, by the classic source page's rule
 *  ((hub)/equipment/[id]/source/[docId]): the canonical origin wins (085), so a
 *  photo-derived doc opens the photograph, which has no page; otherwise the
 *  doc's own parked file at its cited page, through the cited-page viewer
 *  (#5333: phones have no inline PDF viewer, so a framed PDF was blocked; the
 *  viewer draws the page there and hands desktop browsers the file at
 *  `#page=N`); otherwise a manufacturer manual's own http(s) address.
 *  Undefined when there is nothing to open. */
export function citationHref(citation: EvidenceCitation): string | undefined {
  const page = citation.page ? `#page=${citation.page}` : "";
  if (citation.originFileId) return fileUrl(citation.originFileId);
  if (citation.fileId) return viewerHref(citation.fileId, citation.page);
  const url = citation.sourceUrl ?? "";
  if (/^https?:\/\//i.test(url)) return url.includes("#") ? url : `${url}${page}`;
  return undefined;
}

/** The photo a question carried, as an attachment on the question turn itself. */
export function questionPhotoPart(entry: { fileId: string }): InteractionPart {
  return {
    type: "attachment",
    attachment: { id: entry.fileId, name: "Photo", mediaType: "image/*", kind: "photo", status: "ready", previewUrl: fileUrl(entry.fileId) },
  };
}

export function citationSourceId(
  citation: EvidenceCitation,
  turnId: string,
  requestId?: string | null,
): string {
  if (!requestId) return sourceIdFor(turnId, citation.citationId);
  return JSON.stringify([requestId, citation.citationId, citation.docId, citation.page, citation.fileId, citation.originFileId]);
}

export function citationDisplayPage(citation: EvidenceCitation): string | number | null {
  return citationPageLabel(citation.pageLabel) ?? citation.page ?? null;
}

export function sourceFor(citation: EvidenceCitation, turnId: string, requestId?: string | null): SourceReference {
  const page = citationDisplayPage(citation);
  const locator = page !== null
    ? `p. ${page}`
    : citation.quote ? citation.quote.slice(0, 80) : "cited passage";
  const href = citationHref(citation);
  return {
    id: citationSourceId(citation, turnId, requestId),
    title: citation.sourceTitle,
    kind: citation.fileId ? "workspace_file" : "oem_documentation",
    locator,
    ...(href ? { href } : {}),
    // The canonical origin of a photo-derived source is the photograph (085).
    ...(href && citation.originFileId ? { media: "image" as const } : {}),
  };
}

export function machineEvidencePart(entry: MachineEvidenceEntry): InteractionPart {
  const freshness = entry.freshness;
  return {
    type: "machine_evidence",
    evidence: {
      assetId: entry.assetId,
      anchorAt: entry.anchorAt,
      preSeconds: entry.pre,
      postSeconds: entry.post,
      rowCount: entry.rowCount,
      freshness,
      source: freshness === "live" ? "live" : "recorded",
      ...(entry.reason === "unavailable" ? { reason: "unavailable" as const } : {}),
    },
  };
}

export function visualObservationPart(entry: VisualObservationEntry): InteractionPart {
  return {
    type: "visual_observation",
    observation: { fileId: entry.fileId, capturedAt: entry.capturedAt, provenance: "phone_photo", verified: false, previewUrl: fileUrl(entry.fileId) },
  };
}

const SAFETY_STOP_MESSAGE =
  "Stop. This request involves a hazard. Follow the site lockout/tagout and safety procedure before proceeding; MIRA will not guide the unsafe step.";
const ELECTRICAL_DIRECTIVE_MESSAGE =
  "Energized electrical work: this answer is framed by the NFPA 70E directive. De-energize, lock out, and verify absence of voltage before any hands-on step.";

// The terminal-safety rule lives in ONE place, shared with the server's
// selection history (#5504 Codex r2 F2); re-exported here for existing callers.
export { hasTerminalSafetyStop, isTerminalSafetyNotice, safetyNoticesOf } from "@/capabilities/conversation-history";

/** The classic notebook draws every safety banner ABOVE the answer (`NotebookChat`
 *  `Bubble`), and the shell renders parts in array order — so notices lead, live
 *  and hydrated alike. Caught by the fidelity harness (#4439). */
function safetyFirst(parts: InteractionPart[]): InteractionPart[] {
  const notices = parts.filter((p) => p.type === "safety_notice");
  const rest = parts.filter((p) => p.type !== "safety_notice");
  // #5989: an answer that opens with the active-incident directive ("get clear, isolate power,
  // call for help") shows that directive first. Only the directive paragraph moves: a Safety STOP
  // stays above it, and the manual's warning, the turn's component label and the steps follow in
  // their usual order (Codex #6011 F1/F3).
  const at = rest.findIndex((p) => p.type === "text" && p.text.trimStart().startsWith(ACTIVE_INCIDENT_BANNER));
  if (at < 0) return [...notices, ...rest];
  const { directive, body } = splitIncidentDirective((rest[at] as Extract<InteractionPart, { type: "text" }>).text);
  const after = body.trim() ? rest.map((p, i) => (i === at ? { type: "text" as const, text: body } : p)) : rest.filter((_, i) => i !== at);
  const isStop = (p: InteractionPart) => p.type === "safety_notice" && p.notice.severity === "stop";
  return [...notices.filter(isStop), { type: "text", text: directive }, ...notices.filter((p) => !isStop(p)), ...after];
}

/** The incident banner's paragraph (with any page mark the route appended) and the answer after it. */
function splitIncidentDirective(text: string): { directive: string; body: string } {
  const t = text.trimStart();
  const gap = /\n[ \t]*\n/.exec(t);
  return gap ? { directive: t.slice(0, gap.index).trimEnd(), body: t.slice(gap.index + gap[0].length) } : { directive: t.trimEnd(), body: "" };
}

/** The classifier's active-incident banner, which the chat route prefixes to the answer text. */
const ACTIVE_INCIDENT_BANNER = hazardBanner("smoke");

/**
 * #5504 Codex r2 F1: an answer asked under a bench component names that component
 * from its OWN record (the frame it streamed, or the saved attribution entry), never
 * from the header, which shows what the NEXT question is about. It leads the answer,
 * after any safety notice (`safetyFirst`), live and reloaded alike.
 */
function withComponentAttribution(parts: InteractionPart[], label: string | null | undefined): InteractionPart[] {
  return label ? [{ type: "text", text: componentAttributionText(label) }, ...parts] : parts;
}

function incidentNoticePart(entry: IncidentNoticeEntry): InteractionPart {
  return { type: "safety_notice", notice: { severity: "warning", message: entry.message, trigger: entry.kind } };
}

export function safetyNoticePart(entry: SafetyNoticeEntry): InteractionPart {
  const terminal = isTerminalSafetyNotice(entry);
  return {
    type: "safety_notice",
    notice: {
      severity: terminal ? "stop" : "warning",
      message: terminal ? SAFETY_STOP_MESSAGE : ELECTRICAL_DIRECTIVE_MESSAGE,
      ...(entry.trigger ? { trigger: entry.trigger } : {}),
    },
  };
}

/** The trigger a manual-statement notice carries; never a stop sentinel. */
export const MANUAL_SAFETY_STATEMENT_TRIGGER = "manual_safety_statement";

/**
 * #6379 & #6542 R1/R2 F2: conservative verified single-word dictionary for PDF
 * line-wrap hyphen repair in manual safety warning cards. Only joins a split
 * `LEFT- RIGHT` fragment when:
 *   1. `left` is NOT a standard English/technical hyphenated prefix (`de-`,
 *      `re-`, `pre-`, `post-`, `non-`, `anti-`, `sub-`, `semi-`, `self-`,
 *      `multi-`, `two-`, `three-`, `high-`, `low-`), AND
 *   2. `left + right` is a verified unhyphenated single English industrial-safety
 *      word (never a compound like `LOCKOUT- TAGOUT`, selector label like
 *      `DE- ENERGIZE`, or terminal identifier like `TB- AUX`).
 * Both live (`partsFromStream`) and saved (`threadFromPersisted`) warning cards
 * route through `manualSafetyStatementPart`.
 */
const HYPHEN_PREFIX_GUARD = /^(?:de|re|pre|post|non|anti|sub|semi|self|multi|two|three|high|low)$/i;

const VERIFIED_PDF_WRAP_WORDS: ReadonlySet<string> = new Set([
  "accessible", "approved", "attaching", "authorized", "automatic", "automatically",
  "breaker", "breakers", "breathing", "capacitor", "capacitors", "caution", "chemical",
  "circuit", "circuits", "combustible", "completely", "component", "components",
  "compressed", "conductor", "conductors", "confined", "contact", "damage", "danger",
  "dangerous", "discharge", "discharging", "disconnect", "disconnected", "disconnecting",
  "disconnection", "disconnects", "electrical", "electricity", "enclosure", "energize",
  "energized", "equipment", "exhaust", "explosion", "explosive", "exposure", "flammable",
  "grounded", "grounding", "hazard", "hazardous", "hydraulic", "immediately", "injury",
  "inspection", "installation", "installed", "instructions", "isolated", "isolation",
  "machinery", "magnetic", "maintenance", "manual", "mechanical", "operating",
  "operation", "operator", "personal", "personnel", "pneumatic", "pressure",
  "pressurized", "prevent", "preventing", "properly", "property", "protection",
  "protective", "qualified", "radiation", "removing", "repaired", "replaced", "residual",
  "respiratory", "rotating", "serious", "service", "serviced", "servicing", "severe",
  "starting", "sufficient", "surfaces", "temperature", "terminal", "terminals",
  "touching", "unexpected", "ventilation", "verified", "verify", "voltage", "warning",
]);

export function dehyphenatePdfWarningText(text: string): string {
  return text.replace(
    /\b([A-Za-z]{2,})-[ \t\r\n]+([A-Za-z]{2,})\b/g,
    (match, left: string, right: string) => {
      if (HYPHEN_PREFIX_GUARD.test(left)) return match;
      const bothUpper = left === left.toUpperCase() && right === right.toUpperCase();
      const rightLower = right === right.toLowerCase();
      if (!bothUpper && !rightLower) return match;
      return VERIFIED_PDF_WRAP_WORDS.has(`${left}${right}`.toLowerCase()) ? `${left}${right}` : match;
    },
  );
}

/**
 * #4508 — the manual's own safety statement on a page the answer cited, as a
 * WARNING notice: the marker and statement (with PDF line-wrap hyphens repaired,
 * #6379), then the cited source. Its own evidence kind (not `safety_notice`),
 * so `isTerminalSafetyNotice` never sees it and it can never become a stop.
 */
export function manualSafetyStatementPart(entry: ManualSafetyStatementEntry): InteractionPart {
  const where = [entry.sourceTitle, entry.page !== null ? `p. ${entry.page}` : null].filter(Boolean).join(", ");
  const statement = dehyphenatePdfWarningText(entry.statement);
  return {
    type: "safety_notice",
    notice: {
      severity: "warning",
      message: `${entry.marker}: ${statement}${where ? ` (${where})` : ""}`,
      trigger: MANUAL_SAFETY_STATEMENT_TRIGGER,
    },
  };
}

/** Persisted `{kind:"identity_dispute"}` marker (086 §3). `splitEvidence` drops
 *  it (no docId, not a typed entry it knows), so it is detected here. */
export function hasIdentityDispute(evidence: readonly unknown[]): boolean {
  return evidence.some(
    (e) => typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "identity_dispute",
  );
}

/**
 * The persisted `{kind:"identity_proposal", manufacturer, model, ...}` entry
 * (#4120/#4175), or null. `splitEvidence` drops it the same way it drops
 * `identity_dispute` — no `docId`, not a typed entry it knows — so it is read
 * straight off the raw evidence array here, same pattern as
 * `hasIdentityDispute` above. chat/route.ts persists this entry on EVERY
 * reply path (answered and abstained), so reloading preserves the card.
 */
export function identityProposalOf(evidence: readonly unknown[]): IdentityProposal | null {
  for (const e of evidence) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (r.kind !== "identity_proposal") continue;
    if (typeof r.manufacturer !== "string" || typeof r.model !== "string") continue;
    return {
      manufacturer: r.manufacturer,
      model: r.model,
      ...(typeof r.catalogNumber === "string" && r.catalogNumber ? { catalogNumber: r.catalogNumber } : {}),
      ...(typeof r.offeredNumber === "string" && r.offeredNumber ? { offeredNumber: r.offeredNumber } : {}),
    };
  }
  return null;
}

/**
 * A completed live stream → the assistant turn's parts, in the shell's order:
 * text, sources, basis, machine/visual evidence, safety, follow-ups, error.
 * Honesty rules carried from the classic web notebook:
 *  - `sawStatus === false` is a TRUNCATION: keep the partial text, claim
 *    nothing (no citations, no basis, no follow-ups) and end in an error part.
 *  - `status === "error"` with text is a stop; without text a provider failure.
 *  - `status === "insufficient_evidence"` renders the abstention text only.
 */
/**
 * #4687 — the assistant turn while the stream is still open: the server's latest stage in
 * plain words until the first answer text arrives, then only the text (progress is never
 * mixed into the answer, its persistence, or its citations).
 */
export function livePartsWhileRunning(
  content: string,
  progress: ProgressStage | undefined,
  component?: { expected: boolean; label: string | null },
): InteractionPart[] {
  // A turn asked under a component holds its text until the stream has named the
  // component, so no answer is ever on screen without the component it is about.
  const held = component?.expected === true && !component.label;
  if (content && !held) return safetyFirst(withComponentAttribution([{ type: "text", text: content }], component?.label));
  return progress ? [{ type: "progress", stage: progress }] : [];
}

export function partsFromStream(
  result: StatusAwareStreamResult,
  opts: { stopped?: boolean; turnId: string; requestId?: string; notebookDocIds?: readonly string[]; componentLabel?: string | null; confirmedIdentity?: HubNotebookMeta["confirmedIdentity"]; hasMachine?: boolean },
): InteractionPart[] {
  const parts: InteractionPart[] = [];
  const truncated = !result.sawStatus;
  const stopped = opts.stopped === true;
  const nonAnswer = truncated || stopped || result.status === "error";
  const incidentPrefix = result.incidentNotice && result.incidentNotice.message + "\n\n";
  const body = incidentPrefix && result.content.startsWith(incidentPrefix) ? result.content.slice(incidentPrefix.length) : result.content;
  const text =
    body ||
    (!nonAnswer && result.status === "insufficient_evidence"
      ? result.statusMessage?.trim() || (result.visualEvidence ? PHOTO_ABSTENTION_COPY : GENERIC_ABSTENTION_COPY)
      : "");

  if (result.incidentNotice) parts.push(incidentNoticePart(result.incidentNotice));
  if (text) parts.push({ type: "text", text });
  // A safety frame is an authoritative server determination even when the
  // stream loses its terminal status. Preserve that warning while continuing
  // to suppress every evidence claim on the truncated path.
  if ((truncated || stopped) && result.safetyNotice) parts.push(safetyNoticePart(result.safetyNotice));

  if (!nonAnswer) {
    if (result.identityProposal) {
      const priorOutcome = opts.confirmedIdentity
        ? (sameManufacturerModel(result.identityProposal, opts.confirmedIdentity) ? "confirmed" : "superseded")
        : undefined;
      // #6104 r1 F2: the send's request id, which the saved copy carries too, keeps a tick.
      parts.push({ type: "identity_proposal", ...result.identityProposal, ...(priorOutcome ? { priorOutcome } : {}), ...(opts.requestId ? { tickKey: opts.requestId } : {}) });
    }
    for (const c of result.citations) parts.push({ type: "source", source: sourceFor(c, opts.turnId, opts.requestId) });
    if (result.basis) {
      parts.push(basisPart(result.basis, result.citations, opts.notebookDocIds, opts.hasMachine !== false, result.weakEvidence));
    }
    if (result.machineEvidence) parts.push(machineEvidencePart(result.machineEvidence));
    if (result.visualEvidence) parts.push(visualObservationPart(result.visualEvidence));
    if (result.safetyNotice) parts.push(safetyNoticePart(result.safetyNotice));
    // #3841: the live directive arrives on the evidence frame as
    // `hazardNotice`; it classifies as a warning through the same rule the
    // hydrated row uses, so live and reloaded turns render identically.
    if (result.hazardNotice) parts.push(safetyNoticePart(result.hazardNotice));
    // #6013: the manual's own warning, in the slot `turnsFromPersisted` gives it.
    if (result.manualSafetyStatement) parts.push(manualSafetyStatementPart(result.manualSafetyStatement));
    if (result.followups.length) parts.push({ type: "followups", suggestions: result.followups });
    return safetyFirst(withComponentAttribution(parts, opts.componentLabel));
  }

  if (stopped) {
    parts.push({ type: "error", error: { code: "stopped", message: "Stopped before the answer completed.", retryable: false } });
  } else if (truncated) {
    parts.push({
      type: "error",
      error: { code: "provider_failure", message: "The answer ended before it completed.", retryable: true },
    });
  } else {
    // Only the server's technician copy for provider exhaustion (#4356) is shown
    // verbatim; other status messages ("see server logs") are operator text.
    const serverMessage = result.statusMessage?.trim();
    if (serverMessage && PROVIDER_FAILURE_MESSAGES.has(serverMessage)) {
      parts.push({
        type: "error",
        error: { code: "provider_failure", message: serverMessage, retryable: false },
      });
    } else {
      parts.push({ type: "error", error: { code: "provider_failure", message: "The answer could not be completed.", retryable: true } });
    }
  }
  return safetyFirst(withComponentAttribution(parts, opts.componentLabel));
}

/**
 * Lifecycle precedence: stopped > truncated/failed > safety_stop > completed.
 * `safety_stop` is FIRST-CLASS in the interaction contract (Codex #3839 F2): a
 * refusal on a hazardous request is not an answered turn, even though the
 * stream ended with an ordinary status frame, so completed-answer actions
 * (copy / regenerate / feedback) must not treat it as one.
 */
export function lifecycleFromStream(result: StreamResult, opts: { stopped?: boolean } = {}): Lifecycle {
  if (opts.stopped) return "stopped";
  if (!result.sawStatus) return "failed";
  if (result.status === "error") return "failed";
  return result.safetyNotice && isTerminalSafetyNotice(result.safetyNotice) ? "safety_stop" : "completed";
}

/**
 * A persisted turn keeps the machine context it was SERVED with, not the
 * notebook's current binding (Codex #3839 Spec P1: rebinding a notebook must
 * not make old turns appear to concern the new machine). Prefer the row's
 * equipment snapshot (081): document-only answers need no telemetry packet.
 * Older history servers/rows can fall back to `machine_evidence.assetId`.
 * With neither record, the turn stays `not_applicable`. The binding is
 * called confirmed only when it is the notebook's CURRENT confirmed asset —
 * a row from a since-rebound machine is shown, never re-authorized.
 */
export function persistedMeta(
  meta: HubNotebookMeta,
  machineEvidence: readonly Pick<MachineEvidenceEntry, "assetId">[],
  recordedEquipmentEntityId?: string | null,
): HubNotebookMeta {
  const servedAssetId = (recordedEquipmentEntityId || machineEvidence[0]?.assetId) ?? null;
  if (!servedAssetId) return { ...meta, asset: null, identityConfirmed: false };
  // Migration 081 stores opaque TEXT keys, resolved with exact SQL equality.
  // UUID-looking keys are not a license to merge differently cased identities.
  const current = meta.asset && meta.asset.id === servedAssetId ? meta.asset : null;
  return {
    ...meta,
    asset: current ?? { id: servedAssetId, name: servedAssetId },
    identityConfirmed: current !== null && meta.identityConfirmed
      && machineEvidence.every((entry) => entry.assetId === servedAssetId),
  };
}

/** A persisted GET row → its two turns (question, answer). STOPPED-TURN CONTRACT
 *  (STRM-2): `answerStatus==="error"` with text is a stopped turn (partial shown,
 *  no citations/basis/evidence); with null text it is the provider-failure copy. */
export function turnsFromPersisted(row: PersistedTurn & { createdAt?: string }, meta: HubNotebookMeta): InteractionTurn[] {
  const at = row.createdAt ?? meta.capturedAt;
  const stopped = row.answerStatus === "error" && !!row.answerText;
  const disputed = hasIdentityDispute(row.evidence);
  const threadId = threadIdFor(meta);
  const { citations, machineEvidence, visualEvidence } = splitEvidence(row.evidence);
  const context = contextFor(persistedMeta(meta, machineEvidence, row.equipmentEntityId), disputed);
  // All safety entries, not `splitEvidence`'s single slot: a rejected unsafe
  // answer persists the directive AND the violation, and the violation decides.
  const notices = safetyNoticesOf(row.evidence);
  const terminalStop = notices.some(isTerminalSafetyNotice);

  const question: InteractionTurn = {
    id: `${row.id}-q`,
    threadId,
    role: "user",
    // The technician's own photo shows on their own message, as in any chat app.
    parts: [{ type: "text", text: row.question }, ...visualEvidence.map(questionPhotoPart)],
    lifecycle: "completed",
    context,
    createdAt: at,
    updatedAt: at,
  };

  const answerId = answerTurnId(row.id);
  const parts: InteractionPart[] = (row.evidence as readonly unknown[])
    .filter(isIncidentNoticeEntry)
    .map(incidentNoticePart);
  const text =
    row.answerText ??
    (row.answerStatus === "error"
      ? ""
      : row.answerStatus === "insufficient_evidence" && visualEvidence.length > 0
        ? PHOTO_ABSTENTION_COPY
        : GENERIC_ABSTENTION_COPY);
  if (text) parts.push({ type: "text", text });
  if (disputed) parts.push({ type: "identity_dispute" });
  // T2 (#4175): rendered on EVERY reply path (chat/route.ts persists it that
  // way — "the client offers 'Use its manuals' / 'Not this' on an abstained
  // turn too, not only an answered one") — never gated by `stopped`/`error`.
  const proposal = identityProposalOf(row.evidence);
  if (proposal) {
    // Light-review fix (PR #4195): settle against the notebook's CURRENT
    // confirmed identity — `meta` (not `persistedMeta`'s served-context
    // variant used for `context` above), so a rebind AFTER this turn still
    // settles it correctly, never the frozen context this turn was served
    // with.
    const current = meta.confirmedIdentity ?? null;
    const priorOutcome = current ? (sameManufacturerModel(proposal, current) ? "confirmed" : "superseded") : undefined;
    parts.push({ type: "identity_proposal", ...proposal, ...(priorOutcome ? { priorOutcome } : {}), ...(row.clientRequestId ? { tickKey: row.clientRequestId } : {}) });
  }
  if (!stopped && row.answerStatus !== "error") {
    for (const c of citations) parts.push({ type: "source", source: sourceFor(c, answerId, row.clientRequestId) });
    if (row.basis) {
      const weakEvidence = row.answerStatus === "answered" && row.evidence.some(isWeakEvidenceEntry);
      parts.push(basisPart(row.basis, citations, meta.notebookDocIds, Boolean(meta.asset), weakEvidence));
    }
    for (const m of machineEvidence) parts.push(machineEvidencePart(m));
    for (const v of visualEvidence) parts.push(visualObservationPart(v));
    for (const n of notices) parts.push(safetyNoticePart(n));
    // #4508: read off the raw evidence (`splitEvidence` drops unknown kinds).
    // Persisted before the answer streams, so the reload that ends every live
    // send (hub-host `loadDetail`) shows it too.
    const manualStatement = (row.evidence as readonly unknown[]).find(isManualSafetyStatementEntry);
    if (manualStatement) parts.push(manualSafetyStatementPart(manualStatement));
  } else if (stopped) {
    parts.push({ type: "error", error: { code: "stopped", message: "Stopped before the answer completed.", retryable: false } });
  } else {
    // #4374: the persisted provider-exhaustion reason shows the same copy the
    // live turn did. Never retryable: the host's Retry replays the same
    // idempotent request (#4374 Codex R2); a scoped Retry is tracked on #4366.
    // `PersistedTurn.evidence` (guarded legacy type) predates this marker; read it as unknown.
    const failure = (row.evidence as readonly unknown[]).find(isProviderFailureEntry);
    const hygiene = (row.evidence as readonly unknown[]).some(isOutputHygieneFailureEntry);
    const message = failure ? PROVIDER_EXHAUSTION_COPY[failure.reason] : hygiene ? OUTPUT_HYGIENE_STATUS_MESSAGE : "The answer could not be completed.";
    parts.push({ type: "error", error: { code: "provider_failure", message, retryable: false } });
  }

  // Same precedence as `lifecycleFromStream`: a persisted TERMINAL refusal stays a
  // safety_stop; a directive-framed answer completed live and completes here too.
  const lifecycle: Lifecycle = stopped
    ? "stopped"
    : row.answerStatus === "error"
      ? "failed"
      : terminalStop
        ? "safety_stop"
        : "completed";
  // #5504 Codex r2 F1: the saved attribution, never the header (persisted with the turn).
  const attribution = (row.evidence as readonly unknown[]).find(isComponentAttributionEntry);
  const answer: InteractionTurn = {
    id: answerId,
    threadId,
    role: "assistant",
    parts: safetyFirst(withComponentAttribution(parts, attribution?.label)),
    lifecycle,
    context,
    createdAt: at,
    updatedAt: at,
  };
  return [question, answer];
}

/**
 * T2 (#4189 F6) — overlay the notebook's CURRENT manual-search status (the
 * GET route's `manualSearch` field — `currentManualSearchStatus`, computed
 * FRESH on every read, never persisted on a turn) onto the LAST assistant
 * turn's parts, mirroring where the live SSE stream pairs it with that
 * turn's own `identity_proposal` card. This is the "post-turn refresh"
 * render path the PR body's BLOCKED note names: the Hub's live, in-flight
 * stream (`notebook-chat-utils.ts`, guarded legacy presentation) cannot carry
 * this status while a turn is still streaming, so it appears here, once the
 * send completes and `hub-host.tsx` re-loads detail — not before.
 * `status: null` (no acquisition running/recorded, or the flag is off)
 * returns the turns unchanged.
 */
export function withManualSearchStatus(
  turns: readonly InteractionTurn[],
  status: ManualSearchStatus | null,
  /** #5750 r2: the answer this status was read with. A status is only shown
   *  under the answer it was checked against, so a later answer (a streaming
   *  look-alike request) never inherits the project's ready line before a
   *  read that includes it. `null`: the read had no answer, so nothing to
   *  attach to. Omitted: the last assistant turn, as before. */
  anchorTurnId?: string | null,
): InteractionTurn[] {
  if (!status || anchorTurnId === null) return [...turns];
  let lastAssistantIndex = -1;
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]!.role !== "assistant") continue;
    if (anchorTurnId === undefined || turns[i]!.id === anchorTurnId) lastAssistantIndex = i;
  }
  if (lastAssistantIndex === -1) return [...turns];
  const part: InteractionPart = {
    type: "manual_search_status",
    manufacturer: status.manufacturer,
    model: status.model,
    running: status.running,
    ...(status.message ? { message: status.message } : {}),
    ...(status.manualUrl ? { manualUrl: status.manualUrl } : {}),
  };
  return turns.map((t, i) => (i === lastAssistantIndex ? { ...t, parts: [...t.parts, part] } : t));
}

/** #5750 r3: the answer a status shown by the host belongs to — a saved answer
 *  a detail read named (`manualSearchAnswer`), or the send whose live frame
 *  carried it. */
export type StatusOrigin = { readonly turnId: string } | { readonly requestId: string };

/** One key per status the host can show: its search generation and the
 *  machine it names. An origin recorded for one status never places another. */
export function manualStatusKey(s: ManualSearchStatus): string {
  const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return `${s.startedAt ?? ""}|${norm(s.manufacturer)}|${norm(s.model)}`;
}

/** The follow-up suggestions of the answer that just finished streaming, and
 *  the question they answered (#4454). */
export interface SettledFollowups {
  readonly question: string;
  readonly suggestions: readonly string[];
  readonly answerId?: string;
  /** Answer turn ids already in the thread when the send started. */
  readonly answeredBefore: readonly string[];
}

/** The assistant-turn id the host gives a send still being shown live. */
export function liveAnswerTurnId(requestId: string): string {
  return `live-${requestId}-a`;
}

/**
 * #5750 r2 F7 / r3 F11: the status the host shows, placed under the answer it
 * belongs to and nowhere else. A detail read's status goes under the saved
 * answer that read named; a live lookup's under the send that streamed it
 * (the saved row of that send once it is saved). A status with no recorded
 * origin, or whose answer is not in the thread, is not shown — never under
 * the newest or a streaming answer by default.
 */
export function withHostManualStatus(
  turns: readonly InteractionTurn[],
  shown: ManualSearchStatus | null,
  origin: StatusOrigin | null | undefined,
  savedRows: readonly { readonly id: string; readonly clientRequestId?: string | null }[],
): InteractionTurn[] {
  if (!shown || !origin) return [...turns];
  let anchor: string;
  if ("turnId" in origin) anchor = answerTurnId(origin.turnId);
  else {
    const saved = savedRows.find((r) => r.clientRequestId === origin.requestId);
    anchor = saved ? answerTurnId(saved.id) : liveAnswerTurnId(origin.requestId);
  }
  return withManualSearchStatus(turns, shown, anchor);
}

/**
 * #5750 r3: the newest detail read withheld the project's status for this
 * thread (it is about another model, or its subject is out of reach). No
 * status shows then — not the detail's, and not one the host was still
 * following from an earlier read, such as the project's search still running.
 * A lookup this turn starts renders in place in its own answer, not here.
 */
export function manualStatusForThread<S>(visible: S | null, scope: string | null | undefined): S | null {
  return scope ? null : visible;
}

function askedText(turn: InteractionTurn | undefined): string | null {
  if (turn?.role !== "user") return null;
  const text = turn.parts.find((p) => p.type === "text");
  return text?.type === "text" ? text.text.trim() : null;
}

/**
 * #4454 — saved rows never carry follow-up suggestions, so once `hub-host.tsx`
 * re-loads the thread after a stream and drops the live turn, the chips the
 * technician just saw vanished. The host keeps the finished answer's
 * suggestions; this puts them back on the answer that send produced. For
 * older payloads without request IDs, require a unique new answer to the
 * same question. The answer must still be last and have completed. Same overlay shape as
 * `withManualSearchStatus`, applied before it so the order matches the live turn.
 */
export function withSettledFollowups(
  turns: readonly InteractionTurn[],
  settled: SettledFollowups | null,
): InteractionTurn[] {
  if (!settled || settled.suggestions.length === 0) return [...turns];
  const before = new Set(settled.answeredBefore);
  const asked = settled.question.trim();
  let lastAssistantIndex = -1;
  const produced: number[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (t.role !== "assistant") continue;
    lastAssistantIndex = i;
    const matches = settled.answerId ? t.id === settled.answerId : !before.has(t.id) && askedText(turns[i - 1]) === asked;
    if (matches) produced.push(i);
  }
  if (produced.length !== 1 || produced[0] !== lastAssistantIndex) return [...turns];
  const answer = turns[lastAssistantIndex]!;
  if (answer.lifecycle !== "completed" || answer.parts.some((p) => p.type === "followups")) return [...turns];
  const part: InteractionPart = { type: "followups", suggestions: settled.suggestions };
  return turns.map((t, i) => (i === lastAssistantIndex ? { ...t, parts: [...t.parts, part] } : t));
}

export function threadFromPersisted(
  rows: readonly (PersistedTurn & { createdAt?: string })[],
  meta: HubNotebookMeta,
): InteractionThread {
  const turns = rows.flatMap((row) => turnsFromPersisted(row, meta));
  return {
    id: threadIdFor(meta),
    tenantId: meta.tenantId ?? "tenant",
    projectId: projectIdFor(meta),
    notebookId: meta.notebookId,
    ...(meta.asset ? { primaryAssetId: meta.asset.id } : {}),
    title: meta.title,
    mode: "ask",
    visibility: "workspace",
    turns,
    createdAt: rows[0]?.createdAt ?? meta.capturedAt,
    updatedAt: rows[rows.length - 1]?.createdAt ?? meta.capturedAt,
  };
}

/** Citation lookup so the host's own viewer can open the real `EvidenceCitation`
 *  (docId + page + fileId) behind a shell `source` part's id. Keys are the
 *  TURN-SCOPED ids `sourceFor` mints (Codex #3839 F1), so two answers that both
 *  cite "[1]" keep their own evidence and a streaming answer's "[1]" never
 *  replaces a persisted one. `liveTurnId` is the assistant-turn id the host
 *  gives the in-flight exchange; live citations are ignored without it. */
export function citationIndex(
  rows: readonly PersistedTurn[],
  live: readonly EvidenceCitation[] = [],
  liveTurnId: string | null = null,
  liveRequestId?: string,
): ReadonlyMap<string, EvidenceCitation> {
  const index = new Map<string, EvidenceCitation>();
  for (const row of rows) {
    const turnId = answerTurnId(row.id);
    for (const c of splitEvidence(row.evidence).citations) index.set(citationSourceId(c, turnId, row.clientRequestId), c);
  }
  if (liveTurnId) for (const c of live) index.set(citationSourceId(c, liveTurnId, liveRequestId), c);
  return index;
}

// Re-exported so the host does not reach into two modules for the guards.
export { isMachineEvidenceEntry, isSafetyNoticeEntry, isVisualObservationEntry };
