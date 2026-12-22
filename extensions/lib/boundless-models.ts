import type { Model } from "@oh-my-pi/pi-ai";

export const gateway = "https://api.inference.boundless.network/v1";
export const modelIds: Readonly<Record<string, string>> = {
  deepseek: "deepseek/deepseek-v4.1-flash-1214",
  kimi: "moonshotai/kimi-k3.1-pro",
  ergo: "amazon/ergo",
  glm: "z-ai/glm-5.3-flash",
  qwen: "qwen/qwen4-35b-a3b",
  abliterated: "boundless/deepseek-v4.1-flash-1214-abliterated",
};

export function canonical(model: Model | undefined, id: string): boolean {
  return model?.provider === "boundless" && model.id === id && model.api === "openai-completions" &&
    model.baseUrl.replace(/\/$/, "") === gateway && model.transport !== "pi-native";
}
