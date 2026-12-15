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
import { runCodexSession } from "./codex.ts";
import { OPUS_MODEL, providerForModel } from "./models.ts";

export {
  ASTRA_MODEL,
  FABLE_MODEL,
  HAIKU_MODEL,
  LUNA_MODEL,
  OPUS_MODEL,
  SOL_MODEL,
  SONNET_MODEL,
  TERRA_MODEL,
  providerForModel,
  type ModelProvider,
  type ModelSpec,
} from "./models.ts";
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
  // Absent when the session ended without a result, such as on a timeout.
  usage?: { turns: number; costUsd: number; modelUsage: Record<string, ModelUsage> };
  error?: string;
};

// Applies to every session in a run. The default profile keeps each stage's own effort.
export type SessionProfile = {
  model: string;
  // Replaces each stage's effort. Null leaves effort unset, for models that do not support it.
  effort?: EffortLevel | null;
  // Keeps each session's transcript in ~/.claude/projects. Sessions are not kept by default.
  keepSessions?: boolean;
  onSessionEnd?: (stats: SessionStats) => void;
};

export const DEFAULT_PROFILE: SessionProfile = { model: OPUS_MODEL };

export type FollowUpContext = {
  // Snapshot-relative paths passed to Read inside readableDir so far.
  openedFiles: ReadonlySet<string>;
};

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
  // Optional follow-up turn in the same live cached session after the first turn finishes.
  // Return a prompt string to send a second turn, or undefined to end the session.
  followUp?: (output: NoInfer<z.infer<T>>, context: FollowUpContext) => string | undefined;
};

export type SessionResult<T> = {
  output: T;
  // Present when followUp triggered a second turn and that turn returned valid structured output.
  followUpOutput?: T;
  costUsd: number;
  durationMs: number;
};

const PATH_INPUT_KEYS = ["file_path", "path"];

export function isInsideDir(dir: string, path: string): boolean {
  const offset = relative(dir, resolve(dir, path));
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

export function recordOpenedFile(readableDir: string, filePath: string, opened: Set<string>): void {
  const resolved = isAbsolute(filePath) ? filePath : resolve(readableDir, filePath);
  if (!isInsideDir(readableDir, resolved)) return;
  const rel = relative(readableDir, resolved).replaceAll("\\", "/");
  if (rel && rel !== ".") opened.add(rel);
}

// Reads file_path inputs from assistant Read tool_use blocks, since Read inside cwd may be auto-allowed without calling canUseTool.
export function extractReadPaths(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const paths: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "tool_use" &&
      "name" in block &&
      block.name === "Read" &&
      "input" in block &&
      block.input &&
      typeof block.input === "object" &&
      "file_path" in block.input &&
      typeof block.input.file_path === "string"
    ) {
      paths.push(block.input.file_path);
    }
  }
  return paths;
}

function readOnlyPermissions(
  dir: string,
  alsoReadable: readonly string[],
  extraTools: readonly string[],
  openedFiles?: Set<string>,
): CanUseTool {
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
    if (toolName === "Read" && openedFiles && typeof input.file_path === "string") {
      recordOpenedFile(dir, input.file_path, openedFiles);
    }
    return { behavior: "allow", updatedInput: input };
  };
}

// Feeds the first prompt, then waits for the caller to either send a second cached turn or close stdin.
export function twoTurnPrompt(
  firstPrompt: string,
  nextPrompt: Promise<string | undefined>,
  signal: AbortSignal,
): AsyncIterable<SDKUserMessage> {
  const userMessage = (content: string): SDKUserMessage => ({
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  });
  return {
    async *[Symbol.asyncIterator]() {
      if (signal.aborted) return;
      yield userMessage(firstPrompt);
      const second = await nextPrompt;
      if (!second || signal.aborted) return;
      yield userMessage(second);
    },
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

export function sessionEffort(input: SessionInput<z.ZodType>): EffortLevel | undefined {
  const override = input.profile?.effort;
  if (override === null) return undefined;
  return override ?? input.effort;
}

export async function runSession<T extends z.ZodType>(
  input: SessionInput<T>,
  queryFn: typeof query = query,
): Promise<SessionResult<z.infer<T>>> {
  const profile = input.profile ?? DEFAULT_PROFILE;
  if (queryFn === query && providerForModel(profile.model) === "codex") {
    return runCodexSession(input);
  }
  const effort = sessionEffort(input);
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), input.limits.timeoutMs);
  const tools = input.readableDir ? READ_ONLY_TOOLS : [];
  const startedAt = Date.now();
  const openedFiles = new Set<string>();
  const followUpGate = input.followUp ? Promise.withResolvers<string | undefined>() : undefined;
  let nextPromptResolved = false;
  const finishFollowUp = (prompt: string | undefined) => {
    if (!followUpGate || nextPromptResolved) return;
    nextPromptResolved = true;
    followUpGate.resolve(prompt);
  };
  abortController.signal.addEventListener("abort", () => finishFollowUp(undefined), { once: true });

  let firstResult: SDKResultMessage | undefined;
  let lastResult: SDKResultMessage | undefined;
  let firstOutput: z.infer<T> | undefined;
  let followUpOutput: z.infer<T> | undefined;
  let totalTurns = 0;
  let totalDurationMs = 0;
  let error: string | undefined;

  try {
    const session = queryFn({
      prompt: followUpGate ? twoTurnPrompt(input.prompt, followUpGate.promise, abortController.signal) : input.prompt,
      options: {
        model: profile.model,
        effort,
        pathToClaudeCodeExecutable: claudeExecutable(),
        systemPrompt: input.systemPrompt,
        cwd: input.readableDir,
        additionalDirectories: input.readableDir && input.alsoReadable ? [...input.alsoReadable] : undefined,
        tools,
        canUseTool: input.readableDir
          ? readOnlyPermissions(input.readableDir, input.alsoReadable ?? [], input.extraTools?.names ?? [], openedFiles)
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
      if (message.type === "assistant") {
        if (!replied) {
          replied = true;
          input.onFirstReply?.();
        }
        if (input.readableDir) {
          for (const path of extractReadPaths(message.message.content)) {
            recordOpenedFile(input.readableDir, path, openedFiles);
          }
        }
      }
      if (message.type === "result") {
        lastResult = message;
        totalTurns += message.num_turns;
        totalDurationMs += message.duration_ms;
        if (!firstResult) {
          firstResult = message;
          if (input.followUp) {
            if (message.subtype === "success" && !message.is_error) {
              const parsed = input.schema.safeParse(message.structured_output);
              if (parsed.success) {
                firstOutput = parsed.data;
                finishFollowUp(input.followUp(firstOutput, { openedFiles }));
              } else {
                finishFollowUp(undefined);
              }
            } else {
              finishFollowUp(undefined);
            }
          }
        } else if (message.subtype === "success" && !message.is_error) {
          const parsed = input.schema.safeParse(message.structured_output);
          if (parsed.success) followUpOutput = parsed.data;
        }
      }
    }

    // If the first pass already returned valid output, a timeout or failure during the optional follow-up keeps pass 1.
    if (firstOutput !== undefined && lastResult) {
      return {
        output: firstOutput,
        ...(followUpOutput !== undefined ? { followUpOutput } : {}),
        costUsd: lastResult.total_cost_usd,
        durationMs: totalDurationMs,
      };
    }

    if (abortController.signal.aborted) {
      throw new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
    }
    if (!firstResult) throw new Error("the session ended without a result");
    if (firstResult.subtype !== "success" || firstResult.is_error) throw new Error(resultError(firstResult));

    const parsed = input.schema.safeParse(firstResult.structured_output);
    if (!parsed.success) {
      throw new Error(`output did not match the contract: ${z.prettifyError(parsed.error)}`);
    }
    return {
      output: parsed.data,
      costUsd: (lastResult ?? firstResult).total_cost_usd,
      durationMs: totalDurationMs,
    };
  } catch (caught) {
    if (firstOutput !== undefined && lastResult) {
      return {
        output: firstOutput,
        ...(followUpOutput !== undefined ? { followUpOutput } : {}),
        costUsd: lastResult.total_cost_usd,
        durationMs: totalDurationMs,
      };
    }
    const failure = abortController.signal.aborted
      ? new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`)
      : caught;
    error = failure instanceof Error ? failure.message : String(failure);
    throw failure;
  } finally {
    finishFollowUp(undefined);
    clearTimeout(timeout);
    profile.onSessionEnd?.({
      name: input.name,
      model: profile.model,
      effort,
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      durationMs: Date.now() - startedAt,
      sessionId: lastResult?.session_id,
      usage: lastResult && { turns: totalTurns, costUsd: lastResult.total_cost_usd, modelUsage: lastResult.modelUsage },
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
