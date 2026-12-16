import type { ProviderId } from "../models.ts";
import type { ProviderAdapter } from "../session.ts";
import { antigravityProvider } from "./antigravity.ts";
import { claudeProvider } from "./claude.ts";
import { codexProvider } from "./codex.ts";

export type { ProviderAdapter } from "../session.ts";

export const PROVIDERS: Readonly<Record<ProviderId, ProviderAdapter>> = {
  claude: claudeProvider,
  codex: codexProvider,
  antigravity: antigravityProvider,
};

export function getProvider(id: ProviderId): ProviderAdapter {
  return PROVIDERS[id];
}
