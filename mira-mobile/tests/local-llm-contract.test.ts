import { describe, expect, it } from "vitest";
import {
  assertModelFitsDevice,
  LocalLLM,
  PHI4_MINI_Q4_MANIFEST,
  QWEN25_15B_Q4_MANIFEST,
  selectDefaultModelForDevice,
  STORAGE_SAFETY_MARGIN_BYTES,
  TAB_S9_FE_SAFE_MODELS,
  type DeviceMemoryInfo,
  type OfflineModelManifest,
} from "../src/plugins/local-llm";

const TAB_S9_FE_DEVICE: DeviceMemoryInfo = {
  totalRamMb: 6144,
  availableRamMb: 2800,
  freeStorageMb: 40_000,
  recommendedMaxModelBytes: 1_500_000_000,
};

const HIGH_RAM_12GB_DEVICE: DeviceMemoryInfo = {
  totalRamMb: 12_288,
  availableRamMb: 6500,
  freeStorageMb: 80_000,
  recommendedMaxModelBytes: 4_800_000_000,
};

describe("Local LLM manifests, device selection, and memory guard", () => {
  it("pins exact verified Qwen2.5 1.5B Q4_K_M HuggingFace artifact metadata", () => {
    expect(QWEN25_15B_Q4_MANIFEST).toEqual({
      modelId: "qwen2.5-1.5b-q4",
      displayName: "Qwen2.5 1.5B",
      backend: "llama_cpp_jni",
      filename: "Qwen2.5-1.5B-Instruct-Q4_K_M.gguf",
      downloadUrl:
        "https://huggingface.co/bartowski/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf",
      sha256: "1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370",
      sizeBytes: 986_048_768,
      minDeviceRamMb: 4000,
      maxContextTokens: 1024,
      quantization: "Q4_K_M",
    });
    expect(QWEN25_15B_Q4_MANIFEST.sizeBytes).toBeLessThanOrEqual(1_500_000_000);
    expect(QWEN25_15B_Q4_MANIFEST.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(TAB_S9_FE_SAFE_MODELS).toEqual([QWEN25_15B_Q4_MANIFEST]);
  });

  it("pins Phi-4-mini Q4_K_M to high-RAM (>=7500 MB) devices with n_ctx=2048", () => {
    expect(PHI4_MINI_Q4_MANIFEST).toEqual({
      modelId: "phi4-mini-q4",
      displayName: "Phi-4-mini 3.8B (Q4_K_M)",
      backend: "llama_cpp_jni",
      filename: "microsoft_Phi-4-mini-instruct-Q4_K_M.gguf",
      downloadUrl:
        "https://huggingface.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF/resolve/main/microsoft_Phi-4-mini-instruct-Q4_K_M.gguf",
      sha256: "01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2",
      sizeBytes: 2_491_874_688,
      minDeviceRamMb: 7500,
      maxContextTokens: 2048,
      quantization: "Q4_K_M",
    });
    expect(TAB_S9_FE_SAFE_MODELS).not.toContain(PHI4_MINI_Q4_MANIFEST);
  });

  it("selects Qwen on 6 and 7 GB devices and Phi where it is eligible", () => {
    const selected6Gb = selectDefaultModelForDevice(TAB_S9_FE_DEVICE);
    expect(selected6Gb).toBe(QWEN25_15B_Q4_MANIFEST);
    expect(selected6Gb?.maxContextTokens).toBe(1024);

    expect(selectDefaultModelForDevice({ ...HIGH_RAM_12GB_DEVICE, totalRamMb: 7000 })).toBe(QWEN25_15B_Q4_MANIFEST);

    const selected12Gb = selectDefaultModelForDevice(HIGH_RAM_12GB_DEVICE);
    expect(selected12Gb).toBe(PHI4_MINI_Q4_MANIFEST);
    expect(selected12Gb?.maxContextTokens).toBe(2048);
  });

  it("falls back for storage or native limits and returns no default if neither model fits", () => {
    expect(selectDefaultModelForDevice({ ...HIGH_RAM_12GB_DEVICE, freeStorageMb: 2000 }))
      .toBe(QWEN25_15B_Q4_MANIFEST);
    expect(selectDefaultModelForDevice({ ...HIGH_RAM_12GB_DEVICE, recommendedMaxModelBytes: 1_500_000_000 }))
      .toBe(QWEN25_15B_Q4_MANIFEST);
    expect(selectDefaultModelForDevice({ ...TAB_S9_FE_DEVICE, totalRamMb: 3200 })).toBeNull();
  });

  it("rejects phi4-mini on Samsung Galaxy Tab S9 FE (6 GB RAM) and accepts it on 12 GB devices", () => {
    expect(() => assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, TAB_S9_FE_DEVICE)).toThrow(
      /requires >=7500 MB RAM/i,
    );
    expect(() => assertModelFitsDevice(PHI4_MINI_Q4_MANIFEST, HIGH_RAM_12GB_DEVICE)).not.toThrow();
  });

  it("rejects models exceeding recommendedMaxModelBytes on Tab S9 FE", () => {
    const tooLarge: OfflineModelManifest = {
      ...QWEN25_15B_Q4_MANIFEST,
      modelId: "qwen2.5-7b-q4",
      sizeBytes: 4_400_000_000,
    };
    expect(() => assertModelFitsDevice(tooLarge, TAB_S9_FE_DEVICE)).toThrow(/exceeds safe device cap/i);
  });

  it("rejects devices below minDeviceRamMb", () => {
    expect(() =>
      assertModelFitsDevice(QWEN25_15B_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        totalRamMb: 3072,
      }),
    ).toThrow(/requires >=4000 MB RAM/i);
  });

  it("rejects devices without 512 MB free storage margin above model size", () => {
    const exactRequiredMb =
      (QWEN25_15B_Q4_MANIFEST.sizeBytes + STORAGE_SAFETY_MARGIN_BYTES) / (1024 * 1024);
    expect(() =>
      assertModelFitsDevice(QWEN25_15B_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        freeStorageMb: Math.floor(exactRequiredMb) - 1,
      }),
    ).toThrow(/Insufficient free storage/i);

    expect(() =>
      assertModelFitsDevice(QWEN25_15B_Q4_MANIFEST, {
        ...TAB_S9_FE_DEVICE,
        freeStorageMb: Math.ceil(exactRequiredMb),
      }),
    ).not.toThrow();
  });
});

describe("LocalLLMWeb fallback bridge", () => {
  it("reports Android requirement for native methods and resolves safely on cleanup calls", async () => {
    await expect(LocalLLM.getDeviceMemory()).rejects.toThrow(/Android/i);
    await expect(LocalLLM.getModelStatus({ modelId: QWEN25_15B_Q4_MANIFEST.modelId })).rejects.toThrow(/Android/i);
    await expect(
      LocalLLM.downloadModel({
        modelId: QWEN25_15B_Q4_MANIFEST.modelId,
        url: QWEN25_15B_Q4_MANIFEST.downloadUrl,
        sha256: QWEN25_15B_Q4_MANIFEST.sha256,
        sizeBytes: QWEN25_15B_Q4_MANIFEST.sizeBytes,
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

    await expect(LocalLLM.deleteModel({ modelId: QWEN25_15B_Q4_MANIFEST.modelId })).resolves.toBeUndefined();
    await expect(LocalLLM.cancelGeneration({ requestId: "r1" })).resolves.toBeUndefined();
    await expect(LocalLLM.unloadModel()).resolves.toBeUndefined();

    const handle = await LocalLLM.addListener("downloadProgress", () => {});
    await expect(handle.remove()).resolves.toBeUndefined();
  });
});
