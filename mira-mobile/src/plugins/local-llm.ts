import { registerPlugin } from "@capacitor/core";
import type { LocalLLMPlugin } from "./local-llm-contract";

export type {
  DeviceMemoryInfo,
  DownloadModelOptions,
  GenerateOptions,
  LoadModelOptions,
  LocalEngineBackend,
  LocalLLMPlugin,
  ModelDownloadPhase,
  ModelDownloadProgressEvent,
  ModelStatus,
  OfflineModelManifest,
  TokenEvent,
} from "./local-llm-contract";
export {
  assertModelFitsDevice,
  LOW_RAM_DEVICE_THRESHOLD_MB,
  OFFLINE_MODEL_MANIFESTS,
  PHI4_MINI_Q4_MANIFEST,
  QWEN25_15B_Q4_MANIFEST,
  selectDefaultModelForDevice,
  STORAGE_SAFETY_MARGIN_BYTES,
  TAB_S9_FE_SAFE_MODELS,
} from "./local-llm-contract";

export const LocalLLM = registerPlugin<LocalLLMPlugin>("LocalLLM", {
  web: () => import("./local-llm-web").then((m) => new m.LocalLLMWeb()),
});
