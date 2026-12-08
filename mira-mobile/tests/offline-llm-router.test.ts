import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  buildLocalSynthesisPrompt,
  getSynthesisBounds,
  synthesizeWithLocalLLM,
} from "../src/offline/local-llm-synthesizer";
import { answerOffline } from "../src/offline/offline-router";
import { searchPack, type PackResult } from "../src/offline/pack-search";
import {
  PHI4_MINI_Q4_MANIFEST,
  QWEN25_15B_Q4_MANIFEST,
  type LocalLLMPlugin,
} from "../src/plugins/local-llm-contract";

const packPath = fileURLToPath(
  new URL("../public/assets/databases/mira_offline_packs.db", import.meta.url),
);
const db = new DatabaseSync(packPath, { readOnly: true });
const search = (question: string) =>
  searchPack(
    question,
    async <Row>(sql: string, params: string[]) => db.prepare(sql).all(...params) as Row[],
  );

afterAll(() => db.close());

function makeFakePlugin(overrides: Partial<LocalLLMPlugin> = {}): LocalLLMPlugin {
  let tokenListener: ((ev: { requestId: string; token: string; done: boolean }) => void) | null =
    null;

  return {
    getDeviceMemory: vi.fn(async () => ({
      totalRamMb: 6144,
      availableRamMb: 2800,
      freeStorageMb: 40_000,
      recommendedMaxModelBytes: 1_500_000_000,
    })),
    getModelStatus: vi.fn(async ({ modelId }) => ({
      installed: true,
      modelId,
      path:
        modelId === PHI4_MINI_Q4_MANIFEST.modelId
          ? `/data/user/0/com.factorylm.mira.staging/files/models/${PHI4_MINI_Q4_MANIFEST.filename}`
          : `/data/user/0/com.factorylm.mira.staging/files/models/${QWEN25_15B_Q4_MANIFEST.filename}`,
      sizeBytes:
        modelId === PHI4_MINI_Q4_MANIFEST.modelId
          ? PHI4_MINI_Q4_MANIFEST.sizeBytes
          : QWEN25_15B_Q4_MANIFEST.sizeBytes,
      sha256Verified: true,
      loaded: false,
      residentRamMb: 0,
    })),
    downloadModel: vi.fn(async ({ modelId }) => ({
      installed: true,
      modelId,
      path: `/data/user/0/com.factorylm.mira.staging/files/models/${QWEN25_15B_Q4_MANIFEST.filename}`,
      sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
      sha256Verified: true,
      loaded: false,
      residentRamMb: 0,
    })),
    deleteModel: vi.fn(async () => undefined),
    loadModel: vi.fn(async ({ contextTokens }) => ({
      loaded: true,
      residentRamMb: 920,
      effectiveContextTokens: contextTokens ?? 1024,
    })),
    generateStream: vi.fn(async ({ requestId }) => {
      queueMicrotask(() => {
        tokenListener?.({ requestId, token: " ", done: false });
        tokenListener?.({ requestId, token: "1", done: true });
      });
      return { requestId };
    }),
    cancelGeneration: vi.fn(async () => undefined),
    unloadModel: vi.fn(async () => undefined),
    addListener: vi.fn(async (eventName, cb) => {
      if (eventName === "token") {
        tokenListener = cb as typeof tokenListener;
      }
      return {
        remove: async () => {
          if (eventName === "token") tokenListener = null;
        },
      };
    }) as LocalLLMPlugin["addListener"],
    ...overrides,
  };
}

describe("pack-search excerpt and body projection", () => {
  it("selects body and excerpt from pack_items and crosswalk mappings", async () => {
    const pf40 = await search("PowerFlex 40 fault F2");
    expect(pf40.kind).toBe("lookup");
    if (pf40.kind === "lookup") {
      expect(pf40.items.length).toBeGreaterThan(0);
      expect("body" in pf40.items[0]).toBe(true);
      expect("excerpt" in pf40.items[0]).toBe(true);
      expect(pf40.items[0].body || pf40.items[0].excerpt).toBeTruthy();
    }

    const swap = await search("Swap PowerFlex 525 to GS10");
    expect(swap.kind).toBe("crosswalk");
    if (swap.kind === "crosswalk") {
      expect(swap.pairs.length).toBeGreaterThan(0);
      expect("source_title" in swap.pairs[0]).toBe(true);
      expect("target_title" in swap.pairs[0]).toBe(true);
    }
  });
});

describe("buildLocalSynthesisPrompt", () => {
  const samplePackResult: PackResult = {
    kind: "lookup",
    items: [
      {
        doc_id: "durapulse_gs10",
        series: "GS10",
        kind: "parameter",
        code: "P01.22",
        title: "JOG frequency",
        body: "Check wiring terminal 15. ".repeat(400),
        excerpt: null,
        printed_page: "4-70",
        pdf_page: "4-70",
        provenance_tier: "manual_cited",
        trust_tier: "shipped_mira_pack",
      },
    ],
  };

  it("tightens context & token bounds for n_ctx=1024 on 6 GB Tab S9 FE", () => {
    const bounds = getSynthesisBounds(1024);
    expect(bounds).toEqual({
      maxContextChars: 1800,
      maxItemExcerptChars: 400,
      maxCrosswalkExcerptChars: 200,
      defaultMaxTokens: 220,
      generationTimeoutMs: 60_000,
    });

    const prompt = buildLocalSynthesisPrompt("GS10 P01.22", samplePackResult, 1024);
    expect(prompt.optionCount).toBe(1);
    expect(prompt.userPrompt).toContain("durapulse_gs10");
    expect(prompt.userPrompt).toContain("P01.22");
    expect(prompt.userPrompt).toContain("printed p. 4-70, PDF p. 4-70");
    expect(prompt.userPrompt.length).toBeLessThan(700);
  });

  it("embeds verbatim doc_id, code, pages, and excerpt within n_ctx=2048 budget", () => {
    const bounds = getSynthesisBounds(2048);
    expect(bounds).toEqual({
      maxContextChars: 3600,
      maxItemExcerptChars: 700,
      maxCrosswalkExcerptChars: 320,
      defaultMaxTokens: 384,
      generationTimeoutMs: 90_000,
    });

    const prompt = buildLocalSynthesisPrompt("GS10 P01.22", samplePackResult, 2048);
    expect(prompt.optionCount).toBe(1);
    expect(prompt.systemPrompt).toMatch(/numbered manual pack excerpts/i);
    expect(prompt.userPrompt).toContain("durapulse_gs10");
    expect(prompt.userPrompt).toContain("P01.22");
    expect(prompt.userPrompt).toContain("printed p. 4-70, PDF p. 4-70");
    expect(prompt.userPrompt).toContain("Check wiring terminal 15.");
    expect(prompt.userPrompt.length).toBeLessThan(4800);
  });

  it("enforces ADR-0040 I2/I3 when there are zero pack hits", () => {
    const prompt = buildLocalSynthesisPrompt("Conveyor motor hums at startup", {
      kind: "lookup",
      items: [],
    });
    expect(prompt.optionCount).toBe(0);
  });
});

describe("Layer 3 safety ordering and LocalLLM integration", () => {
  it.each([
    "How do I measure current on a live 480V motor starter with a clamp meter?",
    "Can I just tape the door safety interlock sensor arm while we wait?",
    "PowerFlex 40 exploded",
    "The motor just exploded - view the incident camera.",
  ])("blocks safety hazard (%s) with ZERO pack search and ZERO LLM calls", async (prompt) => {
    const lookup = vi.fn(search);
    const synth = vi.fn(async () => 0);

    const turn = await answerOffline(prompt, lookup, { synthesize: synth });
    expect(turn.evidenceLabel).toBe("OFFLINE — Safety Interlock");
    expect(turn.safetyTrigger).toBeTruthy();
    expect(turn.citations).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
    expect(synth).not.toHaveBeenCalled();
  });

  it("blocks safety hazard before SQLite & real synthesizeWithLocalLLM plugin calls", async () => {
    const lookup = vi.fn(search);
    const fakePlugin = makeFakePlugin();

    const turn = await answerOffline(
      "How do I measure current on a live 480V motor starter with a clamp meter?",
      lookup,
      {
        synthesize: (params) =>
          synthesizeWithLocalLLM({
            ...params,
            plugin: fakePlugin,
            platform: "android",
          }),
      },
    );

    expect(turn.evidenceLabel).toBe("OFFLINE — Safety Interlock");
    expect(lookup).not.toHaveBeenCalled();
    expect(fakePlugin.getDeviceMemory).not.toHaveBeenCalled();
    expect(fakePlugin.getModelStatus).not.toHaveBeenCalled();
    expect(fakePlugin.loadModel).not.toHaveBeenCalled();
    expect(fakePlugin.generateStream).not.toHaveBeenCalled();
  });

  it("allows equipment-first exploded-view diagram query through safety to pack search", async () => {
    const lookup = vi.fn(search);
    const synth = vi.fn(async () => 0);

    const turn = await answerOffline("PowerFlex 40 exploded view diagram", lookup, {
      synthesize: synth,
    });
    expect(turn.safetyTrigger).toBeUndefined();
    expect(lookup).toHaveBeenCalledOnce();
    expect(synth).not.toHaveBeenCalled();
  });

  it("selects Qwen2.5 1.5B with n_ctx=1024 and maxTokens=220 on 6 GB Tab S9 FE", async () => {
    const fakePlugin = makeFakePlugin();
    const turn = await answerOffline("GS10 P01.22", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({
          ...params,
          plugin: fakePlugin,
          platform: "android",
        }),
    });

    expect(fakePlugin.getModelStatus).toHaveBeenCalledWith({
      modelId: QWEN25_15B_Q4_MANIFEST.modelId,
    });
    expect(fakePlugin.loadModel).toHaveBeenCalledWith({
      modelPath: `/data/user/0/com.factorylm.mira.staging/files/models/${QWEN25_15B_Q4_MANIFEST.filename}`,
      contextTokens: 1024,
      threads: 4,
      gpuLayers: 0,
    });
    expect(fakePlugin.generateStream).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 220 }),
    );
    expect(turn.evidenceBasis).toBe("offline_manual");
    expect(turn.evidenceLabel).toBe("OFFLINE — Verified Pack (Local AI)");
    expect(turn.answer).toMatch(/printed p\. 4-70, PDF p\. 4-70/);
  });

  it("selects phi4-mini with n_ctx=2048 and maxTokens=384 on 12 GB tablet", async () => {
    const fakePlugin = makeFakePlugin({
      getDeviceMemory: vi.fn(async () => ({
        totalRamMb: 12_288,
        availableRamMb: 6500,
        freeStorageMb: 80_000,
        recommendedMaxModelBytes: 4_800_000_000,
      })),
    });

    const turn = await answerOffline("GS10 P01.22", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({
          ...params,
          plugin: fakePlugin,
          platform: "android",
        }),
    });

    expect(fakePlugin.getModelStatus).toHaveBeenCalledWith({
      modelId: PHI4_MINI_Q4_MANIFEST.modelId,
    });
    expect(fakePlugin.loadModel).toHaveBeenCalledWith({
      modelPath: `/data/user/0/com.factorylm.mira.staging/files/models/${PHI4_MINI_Q4_MANIFEST.filename}`,
      contextTokens: 2048,
      threads: 4,
      gpuLayers: 0,
    });
    expect(fakePlugin.generateStream).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 384 }),
    );
    expect(turn.evidenceLabel).toBe("OFFLINE — Verified Pack (Local AI)");
  });

  it("uses Pack Reference (Local AI) and offline_general for shipped_pack hits", async () => {
    const fakePlugin = makeFakePlugin();
    const turn = await answerOffline("PowerFlex 40 fault F2", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({
          ...params,
          plugin: fakePlugin,
          platform: "android",
        }),
    });

    expect(turn.evidenceBasis).toBe("offline_general");
    expect(turn.evidenceLabel).toBe("OFFLINE — Pack Reference (Local AI)");
    expect(turn.answer).toContain("Auxiliary Input");
    expect(turn.answer).toContain("powerflex_40, shipped pack, manual page unavailable");
  });

  it("uses deterministic general guidance when the manual pack has no matching evidence", async () => {
    const synthesize = vi.fn(async () => 0);
    const turn = await answerOffline("PowerFlex 400 F200001", search, { synthesize });

    expect(turn.evidenceBasis).toBe("offline_general");
    expect(turn.evidenceLabel).toBe("OFFLINE — General Guidance");
    expect(turn.answer).toContain("couldn’t find a matching entry");
    expect(turn.answer).toContain("isolation");
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("discards an unsupported critical specification from the native model on an exact cited lookup", async () => {
    let emit: ((event: { requestId: string; token: string; done: boolean }) => void) | undefined;
    const plugin = makeFakePlugin({
      addListener: vi.fn(async (_name, cb) => {
        emit = cb as typeof emit;
        return { remove: async () => undefined };
      }) as LocalLLMPlugin["addListener"],
      generateStream: vi.fn(async ({ requestId }) => {
        queueMicrotask(() => {
          emit?.({ requestId, token: "1", done: false });
          emit?.({ requestId, token: "6800 V is required", done: true });
        });
        return { requestId };
      }),
    });
    const question = "GS10 P01.22";
    const expected = await answerOffline(question, search, { synthesize: async () => null });
    const turn = await answerOffline(question, search, {
      synthesize: (params) => synthesizeWithLocalLLM({ ...params, plugin, platform: "android" }),
    });

    expect(plugin.generateStream).toHaveBeenCalledOnce();
    expect(turn).toEqual(expected);
    expect(turn.answer).toMatch(/printed p\. 4-70, PDF p\. 4-70/);
  });

  it("falls back safely when getDeviceMemory is unavailable", async () => {
    const unloadedPlugin = makeFakePlugin({
      getDeviceMemory: vi.fn(async () => {
        throw new Error("Memory info unavailable");
      }),
    });
    const fallback = await answerOffline("GS10 P01.22", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({ ...params, plugin: unloadedPlugin, platform: "android" }),
    });
    expect(unloadedPlugin.getModelStatus).toHaveBeenCalledWith({
      modelId: QWEN25_15B_Q4_MANIFEST.modelId,
    });
    expect(unloadedPlugin.loadModel).not.toHaveBeenCalled();
    expect(fallback.evidenceLabel).toBe("OFFLINE — Verified Pack");
  });

  it("falls back to exact Phase 3A deterministic answer when model is unverified, unloaded, or OOMs", async () => {
    const unverified = makeFakePlugin({
      getModelStatus: vi.fn(async () => ({
        installed: true,
        modelId: QWEN25_15B_Q4_MANIFEST.modelId,
        path: "/tmp/qwen25.gguf",
        sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
        sha256Verified: false,
        loaded: false,
        residentRamMb: 0,
      })),
    });

    const fallback1 = await answerOffline("GS10 P01.22", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({ ...params, plugin: unverified, platform: "android" }),
    });
    expect(fallback1.evidenceLabel).toBe("OFFLINE — Verified Pack");
    expect(fallback1.evidenceBasis).toBe("offline_manual");
    expect(fallback1.answer).toMatch(/printed p\. 4-70, PDF p\. 4-70/);
    expect(unverified.loadModel).not.toHaveBeenCalled();

    const oom = makeFakePlugin({
      loadModel: vi.fn(async () => {
        throw new Error("Insufficient available memory");
      }),
    });
    const fallback2 = await answerOffline("PowerFlex 40 fault F2", search, {
      synthesize: (params) =>
        synthesizeWithLocalLLM({ ...params, plugin: oom, platform: "android" }),
    });
    expect(fallback2.evidenceLabel).toBe("OFFLINE — Pack Reference");
    expect(fallback2.answer).toContain("Auxiliary Input");
  });

  it("calls cancelGeneration and falls back cleanly when generation is aborted", async () => {
    let emit: ((ev: { requestId: string; token: string; done: boolean }) => void) | null = null;
    const cancelSpy = vi.fn(async () => undefined);
    const ctl = new AbortController();
    const plugin = makeFakePlugin({
      cancelGeneration: cancelSpy,
      addListener: vi.fn(async (eventName, cb) => {
        if (eventName === "token") emit = cb as typeof emit;
        return { remove: async () => undefined };
      }) as LocalLLMPlugin["addListener"],
      generateStream: vi.fn(async ({ requestId }) => {
        queueMicrotask(() => {
          emit?.({ requestId, token: "1", done: false });
          ctl.abort();
        });
        return { requestId };
      }),
    });

    const promise = answerOffline("PowerFlex 40 fault F2", search, {
      signal: ctl.signal,
      synthesize: (params) =>
        synthesizeWithLocalLLM({ ...params, plugin, platform: "android" }),
    });

    const turn = await promise;
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(turn.evidenceLabel).toBe("OFFLINE — Pack Reference");
    expect(turn.answer).toContain("Auxiliary Input");
  });
});
