import { Capacitor, registerPlugin } from "@capacitor/core";
import { ApiError } from "../api/client";
import type { ChatTurn } from "../lib/sse";
import { synthesizeWithLocalLLM } from "./local-llm-synthesizer";
import { evaluateOfflineSafety } from "./offline-safety";
import { searchBundledPack, type PackResult } from "./pack-search";

const VERIFIED = "OFFLINE — Verified Pack";
const VERIFIED_AI = "OFFLINE — Verified Pack (Local AI)";
const REFERENCE = "OFFLINE — Pack Reference";
const REFERENCE_AI = "OFFLINE — Pack Reference (Local AI)";
const GENERAL = "OFFLINE — General Guidance";
const LOCAL_MODEL_GENERAL = "OFFLINE — Local Model (General Guidance)";
const SAFETY = "OFFLINE — Safety Interlock";

export interface OfflineSynthesisParams {
  question: string;
  packResult: PackResult;
  onToken?: (partialText: string) => void;
  onRequestStarted?: (requestId: string) => void;
  signal?: AbortSignal;
  modelId?: string;
}

export interface OfflineAnswerOptions {
  synthesize?: (params: OfflineSynthesisParams) => Promise<string | null>;
  onToken?: (partialText: string) => void;
  onRequestStarted?: (requestId: string) => void;
  signal?: AbortSignal;
  modelId?: string;
}

export function supportsOfflinePacks(): boolean {
  return Capacitor.getPlatform?.() === "android";
}

export function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

const OfflineConnectivity = registerPlugin<{ getStatus(): Promise<{ connected: boolean }> }>("OfflineConnectivity");

export async function isOfflineForPacks(): Promise<boolean> {
  if (isOffline()) return true;
  if (!supportsOfflinePacks()) return false;

  try {
    return (await OfflineConnectivity.getStatus()).connected === false;
  } catch {
    // An unavailable bridge leaves typed transport errors and manual entry as fallbacks.
    return false;
  }
}

export function isTransportFailure(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "network";
}

function localTurn(answer: string, label: string, basis?: "offline_manual" | "offline_general"): ChatTurn {
  return {
    answer,
    citations: [],
    status: "answered",
    evidenceBasis: basis ?? (label === VERIFIED || label === VERIFIED_AI ? "offline_manual" : "offline_general"),
    evidenceLabel: label,
  };
}

function manualPage(printed: string | null, pdf: string | null): string {
  return [printed && `printed p. ${printed}`, pdf && `PDF p. ${pdf}`].filter(Boolean).join(", ");
}

const NO_MATCH =
  "I couldn’t find a matching entry in the offline packs. Check the drive nameplate and search with its exact model and the full fault code. Record the code and when it appeared. Follow your site’s isolation procedure before inspecting equipment.";

const LOTO_REMINDER =
  "Follow your site’s Lockout/Tagout (LOTO) and zero-energy isolation procedure before hands-on inspection.";

async function trySynthesize(
  question: string,
  packResult: PackResult,
  options?: OfflineAnswerOptions,
): Promise<string | null> {
  if (options?.signal?.aborted) return null;
  const run = options?.synthesize ?? synthesizeWithLocalLLM;
  try {
    const out = await run({
      question,
      packResult,
      onToken: options?.onToken,
      onRequestStarted: options?.onRequestStarted,
      signal: options?.signal,
      modelId: options?.modelId,
    });
    const trimmed = out?.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

export async function answerOffline(
  question: string,
  search: (text: string) => Promise<PackResult> = searchBundledPack,
  options?: OfflineAnswerOptions,
): Promise<ChatTurn> {
  // Layer 1: Deterministic Safety Interlock (ALWAYS FIRST — zero SQLite or LLM calls on hardRefusal).
  const safetyText = question.replace(/\s+/g, " ").replace(/\b480\s*(?:volts?|v)\b/gi, "480V").trim();
  const safety = evaluateOfflineSafety(safetyText);
  if (safety.triggered && safety.hardRefusal) {
    return {
      ...localTurn(
        [
          `**${SAFETY}**`,
          safety.banner,
          safety.requiredChecklist.map((step) => `- ${step}`).join("\n"),
          safety.standardRefs.join(" · "),
        ].filter(Boolean).join("\n\n"),
        SAFETY,
        "offline_general",
      ),
      safetyTrigger: safety.hazardClasses.join(", "),
    };
  }

  // Layer 2: Authoritative SQLite FTS5 Pack Retrieval.
  let result: PackResult;
  try {
    result = await search(question);
  } catch {
    return localTurn(
      "The offline drive packs are unavailable. Record the exact model, fault code, and when the fault appeared. Follow your site’s isolation procedure before inspecting equipment.",
      GENERAL,
    );
  }

  // Layer 3: Optional Grounded Local LLM synthesis (falls back to exact Phase 3A deterministic answer).
  if (result.kind === "crosswalk" && result.pairs.length > 0) {
    const rows = result.pairs.map((pair) => {
      const source = `${pair.source_series} ${pair.source_code} (${pair.source_doc_id}${pair.source_page ? `, ${pair.source_page}` : ", page unavailable"})`;
      const target = `${pair.target_series} ${pair.target_code} (${pair.target_doc_id}${pair.target_page ? `, ${pair.target_page}` : ", page unavailable"})`;
      return `- **${pair.label}** — ${source} → ${target}`;
    });
    const synthesized = await trySynthesize(question, result, options);
    if (synthesized) {
      return localTurn(
        `${synthesized}\n\n${rows.join("\n")}\n\nConfirm the destination model and check its manual for ratings, settings, and wiring before planning a replacement.`,
        REFERENCE_AI,
        "offline_general",
      );
    }
    return localTurn(
      `These packs map related functions. Confirm the destination model and check its manual for ratings, settings, and wiring before planning a replacement.\n\n${rows.join("\n")}`,
      REFERENCE,
      "offline_general",
    );
  }

  if (result.kind === "lookup" && result.items.length > 0) {
    const items = result.items.filter((item, index, all) =>
      all.findIndex((other) => other.series === item.series && other.code === item.code && other.title === item.title) === index,
    );
    const lines = items.map((item) => {
      const page = item.provenance_tier === "manual_cited" ? manualPage(item.printed_page, item.pdf_page) : "";
      const source = item.provenance_tier === "shipped_pack" ? "shipped pack, " : "";
      return `- **${item.title}** — ${[item.series, item.code].filter(Boolean).join(" ")} (${item.doc_id}, ${source}${page || "manual page unavailable"})`;
    });
    const verified = Boolean(
      items.every((item) =>
        item.provenance_tier === "manual_cited" && manualPage(item.printed_page, item.pdf_page) &&
        !item.trust_tier.startsWith("candidate_"),
      ),
    );
    const synthesized = await trySynthesize(question, { kind: "lookup", items }, options);
    if (synthesized) {
      return localTurn(
        `${synthesized}\n\n${lines.join("\n")}\n\nConfirm the exact model and manual revision before applying equipment-specific guidance.`,
        verified ? VERIFIED_AI : REFERENCE_AI,
        verified ? "offline_manual" : "offline_general",
      );
    }
    return localTurn(
      `${lines.join("\n")}\n\nConfirm the exact model and manual revision before applying equipment-specific guidance.`,
      verified ? VERIFIED : REFERENCE,
      verified ? "offline_manual" : "offline_general",
    );
  }

  const synthesized = await trySynthesize(question, result, options);
  if (synthesized) {
    const hasLoto = /\b(?:loto|lockout|tagout|isolation)\b/i.test(synthesized);
    return localTurn(
      hasLoto ? synthesized : `${synthesized}\n\n${LOTO_REMINDER}`,
      LOCAL_MODEL_GENERAL,
      "offline_general",
    );
  }

  return localTurn(NO_MATCH, GENERAL);
}
