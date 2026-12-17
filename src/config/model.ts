import { chatCompletionsModel } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";

export interface CreateOmniModelOptions {
  id?: string;
  baseUrl?: string;
  model?: string;
}

export function createOmniModel(options: CreateOmniModelOptions = {}): ModelProvider {
  return chatCompletionsModel({
    id: options.id ?? "omniroute",
    baseUrl:
      options.baseUrl ??
      process.env.OMEGA_MODEL_BASE_URL ??
      "http://localhost:20128/v1",
    model:
      options.model ??
      process.env.OMEGA_MODEL ??
      "opencode-go/deepseek-v4.1-flash",
  });
}
