import { isAbsolute, relative, resolve } from "node:path";
import {
  query,
  type CanUseTool,
  type EffortLevel,
  type McpServerConfig,
  type ModelUsage,
  type Query,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { BUILD_INFO } from "./build-info.ts";
import { isCodexModel, runCodexSession } from "./codex.ts";

export const OPUS_MODEL = "claude-opus-5-5";
export const SONNET_MODEL = "claude-sonnet-5-5";
export const HAIKU_MODEL = "claude-haiku-5-5";
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

const IDLE_SESSION_TIMEOUT_MS = 30_000;

// The compiled binary cannot start the SDK's own Claude Code executable, so it uses the one on PATH.
// From source, the SDK finds its own.
export function claudeExecutable(): string | undefined {
  return BUILD_INFO ? (Bun.which("claude") ?? undefined) : undefined;
}

export type SessionLimits = {
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutMs: number;
};

export type SessionStats = {
  name: string;
  model: string;
  effort?: EffortLevel;
  systemPrompt: string;
  prompt: string;
  durationMs: number;
  // Names the transcript file when the profile keeps sessions. Absent when the session ended without a result.
  sessionId?: string;
  // Absent when the session ended without a result, such as on a timeout. Codex reports no cost, so costUsd is absent
  // on its sessions. modelUsage is the engine's own usage record, kept for history.
  usage?: { turns: number; tokens: number; costUsd?: number; modelUsage: Record<string, unknown> };
  error?: string;
};

// Applies to every session in a run. The default profile keeps each stage's own effort.
export type SessionProfile = {
  model: string;
  // Replaces each stage's effort. Null leaves effort unset, for models that do not support it.
  effort?: EffortLevel | null;
  // Keeps each session's transcript in ~/.claude/projects, or ~/.codex/sessions for Codex. Not kept by default.
  keepSessions?: boolean;
  onSessionEnd?: (stats: SessionStats) => void;
};

export const DEFAULT_PROFILE: SessionProfile = { model: OPUS_MODEL };

export type SessionInput<T extends z.ZodType> = {
  name: string;
  systemPrompt: string;
  prompt: string;
  schema: T;
  effort: EffortLevel;
  limits: SessionLimits;
  profile?: SessionProfile;
  // Directory the session may read. Without it, the session gets no tools.
  readableDir?: string;
  // Other directories the session may read, such as the merge base.
  alsoReadable?: readonly string[];
  // Tools the session may call besides the read-only file tools, and the servers that provide them.
  extraTools?: { servers: Record<string, McpServerConfig>; names: readonly string[] };
  // Called once, when the model's first reply arrives. By then the API has cached the request's prompt.
  onFirstReply?: () => void;
};

export type SessionResult<T> = {
  output: T;
  // Absent on Codex sessions.
  costUsd?: number;
  durationMs: number;
};

const PATH_INPUT_KEYS = ["file_path", "path"];

export function isInsideDir(dir: string, path: string): boolean {
  const offset = relative(dir, resolve(dir, path));
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

function readOnlyPermissions(dir: string, alsoReadable: readonly string[], extraTools: readonly string[]): CanUseTool {
  const dirs = [dir, ...alsoReadable];
  return async (toolName, input) => {
    // Extra tools check their own input.
    if (extraTools.includes(toolName)) return { behavior: "allow", updatedInput: input };
    if (!READ_ONLY_TOOLS.includes(toolName)) {
      return { behavior: "deny", message: `${toolName} is not available during review.` };
    }
    for (const key of PATH_INPUT_KEYS) {
      const value = input[key];
      // Relative paths resolve against the working directory, the first entry.
      if (typeof value === "string" && !dirs.some((readable) => isInsideDir(readable, isAbsolute(value) ? value : resolve(dir, value)))) {
        return { behavior: "deny", message: "Only the review snapshot and the sources listed in the prompt can be read." };
      }
    }
    return { behavior: "allow", updatedInput: input };
  };
}

// Claude Code's schema validator rejects the draft 2020-12 `$schema` key that Zod emits.
export function outputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _draft, ...jsonSchema } = z.toJSONSchema(schema);
  return jsonSchema;
}

function resultError(result: SDKResultMessage): string {
  if (result.subtype === "success") return result.result || "the session returned an error";
  const details = result.errors.join("; ");
  return details ? `${result.subtype}: ${details}` : result.subtype;
}

function sessionEffort(input: SessionInput<z.ZodType>): EffortLevel | undefined {
  const override = input.profile?.effort;
  if (override === null) return undefined;
  return override ?? input.effort;
}

// Cache reads resend the same prompt prefix on every turn, so they are left out.
export function countTokens(modelUsage: Record<string, ModelUsage>): number {
  return Object.values(modelUsage).reduce(
    (sum, usage) => sum + usage.inputTokens + usage.cacheCreationInputTokens + usage.outputTokens,
    0,
  );
}

// A Codex model ID sends the session to the Codex CLI. See src/codex.ts.
export async function runSession<T extends z.ZodType>(input: SessionInput<T>): Promise<SessionResult<z.infer<T>>> {
  const profile = input.profile ?? DEFAULT_PROFILE;
  const effort = sessionEffort(input);
  if (isCodexModel(profile.model)) return runCodexSession(input, profile, effort);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), input.limits.timeoutMs);
  const tools = input.readableDir ? READ_ONLY_TOOLS : [];
  const startedAt = Date.now();
  let result: SDKResultMessage | undefined;
  let error: string | undefined;

  try {
    const session = query({
      prompt: input.prompt,
      options: {
        model: profile.model,
        effort,
        pathToClaudeCodeExecutable: claudeExecutable(),
        systemPrompt: input.systemPrompt,
        cwd: input.readableDir,
        additionalDirectories: input.readableDir && input.alsoReadable ? [...input.alsoReadable] : undefined,
        tools,
        canUseTool: input.readableDir
          ? readOnlyPermissions(input.readableDir, input.alsoReadable ?? [], input.extraTools?.names ?? [])
          : undefined,
        permissionMode: "default",
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: input.readableDir ? input.extraTools?.servers : undefined,
        persistSession: profile.keepSessions ?? false,
        maxTurns: input.limits.maxTurns,
        maxBudgetUsd: input.limits.maxBudgetUsd,
        outputFormat: { type: "json_schema", schema: outputSchema(input.schema) },
        abortController,
      },
    });

    let replied = false;
    for await (const message of session) {
      if (message.type === "assistant" && !replied) {
        replied = true;
        input.onFirstReply?.();
      }
      if (message.type === "result") result = message;
    }

    if (abortController.signal.aborted) {
      throw new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
    }
    if (!result) throw new Error("the session ended without a result");
    if (result.subtype !== "success" || result.is_error) throw new Error(resultError(result));

    const parsed = input.schema.safeParse(result.structured_output);
    if (!parsed.success) {
      throw new Error(`output did not match the contract: ${z.prettifyError(parsed.error)}`);
    }
    return { output: parsed.data, costUsd: result.total_cost_usd, durationMs: result.duration_ms };
  } catch (caught) {
    const failure = abortController.signal.aborted
      ? new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`)
      : caught;
    error = failure instanceof Error ? failure.message : String(failure);
    throw failure;
  } finally {
    clearTimeout(timeout);
    profile.onSessionEnd?.({
      name: input.name,
      model: profile.model,
      effort,
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      durationMs: Date.now() - startedAt,
      sessionId: result?.session_id,
      usage: result && {
        turns: result.num_turns,
        tokens: countTokens(result.modelUsage),
        costUsd: result.total_cost_usd,
        modelUsage: result.modelUsage,
      },
      error,
    });
  }
}

// An input stream that never yields keeps the session open without sending a prompt.
async function* noMessages(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
}

// Opens a session that sends no prompt, for reading account and model information.
export async function withIdleSession<T>(task: (session: Query) => Promise<T>): Promise<T> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), IDLE_SESSION_TIMEOUT_MS);
  const session = query({
    prompt: noMessages(abortController.signal),
    options: {
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      abortController,
      pathToClaudeCodeExecutable: claudeExecutable(),
    },
  });
  try {
    return await task(session);
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    session.close();
  }
}

// Returns the lowest effort level the model supports, or null if it does not support effort.
export async function lowestEffort(model: string): Promise<EffortLevel | null> {
  const models = await withIdleSession((session) => session.supportedModels());
  const info = models.find((entry) => entry.value === model || entry.resolvedModel === model);
  if (!info?.supportsEffort) return null;
  return info.supportedEffortLevels?.[0] ?? "low";
}
