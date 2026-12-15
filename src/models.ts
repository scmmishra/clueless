import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export const OPUS_MODEL = "claude-opus-5-5";
export const FABLE_MODEL = "claude-fable-5-2";
export const SONNET_MODEL = "claude-sonnet-5-5";
export const HAIKU_MODEL = "claude-haiku-5-5";
export const ASTRA_MODEL = "gpt-6.3-astra";
export const SOL_MODEL = "gpt-6.2-sol";
export const TERRA_MODEL = "gpt-6.1-terra";
export const LUNA_MODEL = "gpt-6-luna";

export const MODEL_NAMES: Record<string, string> = {
  opus: OPUS_MODEL,
  fable: FABLE_MODEL,
  sonnet: SONNET_MODEL,
  haiku: HAIKU_MODEL,
  astra: ASTRA_MODEL,
  sol: SOL_MODEL,
  terra: TERRA_MODEL,
  luna: LUNA_MODEL,
};

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export type ModelProvider = "claude" | "codex";

export type ModelSpec = {
  model: string;
  provider: ModelProvider;
  effort?: EffortLevel;
};

function isCodexModelId(model: string): boolean {
  return model.startsWith("gpt-") || model === "o3" || model.startsWith("o3-") || model.startsWith("o4-");
}

function isSupportedModelId(model: string): boolean {
  if (model.startsWith("claude-")) return model.length > "claude-".length;
  if (model === "o3") return true;
  if (model.startsWith("gpt-")) return model.length > "gpt-".length;
  if (model.startsWith("o3-") || model.startsWith("o4-")) return model.length > 3;
  return false;
}

export function providerForModel(model: string): ModelProvider {
  if (model.startsWith("claude-")) return "claude";
  if (isCodexModelId(model)) return "codex";
  throw new Error(`Unsupported model ${model}.`);
}

export function parseModelSpec(raw: string): ModelSpec {
  const parts = raw.split(":");
  if (parts.length > 2 || parts.some((part) => part.length === 0)) {
    throw new Error(`Invalid model spec "${raw}". Use <model> or <model>:<effort>.`);
  }
  const [name, rawEffort] = parts as [string, string | undefined];
  const model = MODEL_NAMES[name] ?? (isSupportedModelId(name) ? name : undefined);
  if (!model) {
    const names = Object.keys(MODEL_NAMES).join(", ");
    throw new Error(`Choose from ${names}, or a full model ID such as ${OPUS_MODEL} or ${ASTRA_MODEL}.`);
  }
  let effort: EffortLevel | undefined;
  if (rawEffort !== undefined) {
    effort = EFFORT_LEVELS.find((level) => level === rawEffort);
    if (!effort) {
      throw new Error(`Invalid effort "${rawEffort}". Choose from ${EFFORT_LEVELS.join(", ")}.`);
    }
  }
  const provider = providerForModel(model);
  return { model, provider, ...(effort ? { effort } : {}) };
}
