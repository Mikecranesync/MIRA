import { Capacitor } from "@capacitor/core";
import {
  assertModelFitsDevice,
  OFFLINE_MODEL_MANIFESTS,
  PHI4_MINI_Q4_MANIFEST,
  QWEN25_15B_Q4_MANIFEST,
  selectDefaultModelForDevice,
  type DeviceMemoryInfo,
  type LocalLLMPlugin,
  type OfflineModelManifest,
} from "../plugins/local-llm-contract";
import { LocalLLM } from "../plugins/local-llm";
import type { ConceptPair, PackItem, PackResult } from "./pack-search";

const MAX_QUESTION_CHARS = 1000;
const DEFAULT_TEMPERATURE = 0.2;

export interface SynthesisBounds {
  maxContextChars: number;
  maxItemExcerptChars: number;
  maxCrosswalkExcerptChars: number;
  defaultMaxTokens: number;
  generationTimeoutMs: number;
}

export function getSynthesisBounds(maxContextTokens: number): SynthesisBounds {
  if (maxContextTokens <= 1024) {
    return {
      maxContextChars: 1800,
      maxItemExcerptChars: 400,
      maxCrosswalkExcerptChars: 200,
      defaultMaxTokens: 220,
      generationTimeoutMs: 60_000,
    };
  }
  return {
    maxContextChars: 3600,
    maxItemExcerptChars: 700,
    maxCrosswalkExcerptChars: 320,
    defaultMaxTokens: 384,
    generationTimeoutMs: 90_000,
  };
}

const GROUNDED_SYSTEM_PROMPT =
  "Select the most relevant entry from ONLY the numbered manual pack excerpts. " +
  "Respond with its entry number alone, or 0 if none applies. Do not write an answer.";

export interface LocalSynthesisPrompt {
  systemPrompt: string;
  userPrompt: string;
  optionCount: number;
}

export interface LocalSynthesisOptions {
  question: string;
  packResult: PackResult;
  onRequestStarted?: (requestId: string) => void;
  signal?: AbortSignal;
  modelId?: string;
  maxTokens?: number;
  temperature?: number;
  plugin?: LocalLLMPlugin;
  platform?: string;
}

function formatPages(printed: string | null, pdf: string | null): string {
  const parts = [printed && `printed p. ${printed}`, pdf && `PDF p. ${pdf}`].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "manual page unavailable";
}

function truncateText(value: string | null | undefined, maxChars: number): string {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatLookupEntry(item: PackItem, maxExcerptChars: number): string {
  const pageText =
    item.provenance_tier === "manual_cited"
      ? formatPages(item.printed_page, item.pdf_page)
      : item.provenance_tier === "shipped_pack"
        ? `shipped pack, ${formatPages(item.printed_page, item.pdf_page)}`
        : "manual page unavailable";
  const header = `[${item.doc_id} | ${[item.series, item.code].filter(Boolean).join(" ")} | ${item.title} | ${pageText}]`;
  const excerpt = truncateText(item.excerpt || item.body, maxExcerptChars);
  return excerpt ? `${header}\n${excerpt}` : header;
}

function formatCrosswalkEntry(pair: ConceptPair, maxExcerptChars: number): string {
  const srcPage = pair.source_page || "page unavailable";
  const tgtPage = pair.target_page || "page unavailable";
  const srcDetail = truncateText(pair.source_excerpt || pair.source_title, maxExcerptChars);
  const tgtDetail = truncateText(pair.target_excerpt || pair.target_title, maxExcerptChars);
  const lines = [
    `[${pair.label}: ${pair.source_series} ${pair.source_code} (${pair.source_doc_id}, ${srcPage}) -> ${pair.target_series} ${pair.target_code} (${pair.target_doc_id}, ${tgtPage})]`,
  ];
  if (srcDetail) lines.push(`Source: ${srcDetail}`);
  if (tgtDetail) lines.push(`Target: ${tgtDetail}`);
  return lines.join("\n");
}

function packEntries(packResult: PackResult, bounds: SynthesisBounds): string[] {
  if (packResult.kind === "crosswalk") {
    return packResult.pairs.map((pair) => formatCrosswalkEntry(pair, bounds.maxCrosswalkExcerptChars));
  }
  return packResult.items.map((item) => formatLookupEntry(item, bounds.maxItemExcerptChars));
}

export function buildLocalSynthesisPrompt(
  question: string,
  packResult: PackResult,
  maxContextTokens = PHI4_MINI_Q4_MANIFEST.maxContextTokens,
): LocalSynthesisPrompt {
  const bounds = getSynthesisBounds(maxContextTokens);
  const cleanQuestion = truncateText(question, MAX_QUESTION_CHARS);
  const entries = packEntries(packResult, bounds);

  const bounded: string[] = [];
  let usedChars = 0;
  for (const entry of entries) {
    const numbered = `${bounded.length + 1}. ${entry}`;
    const separatorChars = bounded.length > 0 ? 2 : 0;
    const remaining = bounds.maxContextChars - usedChars - separatorChars;
    if (remaining < 80) break;
    const slice = numbered.length <= remaining ? numbered : truncateText(numbered, remaining);
    bounded.push(slice);
    usedChars += separatorChars + slice.length;
  }

  return {
    systemPrompt: GROUNDED_SYSTEM_PROMPT,
    userPrompt: `Question: ${cleanQuestion}\n\nOffline Pack Excerpts:\n${bounded.join("\n\n")}`,
    optionCount: bounded.length,
  };
}

function resolveManifest(
  requestedModelId: string | undefined,
  device: DeviceMemoryInfo | null,
): OfflineModelManifest | null {
  if (requestedModelId) {
    const known = OFFLINE_MODEL_MANIFESTS.find((m) => m.modelId === requestedModelId);
    if (known) return known;
  }
  const selected = device ? selectDefaultModelForDevice(device, false) : QWEN25_15B_Q4_MANIFEST;
  return requestedModelId && selected ? { ...selected, modelId: requestedModelId } : selected;
}

function nextRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function synthesizeWithLocalLLM(
  opts: LocalSynthesisOptions,
): Promise<number | null> {
  const platform = opts.platform ?? Capacitor.getPlatform?.();
  const referenceCount = opts.packResult.kind === "lookup" ? opts.packResult.items.length : opts.packResult.pairs.length;
  if (platform !== "android" || opts.signal?.aborted || referenceCount === 0) {
    return null;
  }

  const plugin = opts.plugin ?? LocalLLM;

  let listener: { remove: () => Promise<void> } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abortListener: (() => void) | null = null;

  try {
    let device: DeviceMemoryInfo | null = null;
    try {
      device = await plugin.getDeviceMemory();
    } catch {
      device = null;
    }
    if (opts.signal?.aborted) {
      return null;
    }

    const manifest = resolveManifest(opts.modelId, device);
    if (!manifest) return null;
    const status = await plugin.getModelStatus({ modelId: manifest.modelId });
    if (!status.installed || !status.sha256Verified || !status.path) {
      return null;
    }

    let effectiveContextTokens = manifest.maxContextTokens;
    if (!status.loaded) {
      const mem = device ?? (await plugin.getDeviceMemory());
      assertModelFitsDevice(
        {
          ...manifest,
          modelId: status.modelId || manifest.modelId,
          sizeBytes: status.sizeBytes > 0 ? status.sizeBytes : manifest.sizeBytes,
        },
        mem,
        false,
      );
      const loadResult = await plugin.loadModel({
        modelPath: status.path,
        contextTokens: manifest.maxContextTokens,
        threads: 4,
        gpuLayers: 0,
      });
      if (!loadResult.loaded) {
        return null;
      }
      if (
        typeof loadResult.effectiveContextTokens === "number" &&
        Number.isFinite(loadResult.effectiveContextTokens) &&
        loadResult.effectiveContextTokens > 0
      ) {
        effectiveContextTokens = Math.min(manifest.maxContextTokens, loadResult.effectiveContextTokens);
      }
    }

    if (opts.signal?.aborted) {
      return null;
    }

    const bounds = getSynthesisBounds(effectiveContextTokens);
    const { systemPrompt, userPrompt, optionCount } = buildLocalSynthesisPrompt(
      opts.question,
      opts.packResult,
      effectiveContextTokens,
    );
    if (!optionCount) return null;
    const requestId = nextRequestId();
    let accumulated = "";
    let settled = false;
    let cancelled = false;
    let finishFn: ((value: string | null) => void) | null = null;

    listener = await plugin.addListener("token", (ev) => {
      if (ev.requestId !== requestId || settled) return;
      if (ev.token) {
        // A selector is tiny. Keep a bounded prefix and reject overflow.
        accumulated = (accumulated + ev.token).slice(0, 17);
      }
      if (ev.done) {
        finishFn?.(ev.cancelled ? null : accumulated.trim() || null);
      }
    });

    if (opts.signal?.aborted) {
      return null;
    }

    const resultPromise = new Promise<string | null>((resolve) => {
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      finishFn = finish;

      const cancelAndFinish = () => {
        if (settled) return;
        cancelled = true;
        void plugin.cancelGeneration({ requestId }).catch(() => {});
        finish(null);
      };

      if (opts.signal) {
        abortListener = () => cancelAndFinish();
        opts.signal.addEventListener("abort", abortListener, { once: true });
      }

      timer = setTimeout(() => cancelAndFinish(), bounds.generationTimeoutMs);

      opts.onRequestStarted?.(requestId);
      if (opts.signal?.aborted) {
        finish(null);
        return;
      }
      void plugin
        .generateStream({
          requestId,
          systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
          maxTokens: opts.maxTokens ?? bounds.defaultMaxTokens,
          temperature: opts.temperature ?? DEFAULT_TEMPERATURE,
        })
        .catch(() => finish(null));
    });

    const output = await resultPromise;
    if (cancelled || !output || accumulated.length > 16 || !/^[1-9]\d*$/.test(output)) return null;
    const index = Number(output) - 1;
    return index < optionCount ? index : null;
  } catch {
    return null;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (abortListener && opts.signal) {
      opts.signal.removeEventListener("abort", abortListener);
    }
    if (listener) {
      await listener.remove().catch(() => {});
    }
  }
}
