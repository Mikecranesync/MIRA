/**
 * notebook-manual-acquisition — when a technician CONFIRMS a machine's identity,
 * look for that machine's official manual in the background and remember the
 * outcome on the notebook (#4075).
 *
 * The search itself is acquireManualForIdentity (the nameplate confirm route's
 * pipeline, unchanged): discovery, hardened download, ingest, and an
 * applicability check against the document's own text. A manual only enters
 * chat when that check verifies it; otherwise it is attached disabled for the
 * technician to review.
 *
 * Why background: discovery alone may take up to a minute, and the notebook
 * create response and chat decline both answer immediately. The outcome is
 * recorded in equipment_notebooks.manual_acquisition (migration 100), which the
 * chat reads to answer honestly and to avoid repeating a search it already ran
 * for the same identity.
 *
 * Identity comes only from the notebook's own confirmed fields, never from the
 * technician's free text (UNS-gate doctrine). Everything here fails open: a
 * missing column (prod applies migrations after merge), a database error, or a
 * disabled flag means "no automatic search", never a failed request.
 */
import { isPublicHttpsUrl, isBlockedHost } from "@/lib/safe-download";
import { withTenantContext } from "@/lib/tenant-context";
import type { NotebookSource } from "@/lib/equipment-notebooks";
import type { ManualSearchStatus } from "../../../packages/factorylm-interaction/src";
import type { CandidateTrail } from "@/lib/manual-discovery";
import { attachFileToTargetsTx } from "@/lib/workspace-files";
import type { SpanContext } from "@opentelemetry/api";
import {
  acquireManualForIdentity,
  type ManualAcquisitionOutcome,
  type ManualAcquisitionInput,
  type PersistedSource,
  type SourceStateWriter,
} from "@/capabilities/manual-acquisition";
import { MANUAL_SEARCH_LIMIT_COPY, MANUAL_SEARCH_UNAVAILABLE_COPY } from "@/capabilities/manual-search-copy";
import { reviewedManualFor } from "@/capabilities/reviewed-manual-library";
import { exactManualIdentity, makerFromText, makerGroupsNamedIn } from "@/capabilities/candidate-identity";
import { returnsToRecord } from "@/capabilities/conversation-subject";
import { familyCovers, modelIdentitiesInText } from "@/capabilities/model-token";
import { isRatingToken, modelNumbersIn } from "@/capabilities/manual-applicability";
import { foldForDetection } from "@/capabilities/detection-fold";
import { normalizeManufacturer } from "@/lib/manufacturerNormalize";
import { recordConfirmedNumber } from "@/capabilities/confirmed-numbers";
import { panelOrderNumberPairs } from "@/capabilities/identity-proposal";

/** A running claim older than this is treated as abandoned (container restart). */
export const STALE_RUNNING_MINUTES = 10;
/**
 * A search that failed because the discovery service was unavailable is retried
 * — but no sooner than this, so a down service is not hammered once per chat
 * turn (Codex #4118 r7 F12). Every other finished outcome is final for its key.
 */
export const UNAVAILABLE_RETRY_MINUTES = 30;
/** At most this many automatic retries per identity; after that the outcome stands. */
export const MAX_AUTOMATIC_RETRIES = 3;

/** safe-download rejections that say nothing about the file — only that it could not be fetched right now. */
const TRANSIENT_DOWNLOAD_REASONS = new Set(["timeout", "network_error"]);
/** HTTP statuses that mean "try again later", not "no such file" (Codex #4118 r11 F15). */
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export type AcquisitionState = "running" | ManualAcquisitionOutcome["status"];

export interface AcquisitionRecord {
  key: string;
  state: AcquisitionState;
  started_at: string | null;
  finished_at: string | null;
  candidate_host: string | null;
  match_state: string | null;
  oem_request_url: string | null;
  search_page_url?: string | null;
  /** The discovered document's URL, when discovery returned one. */
  candidate_url?: string | null;
  /** An INDEXED document was attached to this notebook's sources (reviewable in Sources). */
  attached_indexed?: boolean;
  /** #4172: confirming the candidate identity WILL turn this document on — it is
   *  attached, indexed, and stamped candidateApplicability='verified' (the only
   *  rows migration 104 / fencedWriter promote). Never true otherwise. */
  promotes_on_confirm?: boolean;
  /** Garage pilot L2: the attached document is PART of a manual (one chapter,
   *  or pages whose numbers did not read). Confirming it never turns it on;
   *  the chat says "add the full manual". Absent when complete. */
  partial?: boolean;
  /** Set with `partial`: the document's own text verified this exact model.
   *  Only then may the chat call it "part of the <model> manual"; a partial
   *  document never checked against the model is a possible manual. */
  model_verified?: boolean;
  /** Set with `partial`: why the document was judged partial (#5750 F5) —
   *  "chapter_start" (it reads like one chapter, an excerpt) and/or
   *  "unmapped_glyphs" (numbers on some pages did not read). Absent on
   *  records written before it was kept. */
  partial_reasons?: Array<"chapter_start" | "unmapped_glyphs">;
  /** The claim generation that wrote this record (Codex #4118 r3 F6). */
  gen?: string;
  /** Reviewed publication digest attempted by this generation, even on a miss. */
  reviewed_digest?: string | null;
  /** The acquired document — reconciled against the notebook's current sources (Codex #4118 r8 F13). */
  doc_id?: string | null;
  /** The acquired file — reconciled for file-only (scanned) outcomes (Codex #4118 r9 F14). */
  file_id?: string | null;
  /** This attempt actually attached the manual to the notebook (Codex #4118 r14 F19). */
  linked?: boolean;
  /** What an EARLIER attempt attached, carried through every retry until resolved (r15 F20). */
  prior_doc_id?: string | null;
  prior_file_id?: string | null;
  /** Automatic retries already spent. Ordinary outage retries stop at MAX_AUTOMATIC_RETRIES. */
  retries?: number;
  /** Why a download failed, when it did (safe-download's rejection reason). */
  download_reason?: string | null;
  /** Set at read time: the acquired source was since removed or rejected by the technician. */
  source_removed?: boolean;
  /** Why the search picked what it picked: queries, each candidate's read/verdict/rank
   *  (Golden Walk 2026-10-05). Observability only; nothing reads it for a decision. */
  candidate_trail?: CandidateTrail;
}

export interface ConfirmedIdentity {
  identityStatus: string | null | undefined;
  manufacturer: string | null | undefined;
  model: string | null | undefined;
  catalogNumber: string | null | undefined;
}

/**
 * The ONE kill switch for the automatic official-manual search — ON unless
 * MIRA_NOTEBOOK_MANUAL_ACQUISITION is exactly "0" (owner decision 2026-11-07:
 * the photo builds the notebook, and a technician must never have to find the
 * switch before it works). It covers the confirmed-identity search, the
 * photo-basis search and the `/api/manual-harvester` route alike; the former
 * tenant allowlist and the separate MIRA_NOTEBOOK_CANDIDATE_ACQUISITION flag
 * are gone. The tenant stays on the signature so every gate site still states
 * whose request it is.
 */
export function acquisitionEnabled(
  _tenantId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.MIRA_NOTEBOOK_MANUAL_ACQUISITION ?? "1").trim() !== "0";
}

function clean(v: string | null | undefined): string {
  return (v ?? "").trim();
}

/**
 * The identity this search is FOR. Only a technician-confirmed identity with a
 * manufacturer plus a model or catalog number qualifies — the same precondition
 * the confirm route enforces before it searches.
 */
export function acquisitionKey(id: ConfirmedIdentity): string | null {
  if (id.identityStatus !== "user_confirmed") return null;
  const mfr = clean(id.manufacturer);
  const model = clean(id.model);
  const catalog = clean(id.catalogNumber);
  if (!mfr || !(model || catalog)) return null;
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return [norm(mfr), norm(model), norm(catalog)].join("|");
}

// Keep the route's precheck in step with claim()'s authoritative row predicate.
const REVIEWED_RETRY_STATES: readonly AcquisitionState[] = [
  "no_manual_found", "candidate_review", "download_rejected", "no_extractable_text",
  "search_unavailable", "search_limit_reached",
];

export function canRetryReviewedAcquisition(record: AcquisitionRecord, identity: ConfirmedIdentity): boolean {
  if (record.key !== acquisitionKey(identity) || !REVIEWED_RETRY_STATES.includes(record.state)) return false;
  if (
    record.linked || record.attached_indexed || record.source_removed || record.match_state === "rejected" ||
    record.doc_id != null || record.file_id != null || record.prior_doc_id != null || record.prior_file_id != null
  ) return false;
  const digest = reviewedManualFor(identity)?.sha256;
  return Boolean(digest && digest !== record.reviewed_digest);
}

function isUndefinedColumn(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "42703";
}

/** The acquisition key `fencedWriter` stamped into a source's `match_evidence`
 *  (the SAME field `reconcileAcquisition`'s own SQL reads as `auto_key`), or
 *  null when the source carries none (never search-matched — e.g. attached by
 *  hand through `POST /sources`). */
function matchEvidenceKey(matchEvidence: unknown): string | null {
  if (typeof matchEvidence !== "object" || matchEvidence === null) return null;
  const v = (matchEvidence as Record<string, unknown>).autoAcquisitionKey;
  return typeof v === "string" && v ? v : null;
}

/**
 * Codex F3 round 2 (MEDIUM) — the notebook's enabled, trusted (verified or
 * user_confirmed) manual that APPLIES to `identity`: role "manual" and a
 * stamped `autoAcquisitionKey` matching `acquisitionKey(identity)` exactly.
 * "Readiness" (can it answer right now) is a SEPARATE question — see
 * `applicableReadySource` below — because an applicable, enabled manual that
 * is still indexing is a different user-facing state ("added, preparing")
 * from one that is fully answerable, and from one that was never found at all.
 *
 * A source with no stamped key is NOT assumed applicable (fail closed): the
 * cost of a false negative here is one idempotent background search; the
 * cost of a false positive is exactly the bug Codex reported — an unrelated
 * ready manual silently satisfying, and silently suppressing the search for,
 * a DIFFERENT confirmed identity. Migration 104 deliberately preserves
 * user_confirmed sources across identity changes, so this predicate is the
 * only thing standing between that preservation and a false "ready".
 */
/** The shared applicability test both `applicableEnabledSource` and
 *  `applicableReadySource` filter on — see `applicableEnabledSource`'s own
 *  doc comment for the fail-closed rationale on a keyless source. */
function isApplicableTrustedManual(s: NotebookSource, key: string): boolean {
  return s.sourceRole === "manual" &&
    (s.matchState === "verified" || s.matchState === "user_confirmed") &&
    matchEvidenceKey(s.matchEvidence) === key;
}

function isApplicableEnabledManual(s: NotebookSource, key: string): boolean {
  return s.enabledByDefault && isApplicableTrustedManual(s, key);
}

export function applicableEnabledSource(
  sources: readonly NotebookSource[],
  identity: ConfirmedIdentity,
): NotebookSource | null {
  const key = acquisitionKey(identity);
  if (!key) return null;
  return sources.find((s) => isApplicableEnabledManual(s, key)) ?? null;
}

/**
 * As `applicableEnabledSource`, additionally requiring `readiness.canChat` —
 * the manual is not merely applicable and turned on, but ANSWERABLE now.
 *
 * Codex F13 (round 3): a notebook can have MORE THAN ONE applicable, enabled,
 * trusted manual for the same confirmed identity (an older one still
 * indexing, a newer one already ready). Composing `applicableEnabledSource`
 * — which stops at the FIRST applicable match in `listSources`' own
 * (created_at) order — and then checking only THAT one's readiness silently
 * reported "not ready" even when a later applicable source already was.
 * This searches ALL applicable sources for one that's ready, sharing the
 * SAME applicability predicate above — never a second matcher.
 */
export function applicableReadySource(
  sources: readonly NotebookSource[],
  identity: ConfirmedIdentity,
): NotebookSource | null {
  const key = acquisitionKey(identity);
  if (!key) return null;
  return sources.find((s) => isApplicableEnabledManual(s, key) && s.readiness.canChat) ?? null;
}

/** The applicable, ready source whose evidence names the approved reviewed
 *  publication: its pinned digest and its coverage page (#5726 F2). */
function approvedReadySource(
  sources: readonly NotebookSource[],
  identity: ConfirmedIdentity,
  publication: { sha256: string; page: number },
): NotebookSource | null {
  const key = acquisitionKey(identity);
  if (!key) return null;
  return sources.find((s) => {
    if (!isApplicableEnabledManual(s, key) || !s.readiness.canChat) return false;
    const e = s.matchEvidence as { reviewedLibraryPage?: unknown; reviewedLibrarySha256?: unknown } | null;
    return e?.reviewedLibrarySha256 === publication.sha256 && e?.reviewedLibraryPage === publication.page;
  }) ?? null;
}

/** #5726 F2: when several applicable manuals are ready, the approved reviewed
 *  publication speaks for the notebook, so an older ready source cannot hide
 *  it; otherwise the first ready one, as before. */
function preferredReadySource(sources: readonly NotebookSource[], identity: ConfirmedIdentity): NotebookSource | null {
  const publication = reviewedManualFor({
    manufacturer: identity.manufacturer, model: identity.model, catalogNumber: identity.catalogNumber,
  });
  return (publication ? approvedReadySource(sources, identity, publication) : null) ??
    applicableReadySource(sources, identity);
}

/** An absolute link to the same-origin cited-page viewer (/v3/source/?file=&page=,
 *  the route the citation viewer uses) for a saved file. The status renderers
 *  open only https links, so the Hub's public origin comes from NEXTAUTH_URL;
 *  without an https origin there is no link. */
function savedCopyPageUrl(fileId: string, page: number, env: Record<string, string | undefined>): string | null {
  let origin: string;
  try {
    const u = new URL(env.NEXTAUTH_URL ?? "");
    if (u.protocol !== "https:") return null;
    origin = u.origin;
  } catch {
    return null;
  }
  const base = process.env.NEXT_PUBLIC_BASE_PATH ?? "/hub";
  const query = new URLSearchParams({ file: fileId, page: String(page) });
  return `${origin}${base}/v3/source/?${query.toString()}`;
}

/** Status from the currently enabled source, regardless of the last acquisition record. */
function currentManualSourceStatus(
  sources: readonly NotebookSource[],
  identity: ConfirmedIdentity,
): Pick<ManualSearchStatus, "running" | "message" | "sourceState" | "readySourceDocId"> | null {
  const { manufacturer, model, catalogNumber } = identity;
  const ready = preferredReadySource(sources, identity);
  if (ready) {
    const evidence = ready.matchEvidence as { reviewedLibraryPage?: number; reviewedLibraryTitle?: string } | null;
    const page = evidence?.reviewedLibraryPage;
    const title = evidence?.reviewedLibraryTitle;
    const message = typeof page === "number" && Number.isSafeInteger(page) && page > 0 && typeof title === "string"
      ? `${title} is ready in Sources. PDF page ${page} shows coverage for ${catalogNumber?.trim() || model}.`
      : `The ${manufacturer} ${model} manual is ready — I can answer from it.`;
    return { running: false, sourceState: "ready", readySourceDocId: ready.docId, message };
  }
  const key = acquisitionKey(identity);
  if (!key) return null;
  const enabled = sources.filter((source) => isApplicableEnabledManual(source, key));
  if (!enabled.length) return null;
  if (enabled.some(({ readiness }) => readiness.state !== "failed" && readiness.state !== "needs_ocr")) {
    return {
      running: true, sourceState: "preparing",
      message: `I found the ${manufacturer} ${model} manual and added it to this notebook's Sources — it's still being prepared to answer from.`,
    };
  }
  return {
    running: false, sourceState: "unavailable",
    message: `I found the ${manufacturer} ${model} manual in Sources, but its pages aren't readable for answers.`,
  };
}

/** A verified source explicitly turned off by the technician. */
export function applicableDisabledSource(sources: readonly NotebookSource[], identity: ConfirmedIdentity): NotebookSource | null {
  const key = acquisitionKey(identity);
  if (!key || applicableEnabledSource(sources, identity)) return null;
  return sources.find((source) => !source.enabledByDefault && isApplicableTrustedManual(source, key)) ?? null;
}

/** The recorded search for this notebook, or null (never attempted, or unreadable). */
export async function readAcquisition(tenantId: string, notebookId: string): Promise<AcquisitionRecord | null> {
  try {
    return await withTenantContext(tenantId, async (c) => {
      const r = await c.query<{ manual_acquisition: AcquisitionRecord | null }>(
        `SELECT manual_acquisition FROM equipment_notebooks WHERE tenant_id = $1 AND id = $2`,
        [tenantId, notebookId],
      );
      const rec = r.rows[0]?.manual_acquisition ?? null;
      return rec && typeof rec === "object" && typeof rec.state === "string" ? rec : null;
    });
  } catch (err) {
    if (!isUndefinedColumn(err)) {
      console.error("[manual-acquisition] read failed:", err instanceof Error ? err.message : err);
    }
    return null;
  }
}

/**
 * Atomically claim the search for this identity. Succeeds when the notebook has
 * no record, a record for a DIFFERENT identity, a stale "running" record, or a
 * "search_unavailable" record older than the retry backoff. Exactly one
 * concurrent caller wins.
 */
/**
 * `explicit` (#4177 S7, Codex r1 F2): an explicit technician confirmation owns a
 * new generation over ANY same-key record that is not a live running search —
 * a terminal no_manual_found, or a retryable one still inside its backoff — so
 * its real outcome is always persisted and a stale miss is never left behind.
 * A background start never passes it.
 */
type AcquisitionClaim = { gen: string; started_at: string };

async function claim(
  tenantId: string,
  notebookId: string,
  key: string,
  explicit = false,
  reviewedDigest: string | null = null,
): Promise<AcquisitionClaim | null> {
  try {
    return await withTenantContext(tenantId, async (c) => {
      // Every claim mints a fresh generation; only the holder of the CURRENT
      // generation may write sources or the outcome, so a slow worker whose
      // stale claim was taken over is fenced out (Codex #4118 r3 F6).
      const r = await c.query<AcquisitionClaim>(
        `UPDATE equipment_notebooks
            SET manual_acquisition = jsonb_build_object(
                  'key', $3::text, 'state', 'running', 'gen', gen_random_uuid()::text,
                  'started_at', to_jsonb(now()), 'finished_at', NULL,
                  'candidate_host', NULL, 'match_state', NULL, 'oem_request_url', NULL,
                  'reviewed_digest', $8::text,
                  -- Automatic retries of a retryable failure are counted and capped
                  -- (Codex #4118 r12 F16): a PDF that never reads stops, eventually.
                  -- search_limit_reached (#4160 S4) is retried on a DIFFERENT
                  -- clock (the next UTC day — see the WHERE clause) and is
                  -- deliberately NOT counted here: a quota denial costs no
                  -- Serper query, so there is no reason to ever give up on it,
                  -- and counting it against the 30-min/3-retry budget below
                  -- would make it terminal in ~90 minutes while the real
                  -- daily/monthly window is still hours or weeks from reset —
                  -- a cap denial permanently cached as a miss (PRD R5).
                  -- Automatic retries of search_unavailable are counted against
                  -- MAX_AUTOMATIC_RETRIES. An EXPLICIT technician confirmation
                  -- ($7) is not an automatic retry: it never spends that budget
                  -- and resets it, so a fresh attempt gets fresh automatic
                  -- recovery (#4177 Codex r2 F4).
                  'retries', CASE WHEN NOT $7::boolean
                                   AND manual_acquisition->>'key' = $3::text
                                   AND manual_acquisition->>'state' = 'search_unavailable'
                                  THEN COALESCE((manual_acquisition->>'retries')::int, 0) + 1
                                  ELSE 0 END,
                  -- A retry remembers everything an earlier attempt ATTACHED —
                  -- across retries, early failures and stale-running recovery —
                  -- so a manual the technician removed is never put back
                  -- (Codex #4118 r14/r15 F19/F20). Removal history binds
                  -- AUTOMATIC attempts only: a fresh EXPLICIT confirmation ($7)
                  -- is the technician asking for the manual now, so it starts
                  -- with no prior references and attaches what discovery
                  -- returns; its OWN attachment is then checkpointed by the
                  -- fenced attach, so a later removal binds the automatic
                  -- recovery of THAT attempt (#4177 Codex r6 F8).
                  'prior_doc_id', CASE WHEN NOT $7::boolean
                                        AND manual_acquisition->>'key' = $3::text
                                        AND manual_acquisition->>'state' IN ('search_unavailable', 'search_limit_reached', 'running')
                                       THEN COALESCE(
                                              CASE WHEN manual_acquisition->>'linked' = 'true'
                                                   THEN manual_acquisition->'doc_id' END,
                                              manual_acquisition->'prior_doc_id') END,
                  'prior_file_id', CASE WHEN NOT $7::boolean
                                         AND manual_acquisition->>'key' = $3::text
                                         AND manual_acquisition->>'state' IN ('search_unavailable', 'search_limit_reached', 'running')
                                        THEN COALESCE(
                                               CASE WHEN manual_acquisition->>'linked' = 'true'
                                                    THEN manual_acquisition->'file_id' END,
                                               manual_acquisition->'prior_file_id') END)
          WHERE tenant_id = $1 AND id = $2
            AND (manual_acquisition IS NULL
                 OR manual_acquisition->>'key' IS DISTINCT FROM $3::text
                 OR (manual_acquisition->>'state' = 'running'
                     AND (manual_acquisition->>'started_at')::timestamptz
                         < now() - make_interval(mins => $4))
                 OR (manual_acquisition->>'state' = 'search_unavailable'
                     AND COALESCE((manual_acquisition->>'retries')::int, 0) < $6
                     AND COALESCE((manual_acquisition->>'finished_at')::timestamptz, '-infinity')
                         < now() - make_interval(mins => $5))
                 -- search_limit_reached: retry once a NEW UTC day has started
                 -- since the denial (the daily caps reset at UTC midnight; a
                 -- retry that still hits the monthly global cap just denies
                 -- again at zero cost and tries again the following day).
                 -- Uncapped by $6 on purpose — see the 'retries' comment above.
                 OR (manual_acquisition->>'state' = 'search_limit_reached'
                     AND COALESCE((manual_acquisition->>'finished_at')::timestamptz, '-infinity')
                         < date_trunc('day', now(), 'UTC'))
                 OR ($7::boolean
                     AND manual_acquisition->>'key' = $3::text
                     AND manual_acquisition->>'state' <> 'running')
                 -- A newly reviewed publication gets one attempt after an
                 -- unattached miss, outage, or provider quota denial. The
                 -- same digest still follows the normal retry rules above.
                 OR ($8::text IS NOT NULL
                     AND manual_acquisition->>'state' = ANY($9::text[])
                     AND manual_acquisition->>'reviewed_digest' IS DISTINCT FROM $8::text
                     AND manual_acquisition->>'linked' IS DISTINCT FROM 'true'
                     AND manual_acquisition->>'attached_indexed' IS DISTINCT FROM 'true'
                     AND manual_acquisition->>'source_removed' IS DISTINCT FROM 'true'
                     AND manual_acquisition->>'match_state' IS DISTINCT FROM 'rejected'
                     AND manual_acquisition->>'doc_id' IS NULL
                     AND manual_acquisition->>'file_id' IS NULL
                     AND manual_acquisition->>'prior_doc_id' IS NULL
                     AND manual_acquisition->>'prior_file_id' IS NULL))
          RETURNING manual_acquisition->>'gen' AS gen, manual_acquisition->>'started_at' AS started_at`,
        [tenantId, notebookId, key, STALE_RUNNING_MINUTES, UNAVAILABLE_RETRY_MINUTES, MAX_AUTOMATIC_RETRIES, explicit, reviewedDigest, REVIEWED_RETRY_STATES],
      );
      const claimed = r.rows[0];
      return claimed?.gen ? claimed : null;
    });
  } catch (err) {
    if (!isUndefinedColumn(err)) {
      console.error("[manual-acquisition] claim failed:", err instanceof Error ? err.message : err);
    }
    return null;
  }
}

/** The durable summary of an outcome. Only facts the pipeline returned. */
export function recordFromOutcome(key: string, startedAt: string | null, out: ManualAcquisitionOutcome): AcquisitionRecord {
  const p = out.payload as {
    candidate?: { host?: unknown; url?: unknown } | null;
    manual?: {
      matchState?: unknown;
      docId?: unknown;
      fileId?: unknown;
      indexed?: unknown;
      attached?: unknown;
      candidateApplicability?: unknown;
      completeness?: unknown;
    } | null;
    oemRequestUrl?: unknown;
    searchPageUrl?: unknown;
    warning?: unknown;
    reason?: unknown;
    httpStatus?: unknown;
    ingestFailed?: unknown;
    retryable?: unknown;
    linked?: unknown;
    removedByTechnician?: unknown;
    applicability?: { state?: unknown } | null;
  };
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  // A source that was removed (or rejected) meanwhile is not "attached" — the
  // chat must never point at a source that is not there (Codex #4118 F9).
  const attachedIndexed =
    Boolean(str(p.manual?.docId)) && p.manual?.indexed === true && p.manual?.attached !== false && p.removedByTechnician !== true;
  // Garage pilot L2: the acquisition judged the document partial (one chapter,
  // or numbers that did not read). It stamped candidateApplicability='candidate'
  // so confirmation cannot promote it; the record says so explicitly.
  const completeness = p.manual?.completeness as { complete?: unknown; reasons?: unknown } | null | undefined;
  const partial = completeness?.complete === false;
  const partialReasons = Array.isArray(completeness?.reasons)
    ? (["chapter_start", "unmapped_glyphs"] as const).filter((r) => (completeness.reasons as unknown[]).includes(r))
    : [];
  // Another request is indexing these exact bytes: nothing is attached here YET.
  // Leave the claim "running" so the stale-claim recovery retries it and the
  // retry reuses the finished document instead of reporting a phantom source.
  const indexingElsewhere =
    out.status === "candidate_review" && !attachedIndexed && /currently indexing/i.test(String(p.warning ?? ""));
  // A download that failed for a TRANSIENT reason (the OEM site timed out or
  // the network dropped) is retryable, like an unavailable search; every other
  // rejection is a security/content guard and stays final (Codex #4118 r10 F15).
  const downloadReason = out.status === "download_rejected" ? str(p.reason) : null;
  // A PDF that downloaded but could not be READ for a non-scan reason (e.g. the
  // database dropped mid-ingest) is retryable too (Codex #4118 r12 F16).
  const transientIngest = out.status === "candidate_review" && (p.ingestFailed === true || p.retryable === true);
  const transientDownload =
    transientIngest ||
    (downloadReason !== null &&
      (TRANSIENT_DOWNLOAD_REASONS.has(downloadReason) ||
        (downloadReason === "http_error" && typeof p.httpStatus === "number" && TRANSIENT_HTTP_STATUSES.has(p.httpStatus))));
  return {
    key,
    state: indexingElsewhere ? "running" : transientDownload ? "search_unavailable" : out.status,
    started_at: startedAt,
    finished_at: indexingElsewhere ? null : new Date().toISOString(),
    candidate_host: str(p.candidate?.host),
    match_state: str(p.manual?.matchState),
    oem_request_url: str(p.oemRequestUrl),
    search_page_url: str(p.searchPageUrl),
    candidate_url: str(p.candidate?.url),
    attached_indexed: attachedIndexed,
    promotes_on_confirm: attachedIndexed && p.manual?.candidateApplicability === "verified" && !partial,
    ...(partial
      ? {
          partial: true,
          ...(p.applicability?.state === "verified" ? { model_verified: true } : {}),
          ...(partialReasons.length ? { partial_reasons: [...partialReasons] } : {}),
        }
      : {}),
    doc_id: str(p.manual?.docId),
    file_id: str(p.manual?.fileId),
    download_reason: downloadReason,
    linked: p.linked === true,
    ...(p.removedByTechnician === true ? { source_removed: true } : {}),
    ...(out.candidateTrail ? { candidate_trail: out.candidateTrail } : {}),
  };
}

/** SQL twin of acquisitionKey() for the notebook row (ASCII-identical normalization). */
const NOTEBOOK_KEY_SQL = `upper(regexp_replace(coalesce(n.manufacturer, ''), '[^A-Za-z0-9]', '', 'g'))
  || '|' || upper(regexp_replace(coalesce(n.model, ''), '[^A-Za-z0-9]', '', 'g'))
  || '|' || upper(regexp_replace(coalesce(n.catalog_number, ''), '[^A-Za-z0-9]', '', 'g'))`;

/**
 * Write this search's source state ONLY while, at that instant, the notebook is
 * still confirmed as the identity the search ran for AND still owns this
 * search's claim — and ONLY onto an undecided candidate this acquisition
 * attached (decisionMethod "pending_applicability_check"). The notebook row is
 * locked (FOR UPDATE) before the source is written, in the same transaction, so
 * a concurrent identity change either waits for this write (and then the
 * migration-101 trigger revokes it) or commits first and makes this write
 * refuse (Codex #4118 F3/F5). A technician's decision — rejected, confirmed, a
 * verified source they disabled — is never overwritten (F8), and the result is
 * what is actually persisted afterwards, null when the source is gone (F9).
 * The search key is stamped into the evidence so a later identity change can
 * find what this search enabled.
 *
 * `basis` (#4160 S6, default "confirmed" — byte-identical to the pre-S6
 * behaviour above): for "candidate", ownership does NOT require
 * `identity_status = 'user_confirmed'` — the notebook may be wholly unbound —
 * but if it IS confirmed, it must be confirmed to THIS exact key (a
 * different confirmed identity is not this search's owner, same as
 * "confirmed" basis). A candidate-basis write enables the source exactly when
 * the manual's OWN text verified the model (`candidateApplicability`
 * "verified", stamped by manual-acquisition.ts) — owner decision 2026-11-07:
 * the photo built the notebook, so the manual the photo found answers
 * without a confirm step. It is labelled `sourceLabel: "from_photo"` so the
 * Sources list can say where it came from; "wrong machine" is the existing
 * source reject (PATCH matchState "rejected"), and confirming a DIFFERENT
 * identity later revokes it (migration 101). Any other verdict is forced to
 * match_state='candidate', enabled_by_default=false regardless of what
 * `patch` asked for — the fence of record, not a formality.
 */
export function fencedWriter(key: string, gen: string, basis: "confirmed" | "candidate" = "confirmed", fromPhoto = true): SourceStateWriter {
  return async (tenantId, notebookId, docId, patch) => {
    try {
      return await withTenantContext(tenantId, async (c) => {
        const current = async (): Promise<PersistedSource> => {
          const r = await c.query<{ match_state: string; enabled_by_default: boolean }>(
            `SELECT match_state, enabled_by_default FROM equipment_notebook_sources
              WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
            [tenantId, notebookId, docId],
          );
          const row = r.rows[0];
          return row ? { matchState: row.match_state, enabledByDefault: row.enabled_by_default } : null;
        };
        const owner = await c.query<{ confirmed_same_key: boolean }>(
          `SELECT (n.identity_status = 'user_confirmed' AND ${NOTEBOOK_KEY_SQL} = $3) AS confirmed_same_key
             FROM equipment_notebooks n
            WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid
              AND n.manual_acquisition->>'key' = $3
              AND n.manual_acquisition->>'gen' = $4
              AND (
                ($5::text = 'confirmed' AND n.identity_status = 'user_confirmed' AND ${NOTEBOOK_KEY_SQL} = $3)
                OR ($5::text = 'candidate' AND (n.identity_status <> 'user_confirmed' OR ${NOTEBOOK_KEY_SQL} = $3))
              )
            FOR UPDATE`,
          [tenantId, notebookId, key, gen, basis],
        );
        const row0 = owner.rows[0];
        if (!row0) return current();
        const evidence: Record<string, unknown> = {
          ...patch.matchEvidence,
          autoAcquisitionKey: key,
          ...(basis === "candidate" && fromPhoto ? { sourceLabel: "from_photo" } : {}),
        };
        const promoteNow = basis === "candidate" && evidence.candidateApplicability === "verified";
        const matchState = basis === "confirmed" ? patch.matchState : promoteNow ? "verified" : "candidate";
        const enabledByDefault = basis === "confirmed" ? patch.enabledByDefault : promoteNow;
        const written = await c.query<{ match_state: string; enabled_by_default: boolean }>(
          `UPDATE equipment_notebook_sources
              SET match_state = $4, enabled_by_default = $5, match_evidence = $6::jsonb
            WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid
              AND match_state = 'candidate'
              AND match_evidence->>'decisionMethod' = 'pending_applicability_check'
            RETURNING match_state, enabled_by_default`,
          [tenantId, notebookId, docId, matchState, enabledByDefault, JSON.stringify(evidence)],
        );
        const row = written.rows[0];
        return row ? { matchState: row.match_state, enabledByDefault: row.enabled_by_default } : current();
      });
    } catch (err) {
      // A database failure is NOT "the source is gone" (null): rethrow so the
      // pipeline records a retryable outcome (Codex #4118 r13 F17).
      console.error("[manual-acquisition] fenced write failed:", err instanceof Error ? err.message : err);
      throw err;
    }
  };
}

/** An identity that is settled: confirmed or verified, with a maker and a model or catalog number.
 *  The confirm guard and the ticked-number decision (#6104 r2 F3) read the same predicate. */
const SETTLED_IDENTITY_SQL = `n.identity_status IN ('user_confirmed', 'verified')
            AND trim(coalesce(n.manufacturer, '')) <> ''
            AND (trim(coalesce(n.model, '')) <> '' OR trim(coalesce(n.catalog_number, '')) <> '')`;

export type ConfirmNotebookIdentityResult =
  /** `numberSaved` is present only when a ticked number came with the confirm (#6085). */
  | { ok: true; numberSaved?: boolean }
  | { ok: false; error: "identity_already_confirmed"; manufacturer: string | null; model: string | null }
  | { ok: false; error: "confirm_failed" };

/**
 * Atomically confirm a notebook's identity — the fix for the light-review
 * TOCTOU finding on PR #4195 (HIGH, confirm route ~L130-173): the route's OLD
 * read-then-write (read `identityStatus`/`manufacturer`/`model` via
 * `getNotebook`, compare keys in JS, THEN call `updateNotebook`
 * unconditionally) let two concurrent confirms for DIFFERENT identities on
 * the SAME unconfirmed notebook both pass the read-time check and both
 * return 200 — the second UPDATE silently winning, exactly the overwrite the
 * 409 guard exists to prevent.
 *
 * The fix folds the check into the UPDATE's own WHERE clause, so the check
 * and the write are the SAME statement. Postgres holds a row lock for the
 * duration of an UPDATE that matches a row: a second concurrent UPDATE on
 * the SAME row blocks until the first commits, then — standard READ
 * COMMITTED behaviour (EvalPlanQual) — re-evaluates its WHERE clause against
 * the row the first one just committed, never against a stale snapshot read
 * earlier in JS. Whichever request's predicate matches first wins; the
 * loser's UPDATE affects 0 rows instead of silently overwriting.
 *
 * The predicate is the SAME truth table the old JS guard computed, byte for
 * byte — this only changes WHEN it's checked, not what "already confirmed to
 * a DIFFERENT identity" means:
 *   - not yet settled (identity_status NOT IN user_confirmed/verified) →
 *     always allowed (first confirm, or confirming from unknown/candidate).
 *   - settled, but the EXISTING row's own key is invalid (blank manufacturer,
 *     or blank model AND blank catalog — `acquisitionKey()` would return
 *     null for it) → always allowed, matching the old guard's
 *     `existingKey !== null` precondition.
 *   - settled, existing key valid, SAME key as the incoming confirm
 *     (idempotent re-click, or a stale card that still names the current
 *     machine) → allowed.
 *   - settled, existing key valid, DIFFERENT key → BLOCKED: the UPDATE
 *     matches 0 rows, reported as `identity_already_confirmed` (409) after
 *     re-reading the row the route already reports from.
 *
 * `incomingKey` is produced by calling the real `acquisitionKey()` — the
 * SAME function the route used for this comparison before — not re-derived
 * here, so the JS and SQL normalizations for THIS value can never drift
 * apart. The existing row's key is computed in SQL with `NOTEBOOK_KEY_SQL`,
 * the pre-existing SQL twin of that function a few lines up (already relied
 * on by `fencedWriter` above, and by migrations 101/104's trigger) — reused,
 * never reimplemented a third time. `manufacturer`/`model` are required
 * non-blank by the route before this is called, which guarantees
 * `acquisitionKey()` never returns null for the incoming identity; the
 * `$6::text IS NOT NULL` clause below is a defensive mirror of the old code's
 * `incomingKey !== null` precondition anyway, in case that upstream
 * invariant is ever relaxed.
 *
 * Runs inside ONE `withTenantContext` transaction, so migration 104's
 * `equipment_notebooks_revoke_auto_manuals` trigger (the promotion branch)
 * fires on this UPDATE in the SAME transaction exactly as it did on the old
 * unconditional `updateNotebook` write — this function does not bypass,
 * suppress, or run outside its scope.
 */
export async function confirmNotebookIdentity(
  tenantId: string,
  notebookId: string,
  identity: { manufacturer: string; model: string; catalogNumber: string },
  number?: { number: string; code: string } | null,
): Promise<ConfirmNotebookIdentityResult> {
  // #6104 r2 F4: a machine with a catalog number never reads ticked numbers, so a confirm that
  // writes one refuses the tick rather than saving a number nothing will read.
  const tick = number && !identity.catalogNumber.trim() ? number : null;
  const incomingKey = acquisitionKey({
    identityStatus: "user_confirmed",
    manufacturer: identity.manufacturer,
    model: identity.model,
    catalogNumber: identity.catalogNumber,
  });
  return withTenantContext(tenantId, async (c) => {
    // #6104 r2 F3: lock the row first and read whether the identity card already settled the
    // identity, in the same transaction that writes it. A racing confirm waits here. Settled some
    // other way (a nameplate photo), this confirm is the card's first word on it, so it decides the
    // numbers afresh (round-3 pre-screen).
    const lock = await c.query<{ settled: boolean | null }>(
      `SELECT (${SETTLED_IDENTITY_SQL} AND n.identity_source_type = 'user') AS settled FROM equipment_notebooks AS n WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid FOR UPDATE`,
      [tenantId, notebookId],
    );
    const settledBefore = lock.rows[0]?.settled === true;
    const written = await c.query<{ id: string }>(
      `UPDATE equipment_notebooks AS n
          SET manufacturer = $3,
              model = $4,
              catalog_number = $5,
              identity_status = 'user_confirmed',
              identity_source_type = 'user',
              updated_at = now()
        WHERE n.tenant_id = $1::uuid
          AND n.id = $2::uuid
          AND NOT (
            ${SETTLED_IDENTITY_SQL}
            AND $6::text IS NOT NULL
            AND (${NOTEBOOK_KEY_SQL}) IS DISTINCT FROM $6
          )
        RETURNING n.id`,
      [tenantId, notebookId, identity.manufacturer, identity.model, identity.catalogNumber, incomingKey],
    );
    if ((written.rowCount ?? 0) > 0) {
      // The confirm that settles the identity decides its numbers: exactly its tick, or none
      // (round-3 pre-screen). On an identity already settled, only a tick is checked.
      const entry = tick ? { ...tick, manufacturer: identity.manufacturer, model: identity.model } : null;
      const saved = !settledBefore || entry ? await recordConfirmedNumber(c, tenantId, notebookId, entry, settledBefore) : false;
      if (!number) return { ok: true };
      return { ok: true, numberSaved: saved };
    }

    // 0 rows: either the guard blocked this write (the common case — report
    // the CURRENT identity so the 409 body names what's actually confirmed),
    // or the notebook vanished between the route's `getNotebook` read and
    // this call (rare; reported as the same `confirm_failed` the old
    // unconditional `updateNotebook` returned for its own 0-row case).
    const current = await c.query<{ manufacturer: string | null; model: string | null }>(
      `SELECT manufacturer, model FROM equipment_notebooks WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, notebookId],
    );
    const row = current.rows[0];
    if (!row) return { ok: false, error: "confirm_failed" };
    return { ok: false, error: "identity_already_confirmed", manufacturer: row.manufacturer, model: row.model };
  });
}

/**
 * Attach only while this search still owns the notebook (current generation,
 * same confirmed identity). A stale worker that slips past this check cannot
 * corrupt a trusted source: the notebook-source upsert never lets a candidate
 * re-attach replace a verified/user-confirmed/rejected row's trust flags or
 * evidence (Codex #4118 r4 F5), and every promotion stays fenced by
 * fencedWriter under a row lock.
 */
/**
 * The background search's attach, in ONE transaction: lock the notebook row and
 * re-check ownership; if an earlier attempt attached this manual, lock THAT
 * source row (or file link) and report "removed" if the technician took it
 * out, or "resume" when it is the same document (assessed in place, never
 * re-attached); otherwise attach inside the same transaction. A concurrent
 * removal either committed first (seen, honored) or waits on the row lock and
 * removes the manual after this commit — it is never undone (Codex #4118 r15
 * F19). A database failure throws: retryable, not a refusal (r14 F18).
 *
 * `basis` (#4160 S6, default "confirmed" — identical ownership to pre-S6):
 * for "candidate" the notebook need not be confirmed yet (it may be unbound),
 * but if it IS confirmed, only to THIS exact key — the same relaxation as
 * `fencedWriter`. Attaching is not itself an enable decision (that is
 * `fencedWriter`'s job); this only decides who may attach the file/doc at
 * all.
 */
export function fencedAttach(
  key: string,
  gen: string,
  basis: "confirmed" | "candidate" = "confirmed",
): NonNullable<ManualAcquisitionInput["attach"]> {
  return async (tenantId, notebookId, fileId, docId, targets, createdBy) =>
    withTenantContext(tenantId, async (c) => {
      const owner = await c.query<{ prior_doc: string | null; prior_file: string | null }>(
        `SELECT n.manual_acquisition->>'prior_doc_id' AS prior_doc,
                n.manual_acquisition->>'prior_file_id' AS prior_file
           FROM equipment_notebooks n
          WHERE n.tenant_id = $1::uuid AND n.id = $2::uuid
            AND n.manual_acquisition->>'key' = $3
            AND n.manual_acquisition->>'gen' = $4
            AND (
              ($5::text = 'confirmed' AND n.identity_status = 'user_confirmed' AND ${NOTEBOOK_KEY_SQL} = $3)
              OR ($5::text = 'candidate' AND (n.identity_status <> 'user_confirmed' OR ${NOTEBOOK_KEY_SQL} = $3))
            )
          FOR UPDATE`,
        [tenantId, notebookId, key, gen, basis],
      );
      const row = owner.rows[0];
      if (!row) return false;
      if (row.prior_doc) {
        const src = await c.query<{ match_state: string }>(
          `SELECT match_state FROM equipment_notebook_sources
            WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid
            FOR UPDATE`,
          [tenantId, notebookId, row.prior_doc],
        );
        if (!src.rows[0] || src.rows[0].match_state === "rejected") return "removed";
        // Same document (or a file-only retry of it): assess the existing row.
        if (docId === null || docId === row.prior_doc) return "resume";
      } else if (row.prior_file) {
        const link = await c.query(
          `SELECT 1 FROM workspace_file_links
            WHERE tenant_id = $1::uuid AND file_id = $2::uuid
              AND target_type = 'equipment_notebook' AND target_id = $3::uuid
            FOR UPDATE`,
          [tenantId, row.prior_file, notebookId],
        );
        if ((link.rowCount ?? 0) === 0) return "removed";
      }
      // Ownership held, nothing removed: attach in THIS transaction. An existing
      // source row is not a reason to stop (a retry must reach its applicability
      // check — r4 F7); the upsert keeps a trusted row's evidence (r4 F5).
      const res = await attachFileToTargetsTx(c, tenantId, fileId, targets, { createdBy });
      if (!res.ok) throw new Error(`attach failed: ${res.error}`);
      // Record what was attached IN THIS TRANSACTION, fenced by our generation:
      // if the worker dies before finish, stale-running recovery still knows,
      // so a later removal is honored (Codex #4118 r16 F22).
      await c.query(
        `UPDATE equipment_notebooks
            SET manual_acquisition = manual_acquisition || jsonb_build_object(
                  'prior_file_id', $5::text,
                  'prior_doc_id', COALESCE($6::text, manual_acquisition->>'prior_doc_id'))
          WHERE tenant_id = $1::uuid AND id = $2::uuid
            AND manual_acquisition->>'key' = $3 AND manual_acquisition->>'gen' = $4`,
        [tenantId, notebookId, key, gen, fileId, docId],
      );
      return true;
    });
}

async function finish(tenantId: string, notebookId: string, rec: AcquisitionRecord): Promise<void> {
  try {
    await withTenantContext(tenantId, async (c) => {
      // Only overwrite OUR claim: a re-bind to another identity mid-search wins.
      await c.query(
        `UPDATE equipment_notebooks
            SET manual_acquisition = jsonb_set(jsonb_set(jsonb_set(jsonb_set(
                  $3::jsonb,
                  '{started_at}', COALESCE(manual_acquisition->'started_at', 'null'::jsonb)),
                  '{retries}', COALESCE(manual_acquisition->'retries', '0'::jsonb)),
                  '{prior_doc_id}', COALESCE(manual_acquisition->'prior_doc_id', 'null'::jsonb)),
                  '{prior_file_id}', COALESCE(manual_acquisition->'prior_file_id', 'null'::jsonb))
                || jsonb_build_object('reviewed_digest', manual_acquisition->'reviewed_digest')
          WHERE tenant_id = $1 AND id = $2 AND manual_acquisition->>'key' = $4
            AND manual_acquisition->>'gen' = $5`,
        [tenantId, notebookId, JSON.stringify(rec), rec.key, rec.gen ?? ""],
      );
    });
  } catch (err) {
    console.error("[manual-acquisition] finish failed:", err instanceof Error ? err.message : err);
  }
}

export interface StartInput {
  tenantId: string;
  userId: string | null;
  notebookId: string;
  nodeId: string;
  identity: ConfirmedIdentity;
  /** R15: the chat turn starting this search (see ManualAcquisitionInput). */
  turnSpanContext?: SpanContext;
  /**
   * "candidate" starts the search for an identity the technician has not yet
   * confirmed (#4160 S6, PRD R2) — `identity` here is the SYNTHETIC
   * `{identityStatus: "user_confirmed", manufacturer, model, catalogNumber}`
   * the caller builds from the proposed/label-read maker+part, so `key` below
   * is EXACTLY the key the real PATCH bind will key once the technician
   * accepts (`acquisitionKey` only looks at the fields, not at whether the
   * confirmation is real). Threaded into `fencedWriter`/`fencedAttach` so the
   * write can never enable the source before that real confirmation lands.
   * Defaults to "confirmed" — identical to pre-S6 behaviour.
   */
  basis?: "confirmed" | "candidate";
  /** Set false when the candidate came from a typed request. */
  fromPhoto?: boolean;
  /** Reports the committed search timestamp directly from the winning claim. */
  onClaimed?: (startedAt: string) => void;
}

/**
 * Start the background search if this notebook qualifies and no search for the
 * same identity already ran (or is running). Returns true only when THIS call
 * claimed and started it. Never throws, never awaits the search.
 */
export async function startManualAcquisition(
  input: StartInput,
  deps: { acquire?: typeof acquireManualForIdentity; env?: Record<string, string | undefined> } = {},
): Promise<boolean> {
  if (!acquisitionEnabled(input.tenantId, deps.env)) return false;
  const basis = input.basis ?? "confirmed";
  const key = acquisitionKey(input.identity);
  if (!key) return false;
  const reviewedDigest = reviewedManualFor(input.identity)?.sha256 ?? null;
  const claimed = await claim(input.tenantId, input.notebookId, key, false, reviewedDigest);
  if (!claimed) return false;
  const { gen, started_at: startedAt } = claimed;
  const acquire = deps.acquire ?? acquireManualForIdentity;
  void (async () => {
    let out: ManualAcquisitionOutcome;
    try {
      // R15: the run's root span is made inside acquireManualForIdentity,
      // linked to `turnSpanContext` when a chat turn started it.
      out = await acquire({
        tenantId: input.tenantId,
        userId: input.userId,
        notebookId: input.notebookId,
        nodeId: input.nodeId,
        identity: {
          manufacturer: clean(input.identity.manufacturer) || undefined,
          model: clean(input.identity.model) || undefined,
          catalogNumber: clean(input.identity.catalogNumber) || undefined,
        },
        // Omitted entirely for the default "confirmed" basis — keeps the
        // acquire() call payload byte-identical to pre-S6 for every existing
        // (nameplate confirm + confirmed-identity notebook) caller.
        ...(basis === "candidate" ? { basis } : {}),
        ...(input.turnSpanContext ? { turnSpanContext: input.turnSpanContext } : {}),
        writeSourceState: fencedWriter(key, gen, basis, input.fromPhoto),
        attach: fencedAttach(key, gen, basis),
      });
    } catch (err) {
      console.error("[manual-acquisition] search failed:", err instanceof Error ? err.message : err);
      out = { status: "search_unavailable", payload: {} };
    }
    await finish(input.tenantId, input.notebookId, { ...recordFromOutcome(key, startedAt, out), gen });
    console.log(
      `[manual-acquisition] notebook=${input.notebookId} state=${out.status}` +
        ` host=${(out.payload as { candidate?: { host?: string } }).candidate?.host ?? "-"}`,
    );
  })();
  if (startedAt) input.onClaimed?.(startedAt);
  return true;
}

/**
 * #4160 S7 (owner decision 2026-10-01 §2 — acquisition owns recovery
 * server-side): the confirm-time search, run INLINE under the same lifecycle
 * as the background one. `claim` owns the record, the search is awaited so
 * the caller still reports the real outcome, and `finish` records it — so a
 * limit denial (`search_limit_reached`) or an outage (`search_unavailable`)
 * is recovered by the chat route's existing retry predicates on the
 * technician's next question, with no repeat of the nameplate flow. The
 * caller's own source writer is used (no fenced writer: the technician is
 * confirming right now). `started: false` when the flag is off, the identity
 * is not searchable, or a LIVE search for this key is already running (an
 * explicit confirmation takes over any other same-key record — see `claim`) —
 * the caller then falls back to its unrecorded inline search (at worst two
 * queries in a rare race, and the running search's record stays the fresh
 * one). The caller decides WHICH acquisitions belong on the notebook-level
 * record: only the notebook's own confirmed identity, since that is the key
 * the chat's retry re-searches (#4178 tracks component nameplates).
 */
export async function runManualAcquisition(
  input: ManualAcquisitionInput,
  deps: { acquire?: typeof acquireManualForIdentity; env?: Record<string, string | undefined> } = {},
): Promise<{ started: boolean; outcome: ManualAcquisitionOutcome | null }> {
  if (!acquisitionEnabled(input.tenantId, deps.env)) return { started: false, outcome: null };
  const key = acquisitionKey({
    identityStatus: "user_confirmed",
    manufacturer: input.identity.manufacturer ?? null,
    model: input.identity.model ?? null,
    catalogNumber: input.identity.catalogNumber ?? null,
  });
  if (!key) return { started: false, outcome: null };
  const reviewedDigest = reviewedManualFor(input.identity)?.sha256 ?? null;
  const claimed = await claim(input.tenantId, input.notebookId, key, true, reviewedDigest);
  if (!claimed) return { started: false, outcome: null };
  const { gen, started_at: startedAt } = claimed;
  const acquire = deps.acquire ?? acquireManualForIdentity;
  let out: ManualAcquisitionOutcome;
  try {
    // Codex #4177 r5 F7: the attachment is checkpointed IN THE ATTACH
    // TRANSACTION, fenced by this generation (prior_file_id / prior_doc_id),
    // exactly as the background runner does — so if the process dies after the
    // attach commits but before `finish`, the stale-running recovery still
    // knows what was attached and honors a removal instead of re-attaching
    // (the r16 F22 invariant). The caller's own source writer stays.
    // R15: the run's root span is made inside acquireManualForIdentity.
    out = await acquire({ ...input, attach: fencedAttach(key, gen) });
  } catch (err) {
    console.error("[manual-acquisition] confirm-time search failed:", err instanceof Error ? err.message : err);
    out = { status: "search_unavailable", payload: {} };
  }
  await finish(input.tenantId, input.notebookId, { ...recordFromOutcome(key, startedAt, out), gen });
  return { started: true, outcome: out };
}

/**
 * What the chat says about the automatic search when this notebook's own
 * manuals had nothing. Null when there is nothing honest to add (no record, or a
 * record for a different identity). Never claims a manual it did not attach.
 */
/**
 * Check a finished record against the notebook's CURRENT sources before it is
 * shown: a document the technician removed (or rejected) since the search is
 * reported as removed — never "it's in Sources" — and is never re-attached
 * automatically (Codex #4118 r8 F13). A read failure leaves the record as-is.
 */
export async function reconcileAcquisition(
  tenantId: string,
  notebookId: string,
  rec: AcquisitionRecord | null,
): Promise<AcquisitionRecord | null> {
  if (!rec) return rec;
  // An indexed document is checked against the notebook's sources (r8 F13); a
  // file-only outcome (a scanned manual) against the notebook's file link (r9 F14).
  // A retryable record whose attempt attached a manual is checked too, so a
  // removal during the backoff is honored before any retry (r14 F19).
  // For a retryable record, check what ANY attempt attached (r15 F20).
  const retryable = rec.state === "search_unavailable" || rec.state === "search_limit_reached";
  const docRef = retryable ? (rec.linked ? rec.doc_id : null) || rec.prior_doc_id || null : rec.doc_id || null;
  const fileRef = retryable ? (rec.linked ? rec.file_id : null) || rec.prior_file_id || null : rec.file_id || null;
  const bySource =
    Boolean(docRef) &&
    (rec.state === "complete" || (rec.state === "candidate_review" && rec.attached_indexed) || retryable);
  const byFile = !bySource && Boolean(fileRef) && (rec.state === "no_extractable_text" || retryable);
  if (!bySource && !byFile) return rec;
  try {
    return await withTenantContext(tenantId, async (c) => {
      if (bySource) {
        const r = await c.query<{
          match_state: string;
          auto_key: string | null;
          cand_app: string | null;
          revoked: string | null;
        }>(
          `SELECT match_state,
                  match_evidence->>'autoAcquisitionKey' AS auto_key,
                  match_evidence->>'candidateApplicability' AS cand_app,
                  match_evidence->>'revokedBecause' AS revoked
             FROM equipment_notebook_sources
            WHERE tenant_id = $1::uuid AND notebook_id = $2::uuid AND doc_id = $3::uuid`,
          [tenantId, notebookId, docRef],
        );
        const row = r.rows[0];
        if (row && row.match_state !== "rejected") {
          // Codex post-cap 6 F11 (#4172): a cached promise that confirming will
          // turn this source on is re-checked against the CURRENT row with
          // migration 104's exact promotion predicate, so a source revoked
          // since the search (identity cleared) is never promised again.
          if (!rec.promotes_on_confirm) return rec;
          const stillPromotes =
            row.match_state === "candidate" && row.auto_key === rec.key && row.cand_app === "verified" && row.revoked == null;
          return stillPromotes ? rec : { ...rec, promotes_on_confirm: false };
        }
      } else {
        const r = await c.query(
          `SELECT 1 FROM workspace_file_links
            WHERE tenant_id = $1::uuid AND file_id = $2::uuid
              AND target_type = 'equipment_notebook' AND target_id = $3::uuid`,
          [tenantId, fileRef, notebookId],
        );
        if ((r.rowCount ?? 0) > 0) return rec;
      }
      return { ...rec, attached_indexed: false, source_removed: true };
    });
  } catch (err) {
    console.error("[manual-acquisition] reconcile failed:", err instanceof Error ? err.message : err);
    return rec;
  }
}

/**
 * `basis` (#4160 S6, default "confirmed" — unchanged copy below): for
 * "candidate" the technician has not yet accepted this identity. The only
 * action a shipping client gives them on the acquired manual is turning it on
 * in Sources (Hub notebook page; classic mobile notebook screen) — no client
 * renders the `identity_proposal` frame, offers a chat-side confirm, or can
 * confirm an EXISTING notebook's make/model (Codex #4172 F13; the client half
 * is #4095 / #3626). So the running copy says where the manual will land and
 * what to do with it, and every finished state uses the shared copy below,
 * which already points at Sources or gives the URL and the upload step. It
 * never names a button and never promises anything about confirmation
 * (migration 104 still promotes if a future client confirms the same key).
 */
export { MANUAL_SEARCH_LIMIT_COPY, MANUAL_SEARCH_UNAVAILABLE_COPY };

/** A download handoff is not source admission. Never hand a security-rejected
 * URL to the browser as a workaround for the hardened downloader. */
export function acquisitionManualUrl(rec: AcquisitionRecord): string | null {
  const downloadableFailure = !rec.download_reason ||
    ["http_error", "network_error", "timeout", "wrong_content_type", "not_pdf", "too_large", "empty_body"].includes(rec.download_reason);
  for (const raw of [downloadableFailure ? rec.candidate_url : null, rec.search_page_url, rec.oem_request_url]) {
    if (!raw || /[\\\s<>"']/.test(raw) || (!downloadableFailure && raw === rec.candidate_url)) continue;
    try {
      const url = new URL(raw);
      if (!isPublicHttpsUrl(raw) || isBlockedHost(url.hostname)) continue;
      return raw;
    } catch { continue; }
  }
  return null;
}

export function acquisitionDeclineText(
  rec: AcquisitionRecord | null,
  key: string | null,
  label: string,
  basis: "confirmed" | "candidate" = "confirmed",
  opts: { sourceOff?: boolean } = {},
): string | null {
  if (!rec || !key || rec.key !== key) return null;
  if (rec.source_removed) {
    return `I found a manual for the ${label} earlier, but it's no longer in this notebook's Sources, so I can't answer from it. If you need it, add it back or upload the manual, and ask again — I'll answer from it and show you the page.`;
  }
  if (basis === "candidate") {
    // Photo basis (owner decision 2026-11-07): the plate named the machine, so
    // the copy says so and never sends the technician to a switch — a manual
    // whose text verifies the model lands ON (fencedWriter above).
    switch (rec.state) {
      case "running":
        return `I'm looking for the official documentation for the ${label}. I'll show the result here when the lookup finishes.`;
      case "complete":
        // #5268 Codex F2: "complete" is history, not the source's state now.
        // A caller that KNOWS the source is off says so; otherwise the copy
        // claims only what happened (found and added), never "switched on".
        if (opts.sourceOff) {
          return `I found the official documentation for the ${label} and added it to this notebook's Sources, but it's turned off there now, so I can't answer from it. Turn it back on in Sources and ask again — I'll answer from it and show you the page.`;
        }
        return `I found the official documentation for the ${label} and added it to this notebook's Sources. Ask again and I'll answer from it and show you the page.`;
      // candidate_review (Codex post-cap 4 F9 / 13 F13 / 14 F13): the manual's
      // text did NOT verify this model, so the shared copy below gives the one
      // real next step: check it in Sources, or the URL and the upload
      // instruction. Never a promise about confirmation.
      default:
        break;
    }
  }
  const website = acquisitionManualUrl(rec);
  const websiteHelp = website ? ` Open this website to look for the ${label} manual: ${website}. Check the model and revision, then download and upload the manual to this notebook for page citations.` : "";
  switch (rec.state) {
    case "running":
      return `I don't have the ${label} manual yet — I'm looking for the official one now. It will show up in this notebook's Sources when I find it; ask again in a minute and I'll answer from it and show you the page.`;
    case "complete":
      // The client chose this turn's sources before the manual arrived, so this
      // answer did not consult it — say so rather than imply it was searched.
      return `I found the official ${label} manual and added it to this notebook's Sources. Reopen the notebook (or turn it on in Sources) and ask again — I'll answer from it and show you the page.`;
    case "candidate_review":
      // Only name Sources when an indexed document is actually there to review.
      // Garage pilot L2: the document is PART of a manual (one chapter, or pages
      // whose numbers did not read). It is never turned on by confirming it —
      // the one real next step is the full manual.
      if (rec.attached_indexed && rec.partial) {
        const from = rec.candidate_host ? ` (from ${rec.candidate_host})` : "";
        // #5750 F5: say what was actually wrong with the copy. "One chapter"
        // is an excerpt: the next step is the full manual. Unreadable numbers
        // alone are a whole manual that did not read: the next step is a
        // readable copy, not "the rest of it". A record written before the
        // reasons were kept says only that it could not be fully read.
        const reasons = rec.partial_reasons ?? [];
        const excerpt = reasons.includes("chapter_start");
        const unreadable = reasons.includes("unmapped_glyphs");
        const problem = excerpt && unreadable
          ? "it reads like one chapter of a manual, not the whole manual, and numbers on some of its pages did not read"
          : excerpt
            ? "it reads like one chapter of a manual, not the whole manual"
            : unreadable
              ? "numbers on some of its pages did not read"
              : "I couldn't fully read or check it";
        const next = excerpt
          ? `Add the full manual for the ${label} to this notebook`
          : unreadable
            ? `Add a readable copy of the ${label} manual to this notebook`
            : `Add the full, readable manual for the ${label} to this notebook`;
        // Garage pilot L2 + staging walk 2026-11-21 (gs1m.pdf for
        // "GS11N-20P25"): only a document whose own text verified this exact
        // model is called the <model> manual; any other is a possible manual.
        const found = rec.model_verified
          ? excerpt ? `I found part of the ${label} manual${from}` : `I found a copy of the ${label} manual${from}`
          : `I found a possible manual for the ${label}${from}, but I couldn't confirm it covers this exact model`;
        return `${found}${rec.model_verified ? ", but" : ", and"} ${problem}, so it isn't turned on. ${next} and ask again — I'll answer from it and show you the page.`;
      }
      if (rec.attached_indexed) {
        return `I found a possible manual for the ${label}${rec.candidate_host ? ` (from ${rec.candidate_host})` : ""}, but I couldn't confirm it covers this exact model, so it isn't turned on. Check it in this notebook's Sources — turn it on if it's right and ask again.`;
      }
      return `I found a possible manual for the ${label}${rec.candidate_url ? ` at ${rec.candidate_url}` : rec.candidate_host ? ` on ${rec.candidate_host}` : ""}, but I couldn't confirm it's the official document for this model, so I didn't add it. If it's right, upload it to this notebook and ask again — I'll answer from it and show you the page.`;
    case "no_extractable_text":
      return `I found a manual for the ${label}, but it's a scanned image I can't read, so I can't answer from it. It's saved in this notebook's Sources for you to open.`;
    case "no_manual_found":
      return `I looked for the official ${label} manual and couldn't find one.` + (websiteHelp || " Upload the manual (or the page that covers it) to this notebook, and I'll answer from it and show you the page.");
    case "search_limit_reached":
      // Distinct from "couldn't find one" (PRD R5, #4160 S4) — a cap denial
      // must never read as "no manual exists". Scope-agnostic on purpose: the
      // cap that was hit could be this user's or this org's DAILY limit, or
      // the system-wide MONTHLY one — claim()'s retry predicate below retries
      // once a new UTC day starts regardless of which, so "tomorrow" is
      // accurate for the daily case and still eventually true for the
      // monthly one (never "in a bit", which the old wording promised and
      // the retry predicate could not keep for a daily backoff).
      // #4160 S7 (owner decision 2026-10-01 §1): never a reset time the backend
      // does not know — the denial may be the daily or the monthly cap. The #4160
      // gate (NO-GO 2026-10-01) required the approved sentence verbatim and no
      // "I'll try again automatically": a retry only happens on a later turn.
      return MANUAL_SEARCH_LIMIT_COPY + websiteHelp;
    case "search_unavailable":
      if (rec.download_reason && acquisitionManualUrl(rec)) {
        return `I found a possible manual for the ${label}, but couldn't download it. Open this website: ${acquisitionManualUrl(rec)}. If it is the right manual, download it and upload it to this notebook so I can answer with page citations.`;
      }
      // #4160 gate NO-GO: an outage had no copy and fell through to a generic
      // "couldn't find anything" — which reads as "no manual exists".
      return MANUAL_SEARCH_UNAVAILABLE_COPY + websiteHelp;
    case "download_rejected": {
      const url = acquisitionManualUrl(rec);
      return url
        ? `I found a possible manual for the ${label}, but couldn't download it. Open this website: ${url}. The site may require sign-in or a manual download. If it is the right manual, download it and upload it to this notebook so I can answer with page citations.`
        : `I couldn't safely download a manual for the ${label}. Upload the official manual to this notebook so I can answer with page citations.`;
    }
    case "manufacturer_model_required":
      return "Check the manufacturer, model, and order number before looking up the applicable manual.";
  }
}

/** T2 (#4189 F4/F6) — the shape the notebook GET route returns alongside
 *  `notebook`/`sources`/`turns`, for both the Hub and mobile post-refresh
 *  render path. Uses the shared `ManualSearchStatus` contract.
 *  `startedAt` (Codex round 2 F4/F8) identifies the SEARCH GENERATION — the
 *  shared mobile/Hub follower keys its retry budget on `notebookId|startedAt`
 *  so a NEW search (a different `started_at`) always gets a fresh budget,
 *  never one already spent by an earlier search for the same identity. */
export type { ManualSearchStatus };

/**
 * Which machine a thread is about, for the project's manual status (#5750).
 * The status is project-wide, so without this a thread that asked about a
 * look-alike model shows the project machine's ready line and manual link
 * under its answer (staging tablet walk 2026-11-21).
 *
 * `questions` is chronological. The newest question that settles it wins.
 * A question settles it when it names a model, or returns to the confirmed
 * unit:
 * - the models it names are read with the chat path's detectors
 *   (`modelIdentitiesInText`, `exactManualIdentity`) plus any code-shaped
 *   catalog number (25B-D024N104, GS11N-20P25). It is "own" when every model
 *   named is the project's model, its catalog number, a series that catalog
 *   number is written in (GS11N for GS11N-20P2), or a family whose manual
 *   covers it (GS10), and no other maker is named (aliases count as the same
 *   maker). Any other model makes it "other";
 * - a named model is read before a return phrase, so "back to my drive, does
 *   the GS11N-20P25 need a brake resistor" is "other" (#5750 r2 F3);
 * - a return to the confirmed unit with no model named ("ok, back to my
 *   drive", the same reader retrieval uses, and only when a catalog number is
 *   on record) is "own";
 * - a number the technician confirmed on the identity card counts as one of
 *   the project's identifiers (#6085).
 * "undecided" means nothing read settles it.
 */
export type ThreadStatusScope = "own" | "other" | "undecided";

const norm = (s: string | null | undefined) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** A code-shaped catalog number the model patterns do not know: hyphenated,
 *  six or more letters and digits, a digit on both sides of a hyphen, and at
 *  least one letter ("25B-D024N104"; not "3-phase", "RS-485" or a date). A
 *  range of ratings is not one either ("208-230VAC", "480VAC-60HZ"): every
 *  group a plain number or a rating, as `modelNumbersIn` reads a rating
 *  (#5746 r9 F18). */
const CATALOG_CODE = /(?<![A-Za-z0-9-])[A-Za-z0-9]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]*\d[A-Za-z0-9]*)+(?![A-Za-z0-9-])/g;
const isRatingRange = (code: string) => code.split("-").every((group) => /^\d+$/.test(group) || isRatingToken(group));
function catalogCodesIn(text: string): string[] {
  return [...text.matchAll(CATALOG_CODE)]
    .filter((m) => !isRatingRange(m[0]))
    .map((m) => norm(m[0]))
    .filter((code) => code.length >= 6 && /[A-Z]/.test(code));
}

/** A request for a document about the thing named ("find the manual for X"). */
const DOCUMENT_WORD = String.raw`(?:manuals?|datasheets?|data\s+sheets?|catalog(?:ue)?s?|spec(?:ification)?s?|wiring\s+diagrams?)`;
const DOCUMENT_REQUEST = new RegExp(String.raw`\b${DOCUMENT_WORD}\b`, "i");
// The code a document is asked for: "the manual for (the) G120", "the G120
// manual". A one-letter model family (G120, E300, I550) is written like a
// fault code, so only this position tells them apart.
const DOCUMENT_SUBJECT = [
  new RegExp(String.raw`\b${DOCUMENT_WORD}\s+(?:for|of)\s+(?:the\s+|an?\s+|my\s+|this\s+)?([A-Za-z]\d{2,})\b`, "gi"),
  new RegExp(String.raw`\b([A-Za-z]\d{2,})\s+${DOCUMENT_WORD}\b`, "gi"),
];

/** The models a text names. `own` (the project's identifiers) lets a compact
 *  code the model patterns do not know count too (#5750 r3 F2): CA3KN31BD in
 *  a CA3KN22BD project, by its shared leading characters, or any model number
 *  in a request for a document. Fault codes and parameters (F0004, P09-03)
 *  never count by request context, unless one is the code the document is
 *  asked for ("the G120 manual"). Unicode hyphens
 *  read as the catalog hyphen (the shared detection fold). */
function modelsNamedIn(raw: string, own?: ReadonlySet<string>): Set<string> {
  const text = foldForDetection(raw);
  const named = new Set<string>([...modelIdentitiesInText(text)].map(norm));
  for (const code of catalogCodesIn(text)) named.add(code);
  if (own) {
    const request = DOCUMENT_REQUEST.test(text);
    const subjects = new Set(DOCUMENT_SUBJECT.flatMap((re) => [...text.matchAll(re)].map((m) => norm(m[1]!))));
    for (const { key } of modelNumbersIn(text)) {
      const code = norm(key);
      if (code.length < 4) continue;
      // One letter then digits is how fault codes and parameters are written
      // (F0004, E001, P0903): never a model by request context alone, only
      // as the code the document is asked for.
      const faultShaped = /^[A-Z]\d+$/.test(code);
      if ((request && (!faultShaped || subjects.has(code))) || [...own].some((o) => o.length >= 4 && o.slice(0, 3) === code.slice(0, 3))) named.add(code);
    }
  }
  const exact = exactManualIdentity("", text);
  if (exact?.model) {
    const ids = [...modelIdentitiesInText(exact.model)].map(norm);
    for (const id of ids.length ? ids : [norm(exact.model)]) named.add(id);
  }
  named.delete("");
  return named;
}

export function threadStatusScope(
  questions: readonly string[],
  machine: {
    manufacturer: string | null | undefined;
    model: string | null | undefined;
    catalogNumber: string | null | undefined;
    /** The confirmed catalog number, or null — what "my drive" refers to. */
    recordCatalog: string | null;
    /** Numbers the technician ticked on the identity card for this same machine (#6085). */
    confirmedNumbers?: readonly string[];
  },
): ThreadStatusScope {
  const maker = (s: string | null | undefined) => normalizeManufacturer(s).canonical.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const own = new Set<string>();
  for (const value of [machine.model, machine.catalogNumber]) {
    if (!value) continue;
    own.add(norm(value));
    for (const id of modelsNamedIn(value)) own.add(id);
  }
  // A confirmed number counts only as the order number written in it, and only when it is this
  // machine's (`machineOrderNumber`): a model name ticked by mistake ("TP900", "…-0AX0/TP900") or
  // another machine's model or number ("S7-1200", #6104 r3 F6) must never make every thread about
  // that machine own. A confirmed catalog number is the machine's number, so ticked numbers count
  // only without one (fail closed, the rule set for #6094 r1 F1).
  const catalogOnRecord = Boolean(machine.catalogNumber?.trim() || machine.recordCatalog?.trim());
  own.delete("");
  const recorded = new Set(own);
  for (const value of catalogOnRecord ? [] : machine.confirmedNumbers ?? []) {
    const code = machineOrderNumber(value, machine.model);
    if (code) own.add(code);
  }
  const covered = (set: ReadonlySet<string>, id: string) => set.has(id) || [...set].some((o) => familyCovers(id, o));
  const isOwn = (id: string) => covered(own, id);
  // #6131 r2 F5: the maker on record is read as the question is, folded ("Allen‑Bradley") and
  // through the alias table ("Alien-Bradley" is Rockwell Automation).
  const stored = foldForDetection(machine.manufacturer ?? "");
  const ownMaker = maker(stored);
  const otherMaker = (named: string | null | undefined) => Boolean(named && ownMaker && maker(named) !== ownMaker);
  // The saved-number rule compares each maker named as this first check does, so the two can
  // never disagree about which maker is this machine's.
  const isOwnMaker = (name: string) => Boolean(ownMaker) && maker(name) === ownMaker;
  // #6131 r7 F11: a maker group on the maker table is this machine's when the maker on record names
  // that one group (DURApulse is AutomationDirect's drive line). A record naming no group or several
  // falls back to the name comparison above.
  const storedGroups = makerGroupsNamedIn(stored);
  const ownGroup = storedGroups.size === 1 ? [...storedGroups.keys()][0] : null;
  for (let i = questions.length - 1; i >= 0; i--) {
    const q = questions[i] ?? "";
    const named = modelsNamedIn(q, own);
    if (named.size) {
      const folded = foldForDetection(q);
      const exact = exactManualIdentity("", folded);
      // Main's first maker check, unchanged: it reads the question as typed (#6131 r2: folding
      // it here made two other makers read as none, so a thread main withholds was admitted).
      if (otherMaker(exact?.manufacturer ?? makerFromText(q)) || [...named].some((id) => !isOwn(id))) return "other";
      // #6127 (#6104 r4 F9), #6131 r1 F1: a ticked number settles a question only when every maker
      // the folded question names ("Allen‑Bradley") is this machine's. With no maker on record, any
      // named maker fails closed. #6131 r6: a maker that is also an ordinary word (Eaton, Parker,
      // Phoenix) never counts here, in any case; reading it by where it sat or by capitals also read
      // people and places as makers (r4 F7, r5 F8). SMC never counts either, since it is as often
      // an acronym or a Siemens sensor module (r6 F9). Another maker's name used for a person or a
      // nearby part still withholds (an accepted cost: it fails safe).
      const ticked = [...named].filter((id) => !covered(recorded, id));
      if (!ticked.length) return "own";
      return [...makerGroupsNamedIn(folded)].every(([group, name]) => group === ownGroup || isOwnMaker(name)) ? "own" : "other";
    }
    if (machine.recordCatalog && returnsToRecord(q)) return "own";
  }
  return "undecided";
}

/** Brackets around a typed number and punctuation after it are not part of it. */
const typedToken = (token: string) =>
  token.replace(/^[([{"'“‘]+/, "").replace(/[)\]}"'”’.,;:!?]+$/, "");

/**
 * #6104 r1 F1: the one order number a value is, as its letters and digits, or null. The whole
 * value (brackets and trailing punctuation aside) must be exactly one hyphenated order number:
 * "6AV2124-0GC01-0AX0" is one; "…-0AX0|S7-1200" (two numbers), "…-0AX0/TP900" (a number joined
 * to a model) and "6AV21240GC010AX0" (no hyphens) are none. The scope reads saved values through
 * it, so the offer (which asks the scope) and the confirm route apply the same rule.
 */
export function singleOrderNumber(value: string): string | null {
  const folded = foldForDetection(typedToken(value.trim()));
  const codes = catalogCodesIn(folded);
  return codes.length === 1 && norm(folded) === codes[0] ? codes[0]! : null;
}

/**
 * #6104 r3 F6: the order number a confirmed value is, only when it is the card's own machine's, as
 * the existing readers already tie numbers to machines: its first group is the card's model (the
 * maker's model code and its options, ACS355-03E-07A3-4 on an ACS355), or it is a Siemens panel
 * number the proposer's own pairing ties to the card's panel (6AV2124-0GC01-0AX0 on a TP700).
 * Another machine's model (S7-1200) or order number (a CPU's 6ES7…) is null. Fails closed: a
 * machine's own number that is neither (a PowerFlex 525's 25B-…) is not counted either. The scope
 * reads saved values through it and the confirm route saves only what it accepts, so the offer,
 * the save and the read apply one rule.
 */
export function machineOrderNumber(value: string, model: string | null | undefined): string | null {
  const code = singleOrderNumber(value);
  const ownModel = norm(model);
  if (!code || !ownModel) return null;
  const folded = foldForDetection(typedToken(value.trim()));
  return norm(folded.split("-")[0]) === ownModel || panelOrderNumberPairs(folded, model!) ? code : null;
}
/** Past this many digit-bearing tokens nothing is offered: a bound on the work, never a guess. */
const MAX_OFFERED_CANDIDATES = 20;
/** Past this length nothing is offered: the scope's cost grows faster than the text. */
const MAX_OFFERED_QUESTION_CHARS = 500;

/**
 * #6085: the one number the technician typed that would make this question the proposed
 * machine's own, for the identity card to offer beside an unticked box. The scope decides
 * (`threadStatusScope` with that number confirmed), so the card and the status scope read the
 * question the same way. A confirmed value counts only as the hyphenated order numbers in it,
 * so a model name ("TP900"), a network ("DH-485") or a sibling's series is never offered. Null
 * when the question is not withheld today, when no single typed token settles it (two numbers,
 * another maker), past 20 digit-bearing tokens, or past 500 characters. The value is the token
 * as typed, never a normalised string.
 */
export function offeredOwnNumber(
  question: string,
  identity: { manufacturer: string | null | undefined; model: string | null | undefined },
): string | null {
  if (!identity.model?.trim() || question.length > MAX_OFFERED_QUESTION_CHARS) return null;
  const machine = { manufacturer: identity.manufacturer, model: identity.model, catalogNumber: null, recordCatalog: null };
  if (threadStatusScope([question], machine) !== "other") return null;
  const candidates = [
    ...new Set(question.split(/\s+/).map(typedToken).filter((t) => /\d/.test(t) && t.length <= 64)),
  ];
  if (candidates.length > MAX_OFFERED_CANDIDATES) return null;
  const fixes = candidates.filter((t) => threadStatusScope([question], { ...machine, confirmedNumbers: [t] }) === "own");
  return fixes.length === 1 ? fixes[0]! : null;
}

/**
 * The notebook's CURRENT manual-search status — for its own confirmed
 * identity, or (if that search never ran or isn't this notebook's own) the
 * most recently PROPOSED (not yet confirmed) identity — recomputed fresh on
 * every call via `readAcquisition` + `reconcileAcquisition`, never read from
 * a persisted snapshot. `manualSearchStatusFrame` (chat/route.ts) is
 * deliberately transient for exactly this reason: a "running" state captured
 * at persist-time reads as permanently stale once the search finishes. This
 * is the ONE place that recomputes it — reused by the Hub (`hub-host.tsx`'s
 * `loadDetail`, already called after every send and after a confirm) and
 * mobile (`getNotebookDetail`) on their EXISTING post-turn/post-confirm
 * refetch, never a second acquisition-status path.
 *
 * `sources` is the SAME list the GET route already read via `listSources` —
 * passed in rather than re-queried (Codex round 2 F10 review note).
 *
 * Codex F10 (MEDIUM): a candidate-basis search can finish `candidate_review`
 * in `manual_acquisition` and THEN identity confirmation promotes its source
 * to verified+enabled (migration 104) — a write to a DIFFERENT table that
 * never touches `manual_acquisition.state`. Reading the record's historical
 * state alone kept reporting the stale "I couldn't confirm it, it isn't
 * turned on" for a manual that is now, in fact, ready. This checks the
 * ACQUIRED SOURCE'S CURRENT state first (`applicableEnabledSource`/
 * `applicableReadySource` — the SAME matcher F3 uses, not a second one):
 * ready → "found and ready"; applicable+enabled but not yet readable →
 * "added, still preparing" (never "turn it on" for a source that already is
 * on); otherwise falls through to the historical decline text, unchanged.
 *
 * An already usable manual for the confirmed identity stays ready with
 * automatic acquisition disabled. Other flag-off states have no lookup
 * progress, and a record for a different identity is ignored.
 */
export async function currentManualSearchStatus(
  tenantId: string,
  notebookId: string,
  confirmed: ConfirmedIdentity,
  proposedIdentity: { manufacturer: string; model: string } | null,
  sources: readonly NotebookSource[],
  deps: { env?: Record<string, string | undefined>; groundedTurn?: boolean } = {},
): Promise<ManualSearchStatus | null> {
  const automaticAcquisition = acquisitionEnabled(tenantId, deps.env);
  const rec = automaticAcquisition ? await readAcquisition(tenantId, notebookId) : null;
  const confirmedKey = acquisitionKey(confirmed);
  if (!rec || (confirmedKey && rec.key !== confirmedKey)) {
    const linked = currentManualSourceStatus(sources, confirmed);
    if (!linked || !confirmed.manufacturer || !confirmed.model ||
        (!automaticAcquisition && linked.sourceState !== "ready")) return null;
    return { manufacturer: confirmed.manufacturer, model: confirmed.model, ...linked };
  }

  const candidateIdentity: ConfirmedIdentity | null = !confirmedKey && proposedIdentity
    ? { identityStatus: "user_confirmed", manufacturer: proposedIdentity.manufacturer, model: proposedIdentity.model, catalogNumber: "" }
    : null;
  const candidateKey = candidateIdentity ? acquisitionKey(candidateIdentity) : null;

  let manufacturer: string;
  let model: string;
  let key: string;
  let basis: "confirmed" | "candidate";
  let identity: ConfirmedIdentity;
  if (confirmedKey && rec.key === confirmedKey && confirmed.manufacturer && confirmed.model) {
    manufacturer = confirmed.manufacturer;
    model = confirmed.model;
    key = confirmedKey;
    basis = "confirmed";
    identity = confirmed;
  } else if (candidateKey && proposedIdentity && candidateIdentity && rec.key === candidateKey) {
    manufacturer = proposedIdentity.manufacturer;
    model = proposedIdentity.model;
    key = candidateKey;
    basis = "candidate";
    identity = candidateIdentity;
  } else {
    return null;
  }

  const status = { manufacturer, model, ...(rec.started_at ? { startedAt: rec.started_at } : {}) };
  // Only advertise Ready if the applicable manual is in the same response's Sources.
  const linked = currentManualSourceStatus(sources, identity);
  if (linked) {
    // Offer the saved coverage page for the same verified PDF that confers
    // readiness. The download record and document must prove the pinned bytes.
    const publication = reviewedManualFor({ manufacturer, model, catalogNumber: identity.catalogNumber });
    const ready = publication && linked.sourceState === "ready" ? approvedReadySource(sources, identity, publication) : null;
    const manualUrl = publication && ready && ready.docId === linked.readySourceDocId &&
      rec.linked === true && rec.doc_id === ready.docId && rec.reviewed_digest === publication.sha256 &&
      rec.file_id && rec.file_id === ready.fileId
      ? savedCopyPageUrl(rec.file_id, publication.page, deps.env ?? process.env)
      : null;
    return { ...status, ...linked, ...(manualUrl ? { manualUrl } : {}) };
  }
  if (applicableDisabledSource(sources, identity)) {
    return {
      ...status, running: false, sourceState: "disabled",
      message: `I found the official documentation for the ${manufacturer} ${model} and added it to this notebook's Sources, but it's turned off there now. Turn it back on in Sources to ask from it.`,
    };
  }
  const reconciled = await reconcileAcquisition(tenantId, notebookId, rec);
  if (!reconciled) return null;
  if (reconciled.state === "running") return { ...status, running: true };
  if (reconciled.state === "complete" && reconciled.doc_id && !reconciled.source_removed &&
      !sources.some((source) => source.docId === reconciled.doc_id)) {
    // The claim can settle after this GET's Sources read. Wait for a snapshot
    // that includes the attachment before treating this generation as settled.
    return { ...status, running: true, sourceState: "preparing", message: "The manual is being added to Sources." };
  }
  // The latest answer was already grounded in a document for this confirmed
  // identity (the shared library can ground it even when this notebook's own
  // search failed), so a "couldn't download" note under it is noise. Settle
  // quietly: no message, no URL. Never null — the follower would keep polling
  // and then show "Still searching". (#5958)
  if (deps.groundedTurn && basis === "confirmed") return { ...status, running: false };
  const message = acquisitionDeclineText(reconciled, key, `${manufacturer} ${model}`, basis);
  const manualUrl = !reconciled.attached_indexed && !reconciled.source_removed
    ? acquisitionManualUrl(reconciled) : null;
  return {
    ...status, running: false, sourceState: reconciled.source_removed ? "removed" : "unavailable",
    ...(message ? { message } : {}), ...(manualUrl ? { manualUrl } : {}),
  };
}
