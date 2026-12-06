import { Capacitor, registerPlugin } from "@capacitor/core";
import { ApiError } from "../api/client";
import type { ChatTurn } from "../lib/sse";
import { evaluateOfflineSafety } from "./offline-safety";
import { searchBundledPack, type PackResult } from "./pack-search";

const VERIFIED = "OFFLINE — Verified Pack";
const REFERENCE = "OFFLINE — Pack Reference";
const GENERAL = "OFFLINE — General Guidance";
const SAFETY = "OFFLINE — Safety Interlock";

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

function localTurn(answer: string, label: string): ChatTurn {
  return {
    answer,
    citations: [],
    status: "answered",
    evidenceBasis: label === VERIFIED ? "offline_manual" : "offline_general",
    evidenceLabel: label,
  };
}

function manualPage(printed: string | null, pdf: string | null): string {
  return [printed && `printed p. ${printed}`, pdf && `PDF p. ${pdf}`].filter(Boolean).join(", ");
}

const NO_MATCH =
  "I couldn’t find a matching entry in the offline packs. Check the drive nameplate and search with its exact model and the full fault code. Record the code and when it appeared. Follow your site’s isolation procedure before inspecting equipment.";

export async function answerOffline(
  question: string,
  search: (text: string) => Promise<PackResult> = searchBundledPack,
): Promise<ChatTurn> {
  const safetyText = question.replace(/\s+/g, " ").replace(/\b480\s*(?:volts?|v)\b/gi, "480V").trim();
  const safety = evaluateOfflineSafety(safetyText);
  if (safety.triggered && safety.hardRefusal) {
    return {
      ...localTurn(
        `**${SAFETY}**\n\n${safety.banner}\n\n${safety.requiredChecklist.map((step) => `- ${step}`).join("\n")}\n\n${safety.standardRefs.join(" · ")}`,
        SAFETY,
      ),
      safetyTrigger: safety.hazardClasses.join(", "),
    };
  }

  let result: PackResult;
  try {
    result = await search(question);
  } catch {
    return localTurn(
      "The offline drive packs are unavailable. Record the exact model, fault code, and when the fault appeared. Follow your site’s isolation procedure before inspecting equipment.",
      GENERAL,
    );
  }

  if (result.kind === "crosswalk" && result.pairs.length > 0) {
    const rows = result.pairs.map((pair) => {
      const source = `${pair.source_series} ${pair.source_code} (${pair.source_doc_id}${pair.source_page ? `, ${pair.source_page}` : ", page unavailable"})`;
      const target = `${pair.target_series} ${pair.target_code} (${pair.target_doc_id}${pair.target_page ? `, ${pair.target_page}` : ", page unavailable"})`;
      return `- **${pair.label}** — ${source} → ${target}`;
    });
    return localTurn(
      `These packs map related functions. Confirm the destination model and check its manual for ratings, settings, and wiring before planning a replacement.\n\n${rows.join("\n")}`,
      REFERENCE,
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
    const verified = items.every((item) =>
      item.provenance_tier === "manual_cited" && manualPage(item.printed_page, item.pdf_page) &&
      !item.trust_tier.startsWith("candidate_"),
    );
    return localTurn(
      `${lines.join("\n")}\n\nConfirm the exact model and manual revision before applying equipment-specific guidance.`,
      verified ? VERIFIED : REFERENCE,
    );
  }

  return localTurn(NO_MATCH, GENERAL);
}
