export type LocalEngineBackend = "llama_cpp_jni" | "litert_lm_npu";

export interface OfflineModelManifest {
  modelId: string;
  displayName: string;
  backend: LocalEngineBackend;
  filename: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
  minDeviceRamMb: number;
  maxContextTokens: number;
  quantization: string;
}

export const STORAGE_SAFETY_MARGIN_BYTES = 512_000_000;

export const PHI4_MINI_Q4_MANIFEST: OfflineModelManifest = {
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
};

export const TAB_S9_FE_SAFE_MODELS: readonly OfflineModelManifest[] = [
  PHI4_MINI_Q4_MANIFEST,
];

export interface DeviceMemoryInfo {
  totalRamMb: number;
  availableRamMb: number;
  freeStorageMb: number;
  recommendedMaxModelBytes: number;
}

export interface ModelStatus {
  installed: boolean;
  modelId: string;
  path: string | null;
  sizeBytes: number;
  sha256Verified: boolean;
  loaded: boolean;
  residentRamMb: number;
}

export type ModelDownloadPhase = "downloading" | "verifying" | "ready" | "error";

export interface ModelDownloadProgressEvent {
  modelId: string;
  bytesDownloaded: number;
  totalBytes: number;
  phase: ModelDownloadPhase;
  error?: string;
}

export interface DownloadModelOptions {
  modelId: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  wifiOnly?: boolean;
  filename?: string;
}

export interface LoadModelOptions {
  modelPath: string;
  contextTokens?: number;
  threads?: number;
  gpuLayers?: number; // 0 for CPU NEON on Exynos 1380; >0 if Vulkan/OpenCL validated
}

export interface GenerateOptions {
  requestId: string;
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  maxTokens?: number;
  temperature?: number;
}

export interface TokenEvent {
  requestId: string;
  token: string;
  done: boolean;
  tokensPerSec?: number;
}

export interface LocalLLMPlugin {
  getDeviceMemory(): Promise<DeviceMemoryInfo>;
  getModelStatus(opts: { modelId: string }): Promise<ModelStatus>;
  downloadModel(opts: DownloadModelOptions): Promise<ModelStatus>;
  deleteModel(opts: { modelId: string }): Promise<void>;
  loadModel(opts: LoadModelOptions): Promise<{
    loaded: boolean;
    residentRamMb: number;
    effectiveContextTokens?: number;
  }>;
  generateStream(opts: GenerateOptions): Promise<{ requestId: string }>;
  cancelGeneration(opts: { requestId: string }): Promise<void>;
  unloadModel(): Promise<void>;
  addListener(
    eventName: "token",
    listenerFunc: (ev: TokenEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: "downloadProgress",
    listenerFunc: (ev: ModelDownloadProgressEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

/** Guardrail: refuse to download or load a model that exceeds RAM or storage headroom. */
export function assertModelFitsDevice(
  model: OfflineModelManifest,
  device: DeviceMemoryInfo,
): void {
  if (!Number.isFinite(device.totalRamMb) || device.totalRamMb < model.minDeviceRamMb) {
    throw new Error(
      `Model ${model.modelId} requires >=${model.minDeviceRamMb} MB RAM, device has ${device.totalRamMb} MB.`,
    );
  }
  if (
    !Number.isFinite(device.recommendedMaxModelBytes) ||
    model.sizeBytes > device.recommendedMaxModelBytes
  ) {
    throw new Error(
      `Model ${model.modelId} (${Math.round(model.sizeBytes / 1e6)} MB) exceeds safe device cap ` +
        `(${Math.round(device.recommendedMaxModelBytes / 1e6)} MB).`,
    );
  }
  const requiredStorageBytes = model.sizeBytes + STORAGE_SAFETY_MARGIN_BYTES;
  const freeStorageBytes = device.freeStorageMb * 1024 * 1024;
  if (!Number.isFinite(freeStorageBytes) || freeStorageBytes < requiredStorageBytes) {
    throw new Error(
      `Insufficient free storage for ${model.modelId}: need ${Math.ceil(requiredStorageBytes / (1024 * 1024))} MB ` +
        `(including 512 MB safety margin), device has ${device.freeStorageMb} MB.`,
    );
  }
}
