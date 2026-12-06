import { WebPlugin } from "@capacitor/core";
import type {
  DownloadModelOptions,
  GenerateOptions,
  LoadModelOptions,
  LocalLLMPlugin,
  ModelDownloadProgressEvent,
  TokenEvent,
} from "./local-llm-contract";

export class LocalLLMWeb extends WebPlugin implements LocalLLMPlugin {
  async getDeviceMemory(): Promise<never> {
    throw this.unavailable("Local model memory information requires Android.");
  }

  async getModelStatus(_options: { modelId: string }): Promise<never> {
    throw this.unavailable("Local model management requires Android.");
  }

  async downloadModel(_options: DownloadModelOptions): Promise<never> {
    throw this.unavailable("Local model download requires Android.");
  }

  async deleteModel(_options: { modelId: string }): Promise<void> {}

  async loadModel(_options: LoadModelOptions): Promise<never> {
    throw this.unavailable("Local model inference is unavailable on this platform.");
  }

  async generateStream(_options: GenerateOptions): Promise<never> {
    throw this.unavailable("Local model inference is unavailable on this platform.");
  }

  async cancelGeneration(_options: { requestId: string }): Promise<void> {}
  async unloadModel(): Promise<void> {}

  addListener(eventName: "token", listener: (ev: TokenEvent) => void): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: "downloadProgress",
    listener: (ev: ModelDownloadProgressEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: "token" | "downloadProgress",
    listener: ((ev: TokenEvent) => void) | ((ev: ModelDownloadProgressEvent) => void),
  ): Promise<{ remove: () => Promise<void> }> {
    return super.addListener(eventName, listener as (data: unknown) => void);
  }
}
