import { registerPlugin, WebPlugin } from "@capacitor/core";
import type { GenerateOptions, LoadModelOptions, LocalLLMPlugin, TokenEvent } from "./local-llm-contract";

export type { LocalLLMPlugin } from "./local-llm-contract";

class LocalLLMWeb extends WebPlugin implements LocalLLMPlugin {
  async getDeviceMemory(): Promise<never> {
    throw this.unavailable("Local model memory information requires Android.");
  }

  async loadModel(_options: LoadModelOptions): Promise<never> {
    throw this.unavailable("Local model inference is unavailable on this platform.");
  }

  async generateStream(_options: GenerateOptions): Promise<never> {
    throw this.unavailable("Local model inference is unavailable on this platform.");
  }

  async cancelGeneration(_options: { requestId: string }): Promise<void> {}
  async unloadModel(): Promise<void> {}
  addListener(eventName: "token", listener: (event: TokenEvent) => void) {
    return super.addListener(eventName, listener);
  }
}

export const LocalLLM = registerPlugin<LocalLLMPlugin>("LocalLLM", {
  web: () => new LocalLLMWeb(),
});
