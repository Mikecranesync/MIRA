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
const SAFETY = "OFFLINE — Safety Interlock";
const WARNING = "OFFLINE — Safety Warning";

export interface OfflineSynthesisParams {
  question: string;
  packResult: PackResult;
  onRequestStarted?: (requestId: string) => void;
  signal?: AbortSignal;
  modelId?: string;
}

export interface OfflineAnswerOptions {
  synthesize?: (params: OfflineSynthesisParams) => Promise<number | null>;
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

async function selectReference(
  question: string,
  packResult: PackResult,
  options?: OfflineAnswerOptions,
): Promise<number | null> {
  if (options?.signal?.aborted) return null;
  const run = options?.synthesize ?? synthesizeWithLocalLLM;
  try {
    const index = await run({
      question,
      packResult,
      onRequestStarted: options?.onRequestStarted,
      signal: options?.signal,
      modelId: options?.modelId,
    });
    const count = packResult.kind === "lookup" ? packResult.items.length : packResult.pairs.length;
    return !options?.signal?.aborted && index !== null && Number.isInteger(index) && index >= 0 && index < count
      ? index : null;
  } catch {
    return null;
  }
}

function preferredReferenceFirst(rows: string[], index: number | null): string[] {
  return index === null ? rows : [rows[index], ...rows.filter((_, position) => position !== index)];
}

export async function answerOffline(
  question: string,
  search: (text: string) => Promise<PackResult> = searchBundledPack,
  options?: OfflineAnswerOptions,
): Promise<ChatTurn> {
  // Preserve the shared emergency-report advice before retrieval or local generation.
  const safetyText = question.replace(/\s+/g, " ").replace(/\b480\s*(?:volts?|v)\b/gi, "480V").trim();
  const safety = evaluateOfflineSafety(safetyText);
  if (safety.triggered) {
    const label = safety.hardRefusal ? SAFETY : WARNING;
    return {
      ...localTurn(
        [
          `**${label}**`,
          safety.banner,
          safety.requiredChecklist.map((step) => `- ${step}`).join("\n"),
          safety.standardRefs.join(" · "),
        ].filter(Boolean).join("\n\n"),
        label,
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

  // Local inference can rank pack evidence. The answer is rendered from the retrieved rows.
  if (result.kind === "crosswalk" && result.pairs.length > 0) {
    const rows = result.pairs.map((pair) => {
      const source = `${pair.source_series} ${pair.source_code} (${pair.source_doc_id}${pair.source_page ? `, ${pair.source_page}` : ", page unavailable"})`;
      const target = `${pair.target_series} ${pair.target_code} (${pair.target_doc_id}${pair.target_page ? `, ${pair.target_page}` : ", page unavailable"})`;
      return `- **${pair.label}** — ${source} → ${target}`;
    });
    const selection = await selectReference(question, result, options);
    return localTurn(
      `These packs map related functions. Confirm the destination model and check its manual for ratings, settings, and wiring before planning a replacement.\n\n${preferredReferenceFirst(rows, selection).join("\n")}`,
      selection === null ? REFERENCE : REFERENCE_AI,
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
    const selection = await selectReference(question, { kind: "lookup", items }, options);
    const label = selection === null ? (verified ? VERIFIED : REFERENCE) : (verified ? VERIFIED_AI : REFERENCE_AI);
    return localTurn(
      `${preferredReferenceFirst(lines, selection).join("\n")}\n\nConfirm the exact model and manual revision before applying equipment-specific guidance.`,
      label,
      verified ? "offline_manual" : "offline_general",
    );
  }

  return localTurn(NO_MATCH, GENERAL);
}
