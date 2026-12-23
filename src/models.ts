import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

// Claude Code says which versions its shorthands stand for. Codex ones stand for the newest version Codex lists.
export const OPUS_MODEL = "opus";
export const FABLE_MODEL = "fable";
export const SONNET_MODEL = "sonnet";
export const HAIKU_MODEL = "haiku";
export const ASTRA_MODEL = "astra";
export const SOL_MODEL = "sol";
export const TERRA_MODEL = "terra";
export const LUNA_MODEL = "luna";
// Antigravity shorthands name fixed versions. Update them by hand when `agy models` lists newer ones.
export const NEON_MODEL = "gemini-4-neon";
export const CARBON_MODEL = "gemini-4-carbon";
export const HYDROGEN_MODEL = "gemini-4-hydrogen";
export const HELIUM_MODEL = "gemini-helium";

// Adding a new provider family starts by adding its ProviderId and ProviderMetadata entry here,
// then registering its runtime adapter in src/providers/index.ts.
export type ProviderId = "claude" | "codex" | "antigravity";
export type ModelProvider = ProviderId;

export type StageModelConfig = {
  model: string;
  effort: EffortLevel;
};

export type OrchestrationModels = {
  fast: StageModelConfig;
  strong: StageModelConfig;
};

export type ProviderMetadata = {
  id: ProviderId;
  aliases: Readonly<Record<string, string>>;
  matchesModelId: (model: string) => boolean;
  orchestration: OrchestrationModels;
  supportsPromptCacheWarmup: boolean;
  supportsMcpTools: boolean;
  // False when the provider's sessions report no cost. Their cost reads as $0, which is unknown, not free.
  reportsCost: boolean;
};

export const PROVIDER_PREFERENCE: readonly ProviderId[] = ["claude", "codex", "antigravity"];

export const PROVIDER_METADATA: readonly ProviderMetadata[] = [
  {
    id: "claude",
    aliases: {
      opus: OPUS_MODEL,
      fable: FABLE_MODEL,
      sonnet: SONNET_MODEL,
      haiku: HAIKU_MODEL,
    },
    matchesModelId: (model) => model.startsWith("claude-") && model.length > "claude-".length,
    orchestration: {
      fast: { model: SONNET_MODEL, effort: "medium" },
      strong: { model: OPUS_MODEL, effort: "medium" },
    },
    supportsPromptCacheWarmup: true,
    supportsMcpTools: true,
    reportsCost: true,
  },
  {
    id: "codex",
    aliases: {
      astra: ASTRA_MODEL,
      sol: SOL_MODEL,
      terra: TERRA_MODEL,
      luna: LUNA_MODEL,
    },
    matchesModelId: (model) =>
      model === "o3" ||
      (model.startsWith("gpt-") && model.length > "gpt-".length) ||
      ((model.startsWith("o3-") || model.startsWith("o4-")) && model.length > 3),
    orchestration: {
      fast: { model: SOL_MODEL, effort: "medium" },
      strong: { model: ASTRA_MODEL, effort: "medium" },
    },
    supportsPromptCacheWarmup: false,
    supportsMcpTools: false,
    reportsCost: false,
  },
  {
    id: "antigravity",
    aliases: {
      neon: NEON_MODEL,
      carbon: CARBON_MODEL,
      hydrogen: HYDROGEN_MODEL,
      helium: HELIUM_MODEL,
    },
    matchesModelId: (model) => model.startsWith("gemini-") && model.length > "gemini-".length,
    orchestration: {
      fast: { model: CARBON_MODEL, effort: "medium" },
      strong: { model: NEON_MODEL, effort: "medium" },
    },
    supportsPromptCacheWarmup: false,
    supportsMcpTools: false,
    reportsCost: false,
  },
];

export const MODEL_NAMES: Record<string, string> = Object.assign(
  {},
  ...PROVIDER_METADATA.map((provider) => provider.aliases),
);

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export type ModelSpec = {
  model: string;
  provider: ProviderId;
  effort?: EffortLevel;
};

const METADATA_BY_ID = new Map<ProviderId, ProviderMetadata>(PROVIDER_METADATA.map((provider) => [provider.id, provider]));

export function providerMetadata(id: ProviderId): ProviderMetadata {
  const metadata = METADATA_BY_ID.get(id);
  if (!metadata) throw new Error(`Unknown provider ${id}.`);
  return metadata;
}

function matchesProviderAlias(provider: ProviderMetadata, model: string): boolean {
  return Object.hasOwn(provider.aliases, model) || Object.values(provider.aliases).includes(model);
}

export function providerForModel(model: string): ProviderId {
  for (const provider of PROVIDER_METADATA) {
    if (matchesProviderAlias(provider, model) || provider.matchesModelId(model)) {
      return provider.id;
    }
  }
  throw new Error(`Unsupported model ${model}.`);
}

export function isShorthandOf(provider: ProviderId, model: string): boolean {
  return Object.hasOwn(providerMetadata(provider).aliases, model);
}

export function shortModelLabel(model: string): string {
  for (const [alias, fullModel] of Object.entries(MODEL_NAMES)) {
    if (fullModel === model) return alias;
  }
  return model;
}

export function selectOrchestrationProvider(
  activeProviders: ReadonlySet<ProviderId>,
  preference: readonly ProviderId[] = PROVIDER_PREFERENCE,
): ProviderId {
  for (const id of preference) {
    if (activeProviders.has(id)) return id;
  }
  const firstActive = activeProviders.values().next().value;
  if (firstActive !== undefined) return firstActive;
  return preference[0] ?? PROVIDER_PREFERENCE[0]!;
}

function isSupportedModelId(model: string): boolean {
  return PROVIDER_METADATA.some((provider) => provider.matchesModelId(model));
}

export function parseModelSpec(raw: string): ModelSpec {
  const parts = raw.split(":");
  if (parts.length > 2 || parts.some((part) => part.length === 0)) {
    throw new Error(`Invalid model spec "${raw}". Use <model> or <model>:<effort>.`);
  }
  const [name, rawEffort] = parts as [string, string | undefined];
  const model = Object.hasOwn(MODEL_NAMES, name) ? MODEL_NAMES[name] : isSupportedModelId(name) ? name : undefined;
  if (!model) {
    const names = Object.keys(MODEL_NAMES).join(", ");
    throw new Error(`Choose from ${names}, or a full model ID such as ${NEON_MODEL}.`);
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

export function parseModelSpecList(raw: string): ModelSpec[] {
  const tokens = raw.split(",").map((part) => part.trim());
  if (tokens.length === 0 || tokens.some((token) => token.length === 0)) {
    throw new Error(`Invalid model list "${raw}". Use comma-separated <model>[:<effort>] specs.`);
  }
  return tokens.map(parseModelSpec);
}
