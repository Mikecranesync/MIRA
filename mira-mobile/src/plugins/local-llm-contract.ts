export interface DeviceMemoryInfo {
  totalRamMb: number;
  availableRamMb: number;
  freeStorageMb: number;
  recommendedMaxModelBytes: number;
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
  loadModel(opts: LoadModelOptions): Promise<{ loaded: boolean; residentRamMb: number }>;
  generateStream(opts: GenerateOptions): Promise<{ requestId: string }>;
  cancelGeneration(opts: { requestId: string }): Promise<void>;
  unloadModel(): Promise<void>;
  addListener(eventName: "token", listenerFunc: (ev: TokenEvent) => void): Promise<{ remove: () => Promise<void> }>;
}
