import { describe, expect, it } from "vitest";
import {
  assertModelFitsDevice,
  LocalLLM,
  PHI4_MINI_Q4_MANIFEST,
  STORAGE_SAFETY_MARGIN_BYTES,
  TAB_S9_FE_SAFE_MODELS,
  type DeviceMemoryInfo,
  type OfflineModelManifest,
} from "../src/plugins/local-llm";

const TAB_S9_FE_DEVICE: DeviceMemoryInfo = {
  totalRamMb: 6144,
  availableRamMb: 2800,
  freeStorageMb: 40_000,
  recommendedMaxModelBytes: 2_600_000_000,
};

describe("PHI4_MINI_Q4_MANIFEST and device memory guard", () => {
  it("pins exact verified Phi-4-mini Q4_K_M HuggingFace artifact metadata", () => {
    expect(PHI4_MINI_Q4_MANIFEST).toEqual({
      modelId: "phi4-mini-q4",
      displayName: "Phi-4-mini 3.8B (Q4_K_M)",
      backend: "llama_cpp_jni",
      filename: "microsoft_Phi-4-mini-instruct-Q4_K_M.gguf",
      downloadUrl:
        "https://huggingface.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF/resolve/main/microsoft_Phi-4-mini-instruct-Q4_K_M.gguf",
      sha256: "01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2",
      sizeBytes: 2_491_874_688,
      minDeviceRamMb: 5500,
      maxContextTokens: 2048,
      quantization: "Q4_K_M",
    });
    expect(PHI4_MINI_Q4_MANIFEST.sizeBytes).toBeLessThanOrEqual(2_600_000_000);
    expect(PHI4_MINI_Q4_MANIFEST.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(TAB_S9_FE_SAFE_MODELS).toContain(PHI4_MINI_Q4_MANIFEST);
  });

  it("accepts phi4-mini on Samsung Galaxy Tab S9 FE (6 GB RAM)", () => {
    expect(() => assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, TAB_S9_FE_DEVICE)).not.toThrow();
  });

  it("rejects 7B+ weights exceeding the 2.6 GB ceiling on Tab S9 FE", () => {
    const tooLarge: OfflineModelManifest = {
      ...PHI4_MINI_Q4_MANIFEST,
      modelId: "qwen2.5-7b-q4",
      sizeBytes: 4_400_000_000,
    };
    expect(() => assertModelFitsDevice(tooLarge, TAB_S9_FE_DEVICE)).toThrow(/exceeds safe device cap/i);
  });

  it("rejects devices below minDeviceRamMb", () => {
    expect(() =>
      assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        totalRamMb: 4096,
      }),
    ).toThrow(/requires >=5500 MB RAM/i);
  });

  it("rejects devices without 512 MB free storage margin above model size", () => {
    const exactRequiredMb =
      (PHI4_MINI_Q4_MANIFEST.sizeBytes + STORAGE_SAFETY_MARGIN_BYTES) / (1024 * 1024);
    expect(() =>
      assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        freeStorageMb: Math.floor(exactRequiredMb) - 1,
      }),
    ).toThrow(/Insufficient free storage/i);

    expect(() =>
      assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        freeStorageMb: Math.ceil(exactRequiredMb),
      }),
    ).not.toThrow();
  });
});

describe("LocalLLMWeb fallback bridge", () => {
  it("reports Android requirement for native methods and resolves safely on cleanup calls", async () => {
    await expect(LocalLLM.getDeviceMemory()).rejects.toThrow(/Android/i);
    await expect(LocalLLM.getModelStatus({ modelId: "phi4-mini-q4" })).rejects.toThrow(/Android/i);
    await expect(
      LocalLLM.downloadModel({
        modelId: "phi4-mini-q4",
        url: PHI4_MINI_Q4_MANIFEST.downloadUrl,
        sha256: PHI4_MINI_Q4_MANIFEST.sha256,
        sizeBytes: PHI4_MINI_Q4_MANIFEST.sizeBytes,
      }),
    ).rejects.toThrow(/Android/i);
    await expect(LocalLLM.loadModel({ modelPath: "/tmp/m.gguf" })).rejects.toThrow(/unavailable/i);
    await expect(
      LocalLLM.generateStream({
        requestId: "r1",
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toThrow(/unavailable/i);

    await expect(LocalLLM.deleteModel({ modelId: "phi4-mini-q4" })).resolves.toBeUndefined();
    await expect(LocalLLM.cancelGeneration({ requestId: "r1" })).resolves.toBeUndefined();
    await expect(LocalLLM.unloadModel()).resolves.toBeUndefined();

    const handle = await LocalLLM.addListener("downloadProgress", () => {});
    await expect(handle.remove()).resolves.toBeUndefined();
  });
});
