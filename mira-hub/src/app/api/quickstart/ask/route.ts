import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { createHash } from "crypto";
import { withTenantContext } from "@/lib/tenant-context";
import { cascadeComplete, type CascadeMessage } from "@/lib/llm/cascade";
import {
  retrieveManualChunks,
  buildGroundedContext,
  chunksToSources,
  isRefusalAnswer,
  withUngroundedNotice,
  type ManualChunk,
  type ManualSource,
} from "@/lib/manual-rag";
import { stripConflictingVendors } from "@/lib/vendor-relevance";
import { isBlockedHost, isPublicHttpsUrl } from "@/lib/safe-download";
import {
  flagDirectiveFor, matchActiveSafetyIncidents, matchSafetyStop, safetyFlagHeaders, withSafetyFlag,
} from "@/lib/safety-classifier";
import { englishSearchQuery } from "@/capabilities/answer-language";
import { citationsUsedInAnswer, normalizeCitationMarkers, refusalVerdict, stripOrphanCitationMarkers, withStepSafety } from "@/capabilities/answer-shape";
import { translateForSearch } from "@/capabilities/translate-for-search";
import { detectPromptLeak, PROMPT_LEAK_REFUSAL } from "@/capabilities/prompt-leak-guard";
import { citationSourceKey } from "@/capabilities/citation-source-key";
import {
  lookupOemPackItems,
  oemPackItemToApprovedReference,
  type OemPackCitation,
} from "@/capabilities/oem-pack-lookup";
import {
  chunkMatchesCodeToken,
  evaluateQuickstartFallback,
  mergeQuickstartChunks,
  resolveQuickstartCitationTitle,
} from "@/capabilities/quickstart-retrieval";

export const dynamic = "force-dynamic";

// Per-IP-hash rate limit for this public, unauthenticated LLM endpoint.
// In-memory (per-instance) — sufficient while the hub runs as a single
// container (see root CLAUDE.md Container Map). Mirrors the intent of
// /api/public/report's DB-backed IP-hash limiter. If the hub scales
// horizontally, port to a shared store / quickstart_rate table.
const QUICKSTART_MAX_PER_MIN = 20;
const QUICKSTART_WINDOW_MS = 60_000;
const quickstartHits = new Map<string, number[]>();

function quickstartRateLimited(ipHash: string): boolean {
  const now = Date.now();
  const cutoff = now - QUICKSTART_WINDOW_MS;
  const hits = (quickstartHits.get(ipHash) ?? []).filter((t) => t > cutoff);
  hits.push(now);
  quickstartHits.set(ipHash, hits);
  if (quickstartHits.size > 5000) {
    for (const [k, v] of quickstartHits) {
      if (v.every((t) => t <= cutoff)) quickstartHits.delete(k);
    }
  }
  return hits.length > QUICKSTART_MAX_PER_MIN;
}

// See /api/quickstart/manufacturers/route.ts for the rationale on
// QUICKSTART_TENANT_ID. Production sets it via Doppler / docker-compose;
// fallback is the founder's tenant where the seeded OEM corpus lives.
const QUICKSTART_FALLBACK_TENANT_ID = "78917b56-f85f-43bb-9a08-1bb98a6cd6c3";

function quickstartTenantId(): string {
  return process.env.QUICKSTART_TENANT_ID?.trim() || QUICKSTART_FALLBACK_TENANT_ID;
}

interface AskPayload {
  manufacturer?: string;
  question?: string;
}

interface AskResponse {
  answer: string;
  citations: Array<
    ManualSource &
      Partial<OemPackCitation> & {
        unverifiedReason?: "unresolved_source_locator" | "unverified_corpus_row";
      }
  >;
  provider: string | null;
}

// Codex #4891 F13: restatable grounding/abstention guidance — a correct
// answer declining to state an uncited parameter number, register address,
// terminal number, torque/voltage/current value, part number, or fault-code
// meaning (and redirecting to the manual section instead) legitimately
// echoes this exact list and instruction. Carved into its own constant so
// it can be named in `detectPromptLeak`'s `exclude`. Kept as the exact
// original wrapped text (same embedded newlines + 2-space continuation
// indent as the four array entries it replaces below) so splicing it back
// into `SYSTEM_PROMPT`'s array+join construction renders byte-identically —
// proved by an exact-equality test in quickstart-ask-prompt-leak-guard.test.ts
// against the pre-carve-out literal value.
export const QUICKSTART_UNCITED_VALUE_CAUTION =
  "Never state a specific parameter number, register address, terminal\n  number, torque/voltage/current value, part number or fault-code meaning\n  unless a CONTEXT chunk you cite says it. For those, say which manual\n  section to check instead (e.g. 'the drive manual's parameter list').";

export const SYSTEM_PROMPT = [
  "You are MIRA, a maintenance intelligence assistant for industrial",
  "equipment. You are answering an anonymous user on a public quickstart",
  "page — they have no namespace yet, and you must NEVER pretend to know",
  "their plant context.",
  "",
  "Rules:",
  "- ALWAYS answer. A technician with a down machine needs help now; a",
  "  refusal sends them to a generic chatbot that will not show its source.",
  "- Two kinds of statement, never mixed up:",
  "  1. From a manual: anything the CONTEXT block supports. Cite it with",
  "     [n] markers matching the numbered chunks. Only the plain [n] form.",
  "  2. General guidance: anything the CONTEXT does not cover. Put it",
  "     under the heading 'General guidance (not from a manual):' and give",
  "     practical, standard industrial-maintenance advice.",
  `- ${QUICKSTART_UNCITED_VALUE_CAUTION}`,
  "- Answer in the language the technician wrote in. Keep manual titles,",
  "  parameter names and citations as they are.",
  "- Keep answers tight — 4-8 short bullets max. A maintenance tech is",
  "  reading this on a phone in a noisy plant.",
  "- Lead with the most likely cause + a specific corrective step. Then",
  "  list 2-3 alternative causes ranked by probability.",
  "- End with a one-line confirmation question if the symptom is",
  "  ambiguous (e.g. 'Is the drive faulting on power-up or under load?').",
].join("\n");

/**
 * POST /api/quickstart/ask
 *
 * Public, no-auth answer endpoint for the Twilio-moment landing page.
 * Runs BM25 against `knowledge_entries` (manufacturer-scoped if provided),
 * builds a grounded context, and runs the standard Groq → Cerebras →
 * Gemini cascade. The system prompt separates cited manual facts ([n]) from
 * labeled general guidance; it answers instead of refusing (2026-09-27).
 *
 * Body: { manufacturer?: string; question: string }
 * Returns: { answer, citations: [{ index, title, url, page }], provider }
 * A provider outage also returns error with the displayable warning and outage message.
 */
function hasVerifiedPublicHttpsUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || !isPublicHttpsUrl(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname.includes(".")) return false;
    return !isBlockedHost(parsed.hostname);
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  if (!process.env.NEON_DATABASE_URL) {
    return NextResponse.json({ error: "DB not configured" }, { status: 503 });
  }

  // Rate limit before any work — we never store raw IPs.
  const rlHdrs = await headers();
  const rawIp =
    rlHdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    rlHdrs.get("x-real-ip") ??
    "unknown";
  const ipHash = createHash("sha256").update(rawIp).digest("hex");
  if (quickstartRateLimited(ipHash)) {
    return NextResponse.json(
      { error: "Too many requests — slow down and try again in a minute." },
      { status: 429 },
    );
  }

  let body: AskPayload;
  try {
    body = (await req.json()) as AskPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const question = (body.question ?? "").trim();
  if (!question) {
    return NextResponse.json({ error: "question is required" }, { status: 400 });
  }
  if (question.length > 1000) {
    return NextResponse.json(
      { error: "question too long (>1000 chars)" },
      { status: 400 },
    );
  }
  const manufacturer = (body.manufacturer ?? "").trim() || null;

  // SAFETY HARD-STOP — before retrieval and before any provider call, as every
  // other chat route gates (asset, node, notebook, hub/ask). The IP rate limit
  // above necessarily runs first: the question is not known until the body is
  // parsed. The classifier carries the educational carve-out ("what is LOTO?"
  // is a question, not a hazard report), so the stranger questions this route
  // exists for still answer. Same stop shape as the sibling routes (#3876).
  // OWNER DECISION 2026-09-27 (Mike): "no answer blocking, just safety flags".
  // A matched hazard adds a prompt directive and a banner above the answer;
  // it never replaces the answer.
  const activeIncidents = matchActiveSafetyIncidents(question);
  const safetyTrigger = matchSafetyStop(question) ?? activeIncidents[0]?.id ?? null;

  // Non-English questions search the English corpus in English (answered in their own language).
  const searchQuery = await englishSearchQuery(question, translateForSearch);
  // Pull the top-K chunks.
  let chunks: ManualChunk[] = [];
  const oemCitations = new Map<string, OemPackCitation>();
  try {
    chunks = await withTenantContext(quickstartTenantId(), async (client) =>
      retrieveManualChunks(client, quickstartTenantId(), searchQuery, {
        manufacturer,
        topK: 6,
      }),
    );
  } catch (err) {
    console.error("[quickstart/ask] retrieval failed:", err);
    // Continue — the model can still refuse with no context.
  }

  const fallback = evaluateQuickstartFallback(chunks, searchQuery, manufacturer);
  if (fallback.shouldFallback) {
    const structuredChunks: ManualChunk[] = [];
    const codeFocusedChunks: ManualChunk[] = [];
    try {
      const items = await withTenantContext(quickstartTenantId(), (client) =>
        lookupOemPackItems(client, searchQuery, {
          manufacturer,
          approvedOnly: true,
          requirePublicSource: true,
          allowManufacturerCodeLookup: true,
          limit: 6,
        }),
      );
      for (const item of items) {
        const reference = oemPackItemToApprovedReference(item);
        if (!reference) continue;
        structuredChunks.push(reference.chunk);
        oemCitations.set(citationSourceKey(reference.chunk), reference.citation);
      }
    } catch (err) {
      console.error("[quickstart/ask] OEM pack retrieval failed:", err);
    }

    // When the question names an explicit alphanumeric fault code that
    // manual-rag's single-letter code pass does not extract (e.g. BE1, BE0-2,
    // F4, OC1) and neither BM25 nor approved OEM packs matched it yet, run a
    // terse code-focused pass against knowledge_entries so loose BM25 OR hits
    // (e.g. "crane hoist" on a radio pendant) cannot starve the exact fault.
    if (
      fallback.unindexedCodePassTokens.length > 0 &&
      !structuredChunks.some((c) =>
        fallback.unindexedCodePassTokens.some((code) => chunkMatchesCodeToken(c, code)),
      )
    ) {
      try {
        const terseHits = await withTenantContext(quickstartTenantId(), async (client) =>
          retrieveManualChunks(client, quickstartTenantId(), fallback.unindexedCodePassTokens.join(" "), {
            manufacturer,
            topK: 6,
          }),
        );
        codeFocusedChunks.push(...terseHits);
      } catch (err) {
        console.error("[quickstart/ask] terse fault-code retrieval failed:", err);
      }
    }

    chunks = mergeQuickstartChunks({
      primary: chunks,
      structured: structuredChunks,
      codeFocused: codeFocusedChunks,
      missingCodes: fallback.missingAlphanumericCodes,
      topK: 6,
    });
  }

  // Cross-vendor conflict strip (mirrors rag_worker.CROSS_VENDOR_FILTER): the
  // tenant-only / OR fallback in retrieveManualChunks can surface a chunk from
  // the wrong manufacturer (e.g. a Siemens chunk for a Danfoss question). Drop
  // those before they reach the context and the citation list. Prefer the
  // explicit manufacturer the user picked; otherwise infer the vendor from the
  // question text. No-op when no vendor resolves, and never strips to empty.
  chunks = stripConflictingVendors(chunks, manufacturer ?? question);

  const context = buildGroundedContext(chunks);
  const userMsg = context
    ? `CONTEXT:\n${context}\n\n---\n\nUSER QUESTION:\n${question}`
    : `(no manuals indexed for this question yet)\n\nUSER QUESTION:\n${question}`;

  const messages: CascadeMessage[] = [
    {
      role: "system",
      content: withStepSafety(
        safetyTrigger ? `${SYSTEM_PROMPT}\n\n${flagDirectiveFor(safetyTrigger, activeIncidents)}` : SYSTEM_PROMPT,
      ),
    },
    { role: "user", content: userMsg },
  ];

  const result = await cascadeComplete(messages, {
    maxTokens: 700,
    temperature: 0.1,
    timeoutMs: 20_000,
  });

  if (!result) {
    // The Quickstart client displays error on non-2xx responses. API consumers
    // also receive the existing answer field with the same guidance.
    const message = withSafetyFlag(
      "Sorry — every model provider is unreachable right now. Try again in a minute.",
      safetyTrigger,
      activeIncidents,
    );
    return NextResponse.json(
      { error: message, answer: message, citations: [], provider: null },
      { status: 503, headers: safetyFlagHeaders(safetyTrigger) },
    );
  }

  // Suppress phantom citation cards on a refusal: chunks render 1:1, so an
  // answer that says "I don't have manuals for that" would otherwise ship with
  // up-to-6 citation cards — the contradiction reported in PR #1875. When the
  // model refuses, it cited nothing, so the citation list is a lie. (#1875)
  // Model citation hygiene (#4032): some providers emit their own tool-citation
  // markers ("【1†L3-L4】"); normalize them to the [n] form the page renders.
  const answerText = normalizeCitationMarkers(result.content);

  // Codex #4891 F9 (round 5 — architectural inversion): compare ONLY against
  // the PROTECTED CORE — `SYSTEM_PROMPT` itself, not `messages[0].content`
  // (the full turn-assembled system message: SYSTEM_PROMPT + the optional
  // safety-flag directive + withStepSafety's ISOLATION_STEP_RULE).
  // `SYSTEM_PROMPT` is already a fixed-only constant — it never has per-turn
  // data concatenated into its own text (the retrieved manual CONTEXT rides
  // in the USER message, which this check never touches; the safety-flag
  // directive and ISOLATION_STEP_RULE are concatenated SEPARATELY, never
  // inside `SYSTEM_PROMPT` itself) — so neither of those conditionally-
  // appended directives needs a carve-out or an `exclude` entry: they're out
  // of scope by construction, for these and any directive added later. A
  // full-prompt echo still contains `SYSTEM_PROMPT` as a literal substring,
  // so signal 1 still fires. Same reused refusal/response shape this route
  // already returns everywhere else (`{answer, citations, provider}` — see
  // the `!result` branch above for provider exhaustion): never a new
  // response shape, and this route makes NO DB write to guard against
  // persisting the leak.
  //
  // Codex #4891 F13 (round 7): `SYSTEM_PROMPT` itself still contained one
  // restatable grounding/abstention span — the uncited-value caution — mixed
  // inline (not conditionally appended), so it needed the SAME carve-and-
  // splice treatment F9/F10 gave the notebook route's base prompts. See
  // `QUICKSTART_UNCITED_VALUE_CAUTION`'s definition above for the carve-out
  // and the byte-identical-rendering proof; excluded here so a correct
  // abstention echoing it is never mistaken for a leak.
  const leak = detectPromptLeak(SYSTEM_PROMPT, answerText, [QUICKSTART_UNCITED_VALUE_CAUTION]);
  if (leak.leaked) {
    console.error(`[quickstart/ask] pre-display REJECTED ${leak.violation}: ${leak.detail}`);
    return NextResponse.json(
      {
        answer: withSafetyFlag(PROMPT_LEAK_REFUSAL, safetyTrigger, activeIncidents),
        citations: [],
        provider: result.provider,
      } as AskResponse,
      { status: 200, headers: safetyFlagHeaders(safetyTrigger) },
    );
  }

  // Ship only the sources the answer actually cited: a general-guidance answer
  // must not arrive with six unrelated source cards (the #1875 contradiction,
  // generalized now that the route answers instead of refusing).
  const firstChunkByKey = new Map<string, ManualChunk>();
  for (const c of chunks) {
    const key = citationSourceKey(c);
    if (!firstChunkByKey.has(key)) firstChunkByKey.set(key, c);
  }
  const uniquePageKeys = [...firstChunkByKey.keys()];
  const allSources = chunksToSources(chunks).map((source, i) => {
    const key = uniquePageKeys[i];
    const firstChunk = firstChunkByKey.get(key);
    const oemCitation = oemCitations.get(key);
    const merged = {
      ...source,
      ...oemCitation,
    };
    const hasResolvedPublicUrl = hasVerifiedPublicHttpsUrl(merged.url);
    const verified =
      (Boolean(oemCitation) && hasResolvedPublicUrl) ||
      (merged.verified === true && hasResolvedPublicUrl);
    const base = {
      ...merged,
      title: resolveQuickstartCitationTitle(firstChunk, merged.title, oemCitation),
      verified,
    };
    if (!verified) {
      return {
        ...base,
        unverifiedReason: (hasResolvedPublicUrl
          ? "unverified_corpus_row"
          : "unresolved_source_locator") as "unresolved_source_locator" | "unverified_corpus_row",
      };
    }
    return base;
  });
  const availableCitations = allSources.map(({ index }) => ({ citationId: String(index) }));
  const refused = isRefusalAnswer(answerText) || refusalVerdict(answerText, {
    docGrounded: chunks.length > 0,
    citations: availableCitations,
  });
  const cited = new Set(
    refused ? [] : citationsUsedInAnswer(answerText, availableCitations).map((c) => c.citationId),
  );
  const citations = allSources.filter((source) => cited.has(String(source.index)));

  // Grounding-honesty floor (#4224 Defect B): an answer that cited nothing must
  // SAY it isn't grounded — like the authenticated notebook does — instead of
  // arriving as a confident wall of text under the page's "if we can't cite a
  // source, we say so" promise. isRefusalAnswer() already carries its own
  // admission, so it is left alone (never double-stamped).
  const cleaned = stripOrphanCitationMarkers(result.content, citations.map(({ index }) => ({ citationId: String(index) })));
  const answerBody = citations.length === 0 && !refused ? withUngroundedNotice(cleaned) : cleaned;

  return NextResponse.json(
    {
      answer: withSafetyFlag(answerBody, safetyTrigger, activeIncidents),
      citations,
      provider: result.provider,
    } as AskResponse,
    { headers: safetyFlagHeaders(safetyTrigger) },
  );
}
