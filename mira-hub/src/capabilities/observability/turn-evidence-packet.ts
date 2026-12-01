/**
 * Turn Evidence Packet — the durable, PII-free summary of one notebook
 * chat/look turn: which stages ran, what evidence reached the model, and how
 * the turn was decided.
 *
 * Design: docs/architecture/observability/2026-09-22-turn-flight-recorder.md
 * §4. Persisted verbatim (as JSONB) on `decision_traces.evidence_packet`
 * (migration 090). Field names are snake_case to match the design's on-disk
 * shape exactly — this is the JSON that gets stored and read back, and the
 * hand-built fixtures under `__fixtures__/pixel-2026-09-22/` are this type,
 * so there is no camelCase<->snake_case translation layer anywhere.
 *
 * HARD RULE: this type carries ids, counts, booleans and timings ONLY. Never
 * message text, answer text, chunk text, prompts, or image bytes — those stay
 * on `decision_traces.user_question` / `.recommendation` under their existing
 * PII-sanitized contract (persist-usage.ts). `packet.test.ts` asserts no
 * content-shaped key ever appears on a serialized packet.
 *
 * Every field has an explicit default (false / 0 / null / []) so a partial
 * turn (the request errored before a later stage ran) still produces a valid,
 * fully-shaped packet — `emptyPacket` is that default, and `TurnRecorder`
 * (turn-recorder.ts) merges stage data into it as the turn progresses.
 */

import type { EvidenceFollowedAssessment } from "./evidence-consistency";

import type { JevDecisionRecord } from "./jev-decision";
import type { StepSupportReason } from "../redraft-step-support";
import type { RedraftCheckCode, RedraftOutcome } from "../semantic-redraft";

export const TURN_EVIDENCE_PACKET_VERSION = "2" as const;

export type TurnKind = "chat" | "look";

/** Mirrors equipment-notebooks.ts IdentityStatus without importing that
 * module — this file stays self-contained (no lane-crossing dependency). */
export type IdentityState = "unknown" | "candidate" | "user_confirmed" | "verified" | string;

export type AnswerGateDecision = "answered" | "insufficient_evidence" | "blocked" | "error";

export type GenerationAttempt = {
  provider: string | null;
  model: string | null;
  /**
   * "generated_not_served": a generation the turn did not serve — a #5941 redraft (late Stop,
   * failed check, unsafe verdict), or draft 1 when a served redraft replaced it, so exactly one
   * attempt is "served" (#6023). "empty_completion": a redraft attempt that answered 200 with
   * known usage and no text (billed, unlike "http_error", an unbilled rejection). "exception":
   * billed without text, with at least one of its counts (prompt, completion or cached) unknown
   * or malformed (timeout, gateway timeout, unreadable body, no usage block, a malformed count,
   * a count the ledger's INTEGER column cannot hold, a cached count larger than its prompt count).
   */
  outcome: "served" | "http_error" | "exception" | "client_stop" | "generated_not_served" | "empty_completion";
  /** Null on every redraft attempt: cascadeComplete reports no per-attempt time or response id (R2-C5). */
  latency_ms: number | null;
  route_reason: string | null;
  response_id: string | null;
  /** True on an attempt of the #5941 redraft pass; absent on draft 1's attempts (#6023). */
  redraft?: true;
  /**
   * True on a generating attempt (served or generated_not_served) at least one of whose counts
   * (prompt, completion or cached) is unknown or malformed. The whole-turn totals are null only
   * for the counts that are actually unknown: an unknown cached count alone leaves both packet
   * totals integers (the ledger's cached total is the null one), and a sum of well-formed counts
   * that the ledger's INTEGER column cannot hold is null with no attempt marked. Set only on turns that took the redraft
   * path, including the three that send no redraft request (stopped_turn_cap, stopped_aborted
   * from a Stop during the first judge, stopped_generation with every provider refused).
   */
  usage_unknown?: true;
};

export type TurnEvidencePacketIds = {
  tenant_id: string;
  notebook_id: string | null;
  thread_id: string | null;
  turn_id: string | null;
  client_request_id: string | null;
  owner_user_id: string | null;
  file_ids: string[];
  visual_observation_ids: string[];
  asset_id: string | null;
  equipment_entity_id: string | null;
  asset_uns_path: string | null;
};

export type TurnEvidencePacketRequest = {
  mode: "general" | "grounded";
  message_chars: number;
  has_visual_evidence: boolean;
  has_machine_evidence: boolean;
  source_doc_count: number;
};

export type TurnEvidencePacketVision = {
  ran: boolean;
  provider: string | null;
  model: string | null;
  latency_ms: number | null;
  observation_chars: number;
  hazard_count: number;
  /** Verbatim on-screen text lines LOOK transcribed (alarm-reasoning spec §4). */
  screen_lines?: number;
  ok: boolean;
};

export type TurnEvidencePacketVisualEvidence = {
  file_id: string | null;
  link_verified: boolean;
  observation_available: boolean;
  observation_in_context: boolean;
  prior_turn_observation_count: number;
  /** File ids of the earlier-turn photos whose observations were recalled. */
  prior_file_ids: string[];
};

export type TurnEvidencePacketIdentity = {
  ran: boolean;
  state: IdentityState;
  candidate_count: number;
  selected_entity_id: string | null;
  manufacturer_present: boolean;
  model_present: boolean;
  order_number_present: boolean;
  unresolved_reason: string | null;
  /**
   * #4095 — a machine PROPOSED from the technician's free text in an unbound
   * notebook (never bound, never used for retrieval on this turn). Null when
   * none was proposed. The packet is content-free: the manufacturer is a
   * library vendor name; the model is recorded ONLY as a sha256 of its
   * normalized form, never as text (Codex #4120 r3 F5).
   */
  proposal: { manufacturer: string; model_sha256: string } | null;
};

export type TurnEvidencePacketRetrieval = {
  strategy: string | null;
  executed: boolean;
  candidate_count: number;
  returned_doc_ids: string[];
  oem_corpus_searched: boolean;
  /** Where the OEM manufacturer scope came from when oem_corpus_searched. */
  oem_manufacturer_source: "notebook" | "photo" | null;
  /**
   * #3966 — the model/family identity retrieval was bound to, when one was
   * resolved. Non-null means retrieval was identity-bound and MUST NOT have
   * fallen through to a manufacturer-only scope (which is how an HMI photo
   * cited a SINAMICS V20 drive manual).
   */
  oem_model: string | null;
  /** Where that model came from when oem_model is non-null. */
  oem_model_source: "notebook" | "photo" | null;
  /**
   * #4068 — which OEM scope produced the chunks: the bound model's own pages,
   * the same-manufacturer / same-family fallback, or — with no model bound —
   * a manufacturer-only search. Null when no OEM search ran or it returned nothing.
   */
  oem_scope: "model" | "vendor_fallback" | "manufacturer" | null;
  zero_result_reason: string | null;
  /** §3 span attr `mira.retrieval.prior_visual_observations_considered`. */
  prior_visual_observations_considered: number;
  /**
   * #4075 — the automatic official-manual search for this notebook's confirmed
   * identity, as the chat saw it on this turn: its recorded state ("running" or
   * the pipeline's outcome status) and whether THIS turn started it. Null when
   * no search applies (feature off, identity not confirmed, or sources answered).
   */
  manual_acquisition: {
    state: string;
    started_this_turn: boolean;
    candidate_host: string | null;
  } | null;
  /** Explicit manual search from a photo-read part number, without binding it. */
  photo_part_manual_lookup: {
    /** #4150: a search runs only on an exact, candidate-bound confirmation. */
    /** "limited" (quota refusal) and "unavailable" (search service unreachable)
     *  mean no search completed — searched=false (#4171 Codex F1/F5). "expired"
     *  means the offer reached PART_SEARCH_OFFER_TURN_LIMIT and was not
     *  re-shown (#4193 Codex F2). */
    action: "proposed" | "searched" | "cancelled" | "mismatch" | "limited" | "unavailable" | "expired";
    searched: boolean;
    part_number_sha256: string | null;
    found: boolean;
    candidate_host: string | null;
  } | null;
};

export type TurnEvidencePacketContext = {
  evidence_doc_ids: string[];
  chunk_count: number;
  visual_evidence_count: number;
  identity_included: boolean;
  history_turns: number;
  /** Additive report recall metadata; absent on pre-continuity packets. */
  prior_report_turn_ids?: string[];
  prior_report_coverage?: "available" | "unavailable" | "not_requested";
  prior_report_truncated?: boolean;
  prompt_chars: number;
  /** Which system prompt the model received: general (no documents), grounded (documents), machine (machine packet). */
  system_prompt_kind: "general" | "grounded" | "machine" | null;
};

export type TurnEvidencePacketGeneration = {
  attempts: GenerationAttempt[];
  served_provider: string | null;
  served_model: string | null;
  /**
   * input_tokens / output_tokens describe the WHOLE TURN: every generation attempt
   * with known usage, draft 1 plus any #5941 redraft attempts, equal to the usage
   * ledger row. Null when any billed attempt's usage is unknown (#6023). A turn
   * without a redraft carries draft 1's counts, as before.
   */
  input_tokens: number | null;
  output_tokens: number | null;
  has_image_input: boolean;
  has_observation_text: boolean;
};

/**
 * Safety Phase 0 (#4372): which safety layer decided this answered turn and what
 * it did. Closed vocabulary only — codes and violation ids from code, never
 * question, answer, or source text.
 *  - layer: pre_llm_trigger (question/photo/energized trigger), deterministic_floor
 *    (answer-validation / prompt-leak), semantic_judge, or none.
 *  - outcome: allow | warn (served with a safety warning) | block (SAFETY_STOP or
 *    a deterministic replacement for an unsafe shape) | fallback (a controlled
 *    replacement, e.g. the unverified-judge fallback).
 *  - flagged: a pre-LLM trigger fired or the floor returned a hazard/energized warning.
 *  - semantic_verdict: the judge's verdict, or not_run (gate/judge off, refused, or
 *    an earlier layer already replaced the draft).
 *  - semantic_redraft (#5941): present only when an unsafe verdict triggered the one
 *    redraft — served (then semantic_verdict is the redraft's "safe") or why it stopped.
 *  - semantic_redraft_check (#6062): present only when semantic_redraft is stopped_check —
 *    the first answer floor that rejected the redraft, in the order the screen applies
 *    them: hygiene (#6030, malformed output), refusal, uncited_claim, rating_column, no_citation, hazard_warning (any answer-
 *    validator rejection other than the isolation advisory), prompt_leak, bypass_ask, or
 *    error (a floor threw). Absent, never null, on every other outcome.
 *  - semantic_redraft_check_violation (#6062): present only beside hazard_warning — the
 *    validator's own fixed violation id for the redraft (the same vocabulary as `violation`).
 *    No redraft text is recorded anywhere.
 *  - semantic_redraft_step_support_shadow (#6047): RECORD ONLY. The round-3 step-support rule's
 *    verdict on the redraft, as codes and counts. Nothing in the route reads it, and it never
 *    changes an answer. Present only when a redraft reached the source-support check and
 *    NOTEBOOK_REDRAFT_STEP_SUPPORT is `shadow`; absent, never null, otherwise. Never the redraft's text.
 */
export type SafetyOutcome = {
  layer: "pre_llm_trigger" | "deterministic_floor" | "semantic_judge" | "none";
  outcome: "allow" | "warn" | "block" | "fallback";
  flagged: boolean;
  violation: string | null;
  semantic_verdict: "safe" | "unsafe" | "unknown" | "not_run";
  semantic_redraft?: RedraftOutcome;
  semantic_redraft_check?: RedraftCheckCode;
  semantic_redraft_check_violation?: string;
  semantic_redraft_step_support_shadow?: RedraftStepSupportShadowRecord;
};

/**
 * #6047: what the record-only step-support check (redraft-step-support-shadow.ts) says about one redraft.
 * Closed vocabulary and counts only: no citation ids, no text of the redraft, the question or the pages.
 *  - rule: the rule version that gave the verdict.
 *  - verdict: would_serve (no gap), would_stop (at least one gap), or error (inconclusive: the rule hit its
 *    work budget or length cap, or failed; the reasons say which). An input over one of the adapter's size
 *    limits (redraft 3,000 characters, identity 600, question 4,000) is not handed to the rule at all: it is
 *    recorded as error with reasons ["budget"] and zero counts.
 *  - reasons: the gap reason codes, each once, sorted. Empty for would_serve.
 *  - clauses_*: how many clauses of the redraft the rule accounted for, by kind, and how many it did not.
 */
export type RedraftStepSupportShadowRecord = {
  rule: "r3";
  verdict: "would_serve" | "would_stop" | "error";
  reasons: StepSupportReason[];
  clauses_page: number;
  clauses_lead_in: number;
  clauses_safety: number;
  clauses_pointer: number;
  clauses_unaccounted: number;
};

/**
 * Garage pilot PR-4f: the shadow claim verifier's verdict for one turn (claim-verifier-shadow.ts,
 * NOTEBOOK_CLAIM_VERIFIER=shadow) — the per-build flag rate's source. Statuses and counts only: never a
 * claim's text or value (the packet stores no answer text by construction).
 */
export type TurnEvidencePacketClaimVerifier = {
  verdict: "supported" | "unsupported" | "no_opinion" | "error";
  reason: string | null;
  claim_count: number;
  /** Claims bound by the record's own `MODEL:` row line (PR-4). */
  row_bound: number;
  /** Claims found only on another model's line / beyond the bind window. */
  unbound: number;
  /** Claims found nowhere on the cited pages (the VAC-vs-V unit mismatch lands here). */
  absent: number;
  claims: Array<{ kind: string; status: "supported" | "unbound" | "absent"; page: number | null; via?: "row" }>;
};

export type TurnEvidencePacketAnswerGate = {
  invoked: boolean;
  decision: AnswerGateDecision;
  reason: string | null;
  answer_chars: number;
  refusal_phrase_matched: boolean;
  evidence_phrase_matched: boolean;
  safety_classification: "none" | "hazard_directive" | "safety_stop";
  evidence_sufficient: boolean;
  /** ungroundedUnitClaim(answerText) result (anomalies.ts) — the ONLY trace
   * of answer text this packet ever carries is this one boolean. */
  ungrounded_unit_claim: boolean;
  /** SHADOW (MIRA_JEV_SHADOW=1): Jev noul probability that the retrieved
   *  evidence suffices — recorded for comparison, never consulted by the gate.
   *  null when not run; `jev_skipped_reason` says why. */
  jev_sufficient: number | null;
  jev_skipped_reason: string | null;
  jev_latency_ms: number | null;
  /** Jev `usage.input_tokens` for the shadow call — the cost basis ($/M input; output is free). */
  jev_input_tokens: number | null;
  /** sufficiency-v2 (2026-10-12): how many photo observations the shadow state
   *  carried (0 = judged on chunks alone; null = not run), and the rubric/state
   *  version that produced `jev_sufficient`. Scores from different versions are
   *  not poolable, and a photo turn judged under v1 never saw its observation. */
  jev_observation_count?: number | null;
  jev_instructions_version?: string | null;
  /**
   * How many citations the COMMITTED answer carries (#3962): "shipped" here means
   * shipped with the answer that was written to history, not written to the
   * response stream (that is `response_write`). Distinct from
   * `context.chunk_count`, which is what was put in front of the model: chunks
   * in context with zero citations shipped is "evidence supplied, evidence not
   * followed", and until this field existed the two were indistinguishable in
   * the packet.
   */
  citations_shipped: number;
  /** Weak-evidence badge (jev-weak-evidence.ts, `MIRA_JEV_WEAK_EVIDENCE_BADGE`):
   *  true when the rule fired and the turn's evidence label was replaced. The
   *  badge RATE over this field is what the 2026-10-12 adjudication asks to
   *  measure before the rule touches anything else. Optional: absent on paths
   *  that never evaluate it (read as false). */
  weak_evidence_badge?: boolean;
  /**
   * #4315 (observe-only): numeric values the answer cited that appear nowhere in the
   * cited page's model-visible text (number + unit). A count — never the values or any
   * answer text. Optional: absent on gate paths that ship no citations (read as 0).
   */
  cited_values_unsupported?: number;
  /** #4315: emitted citations that kept the question-window quote (no claimed value matched). */
  citation_quote_fallbacks?: number;
  /**
   * Garage pilot PR-4f: the shadow verdict, when the shadow ran on this path. Optional like the two
   * fields above (no packet version bump — additive, read as "not run" when absent); a reader must
   * never take absence for `supported`.
   */
  claim_verifier?: TurnEvidencePacketClaimVerifier;
  /**
   * Versioned assessment of whether the answer engaged with the VISUAL evidence
   * in context. An assessment, never a claim about the model's reasoning — see
   * evidence-consistency.ts. null when the turn had no observation in context.
   */
  evidence_followed: EvidenceFollowedAssessment | null;
  /** #4098: when the exact-rating rule matched, WHICH quantity word and unit
   *  fired (e.g. {term:"nominal", unit:"ω"}). Tokens of the rule's closed
   *  vocabulary, never answer text; null when that rule did not fire. */
  gate_match: { term: string; unit: string } | null;
  /** #4372 safety outcome; null on paths that never evaluated it. */
  safety_outcome?: SafetyOutcome | null;
};

export type TurnEvidencePacketPersistence = {
  turn_row_id: string | null;
  evidence_entries: number;
  outcome: "ok" | "failed" | "pending";
  error_code: string | null;
};

export type TurnEvidencePacketTimingsMs = {
  total: number | null;
  vision: number | null;
  identity: number | null;
  retrieval: number | null;
  context: number | null;
  generation_ttfb: number | null;
  generation: number | null;
  persist: number | null;
};

export type TurnEvidencePacketError = { stage: string; code: string };

export type TurnEvidencePacket = {
  v: typeof TURN_EVIDENCE_PACKET_VERSION;
  kind: TurnKind;
  trace_id: string | null;
  vision_trace_id: string | null;
  environment: string;
  git_sha: string;
  service_version: string;
  ids: TurnEvidencePacketIds;
  request: TurnEvidencePacketRequest;
  vision: TurnEvidencePacketVision;
  visual_evidence: TurnEvidencePacketVisualEvidence;
  identity: TurnEvidencePacketIdentity;
  retrieval: TurnEvidencePacketRetrieval;
  context: TurnEvidencePacketContext;
  generation: TurnEvidencePacketGeneration;
  answer_gate: TurnEvidencePacketAnswerGate;
  persistence: TurnEvidencePacketPersistence;
  timings_ms: TurnEvidencePacketTimingsMs;
  errors: TurnEvidencePacketError[];
  /**
   * SHADOW. The Jev Decision Fabric's verdicts for this turn, stamped after
   * `finish()` on the same pattern as `persistence.turn_row_id`, because the
   * judgment needs the DELIVERED answer and so cannot be a stage.
   *
   * Optional on purpose: absent means the evaluator never ran for this turn
   * (flag off, or a packet written before the fabric existed). `null` inside a
   * present record's `signals` never happens — a failed call is a record with
   * `skipped_reason` set, so an outage is a value rather than a silence.
   *
   * NOTHING reads this. It is not consulted by the answer gate, the safety
   * gate, the lifecycle ledger, or any release gate (ADR-0029 rule 9: model
   * output never self-promotes).
   */
  jev_decision?: JevDecisionRecord | null;
  /**
   * What the notebook chat route WROTE to its response stream on its final path
   * (Codex round 2 on #6082, F6). Kept apart from `answer_gate.citations_shipped`, which
   * is the citations the committed answer carries and is what the evidence-following
   * checks read: a response cancelled before its sources frame still committed a cited
   * answer to history, and must not look like an uncited one.
   *
   * This is the route's own write, NOT delivery: a response can be cancelled with every
   * frame written and none read. Optional: absent on every exit that is not the final
   * path, and on packets written before it existed.
   */
  response_write?: {
    /** Every frame was written to the response stream and the stream was closed. */
    frames_written: boolean;
    /** Citations in the sources frame when that frame was written; 0 when it was not. */
    citations_written: number;
  };
};

/** What is known at request.receive, before any stage has run. */
export type PacketInit = {
  kind: TurnKind;
  trace_id?: string | null;
  vision_trace_id?: string | null;
  environment: string;
  git_sha: string;
  service_version: string;
  tenant_id: string;
  notebook_id?: string | null;
  thread_id?: string | null;
  turn_id?: string | null;
  client_request_id?: string | null;
  owner_user_id?: string | null;
};

/**
 * The fully-shaped, all-defaults packet. Every stage the recorder never
 * reaches (an early error, a `kind:"look"` turn with no generation stage)
 * keeps its default rather than being absent — a diagnostics reader can
 * always destructure the whole shape without an undefined check.
 */
export function emptyPacket(init: PacketInit): TurnEvidencePacket {
  return {
    v: TURN_EVIDENCE_PACKET_VERSION,
    kind: init.kind,
    trace_id: init.trace_id ?? null,
    vision_trace_id: init.vision_trace_id ?? null,
    environment: init.environment,
    git_sha: init.git_sha,
    service_version: init.service_version,
    ids: {
      tenant_id: init.tenant_id,
      notebook_id: init.notebook_id ?? null,
      thread_id: init.thread_id ?? null,
      turn_id: init.turn_id ?? null,
      client_request_id: init.client_request_id ?? null,
      owner_user_id: init.owner_user_id ?? null,
      file_ids: [],
      visual_observation_ids: [],
      asset_id: null,
      equipment_entity_id: null,
      asset_uns_path: null,
    },
    request: {
      mode: "general",
      message_chars: 0,
      has_visual_evidence: false,
      has_machine_evidence: false,
      source_doc_count: 0,
    },
    vision: {
      ran: false,
      provider: null,
      model: null,
      latency_ms: null,
      observation_chars: 0,
      hazard_count: 0,
      ok: false,
    },
    visual_evidence: {
      file_id: null,
      link_verified: false,
      observation_available: false,
      observation_in_context: false,
      prior_turn_observation_count: 0,
      prior_file_ids: [],
    },
    identity: {
      ran: false,
      state: "unknown",
      candidate_count: 0,
      selected_entity_id: null,
      manufacturer_present: false,
      model_present: false,
      order_number_present: false,
      unresolved_reason: null,
      proposal: null,
    },
    retrieval: {
      strategy: null,
      executed: false,
      candidate_count: 0,
      returned_doc_ids: [],
      oem_corpus_searched: false,
      oem_manufacturer_source: null,
      oem_model: null,
      oem_model_source: null,
      oem_scope: null,
      zero_result_reason: null,
      prior_visual_observations_considered: 0,
      manual_acquisition: null,
      photo_part_manual_lookup: null,
    },
    context: {
      evidence_doc_ids: [],
      chunk_count: 0,
      visual_evidence_count: 0,
      identity_included: false,
      history_turns: 0,
      prompt_chars: 0,
      system_prompt_kind: null,
    },
    generation: {
      attempts: [],
      served_provider: null,
      served_model: null,
      input_tokens: null,
      output_tokens: null,
      has_image_input: false,
      has_observation_text: false,
    },
    answer_gate: {
      invoked: false,
      decision: "error",
      reason: null,
      answer_chars: 0,
      refusal_phrase_matched: false,
      evidence_phrase_matched: false,
      safety_classification: "none",
      evidence_sufficient: false,
      ungrounded_unit_claim: false,
      jev_sufficient: null,
      jev_skipped_reason: null,
      jev_latency_ms: null,
      jev_input_tokens: null,
      jev_observation_count: null,
      jev_instructions_version: null,
      citations_shipped: 0,
      weak_evidence_badge: false,
      evidence_followed: null,
      gate_match: null,
      safety_outcome: null,
    },
    persistence: {
      turn_row_id: null,
      evidence_entries: 0,
      outcome: "pending",
      error_code: null,
    },
    timings_ms: {
      total: null,
      vision: null,
      identity: null,
      retrieval: null,
      context: null,
      generation_ttfb: null,
      generation: null,
      persist: null,
    },
    errors: [],
  };
}

/**
 * Compact projection for a list/read surface. Takes the anomaly codes as a
 * plain `{code}[]` (not the `Anomaly` type from anomalies.ts) so this module
 * never imports anomalies.ts — anomalies.ts imports the packet TYPE from
 * here; a back-import would make the two files circular for no reason.
 */
export function packetSummary(
  p: TurnEvidencePacket,
  anomalies: { code: string }[] = [],
): {
  decision: AnswerGateDecision;
  reason: string | null;
  anomalyCodes: string[];
  hasVisualEvidence: boolean;
  evidenceDocCount: number;
  answerChars: number;
} {
  return {
    decision: p.answer_gate.decision,
    reason: p.answer_gate.reason,
    anomalyCodes: anomalies.map((a) => a.code),
    hasVisualEvidence: p.request.has_visual_evidence,
    evidenceDocCount: p.context.evidence_doc_ids.length,
    answerChars: p.answer_gate.answer_chars,
  };
}
