import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { providerForModel } from "./models.ts";
import {
  claudeExecutable,
  exactClaudeModel,
  extractReadPaths,
  listClaudeModels,
  lowestEffort,
  runClaudeSession,
  twoTurnPrompt,
  withIdleSession,
} from "./providers/claude.ts";
import { getProvider } from "./providers/index.ts";
import {
  DEFAULT_PROFILE,
  exactModel,
  isInsideDir,
  outputSchema,
  READ_ONLY_TOOLS,
  recordOpenedFile,
  sessionEffort,
  type FollowUpContext,
  type SessionInput,
  type SessionLimits,
  type SessionProfile,
  type SessionResult,
  type SessionStats,
} from "./session.ts";

export {
  ASTRA_MODEL,
  CARBON_MODEL,
  FABLE_MODEL,
  HAIKU_MODEL,
  HELIUM_MODEL,
  HYDROGEN_MODEL,
  LUNA_MODEL,
  NEON_MODEL,
  OPUS_MODEL,
  SOL_MODEL,
  SONNET_MODEL,
  TERRA_MODEL,
  providerForModel,
  type ModelProvider,
  type ModelSpec,
  type ProviderId,
} from "./models.ts";
export {
  DEFAULT_PROFILE,
  exactModel,
  READ_ONLY_TOOLS,
  isInsideDir,
  outputSchema,
  recordOpenedFile,
  sessionEffort,
  type FollowUpContext,
  type SessionInput,
  type SessionLimits,
  type SessionProfile,
  type SessionResult,
  type SessionStats,
};
export { claudeExecutable, exactClaudeModel, extractReadPaths, listClaudeModels, lowestEffort, twoTurnPrompt, withIdleSession };

export async function runSession<T extends z.ZodType>(
  input: SessionInput<T>,
  queryFn?: typeof query,
): Promise<SessionResult<z.infer<T>>> {
  if (queryFn !== undefined) {
    return runClaudeSession(input, queryFn);
  }
  const profile = input.profile ?? DEFAULT_PROFILE;
  const provider = providerForModel(profile.model);
  return getProvider(provider).runSession(input);
}
