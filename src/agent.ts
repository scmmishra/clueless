import { isAbsolute, relative, resolve } from "node:path";
import { query, type CanUseTool, type EffortLevel, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

export const OPUS_MODEL = "claude-opus-5-5";
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

export type SessionLimits = {
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutMs: number;
};

export type SessionInput<T extends z.ZodType> = {
  systemPrompt: string;
  prompt: string;
  schema: T;
  effort: EffortLevel;
  limits: SessionLimits;
  model?: string;
  // Directory the session may read. Without it, the session gets no tools.
  readableDir?: string;
};

export type SessionResult<T> = {
  output: T;
  costUsd: number;
  durationMs: number;
};

const PATH_INPUT_KEYS = ["file_path", "path"];

export function isInsideDir(dir: string, path: string): boolean {
  const offset = relative(dir, resolve(dir, path));
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

function readOnlyPermissions(dir: string): CanUseTool {
  return async (toolName, input) => {
    if (!READ_ONLY_TOOLS.includes(toolName)) {
      return { behavior: "deny", message: `${toolName} is not available during review.` };
    }
    for (const key of PATH_INPUT_KEYS) {
      const value = input[key];
      if (typeof value === "string" && !isInsideDir(dir, value)) {
        return { behavior: "deny", message: "Only files inside the review snapshot can be read." };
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

export async function runSession<T extends z.ZodType>(input: SessionInput<T>): Promise<SessionResult<z.infer<T>>> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), input.limits.timeoutMs);
  const tools = input.readableDir ? READ_ONLY_TOOLS : [];

  try {
    const session = query({
      prompt: input.prompt,
      options: {
        model: input.model ?? OPUS_MODEL,
        effort: input.effort,
        systemPrompt: input.systemPrompt,
        cwd: input.readableDir,
        tools,
        canUseTool: input.readableDir ? readOnlyPermissions(input.readableDir) : undefined,
        permissionMode: "default",
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        maxTurns: input.limits.maxTurns,
        maxBudgetUsd: input.limits.maxBudgetUsd,
        outputFormat: { type: "json_schema", schema: outputSchema(input.schema) },
        abortController,
      },
    });

    let result: SDKResultMessage | undefined;
    for await (const message of session) {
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
  } catch (error) {
    if (abortController.signal.aborted) {
      throw new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
