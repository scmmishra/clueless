import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { ASTRA_MODEL, isShorthandOf, LUNA_MODEL, SOL_MODEL, TERRA_MODEL } from "../models.ts";
import {
  DEFAULT_PROFILE,
  exactModel,
  isInsideDir,
  outputSchema,
  recordOpenedFile,
  sessionEffort,
  type Prerequisite,
  type ProviderAdapter,
  type SessionInput,
  type SessionResult,
} from "../session.ts";

const CODEX_LOGIN_TIMEOUT_MS = 10_000;
const CODEX_MODELS_TIMEOUT_MS = 10_000;

// Used when Codex does not list a version for the shorthand.
const FALLBACK_MODELS: Readonly<Record<string, string>> = {
  [ASTRA_MODEL]: "gpt-6.3-astra",
  [SOL_MODEL]: "gpt-6.2-sol",
  [TERRA_MODEL]: "gpt-6.1-terra",
  [LUNA_MODEL]: "gpt-6-luna",
};

const CodexCatalogSchema = z.object({ models: z.array(z.object({ slug: z.string(), visibility: z.string() })) });

export type CodexModel = z.infer<typeof CodexCatalogSchema>["models"][number];

export type CodexTurnSummary = {
  threadId?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  completedTurns: number;
  commands: string[];
  finalText?: string;
  error?: string;
};

export type CodexExecParams = {
  args: string[];
  cwd: string;
  prompt: string;
  signal: AbortSignal;
  onFirstChunk?: () => void;
};

export type CodexExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type CodexExecFn = (params: CodexExecParams) => Promise<CodexExecResult>;

export function codexExecutable(): string | undefined {
  const fromPath = Bun.which("codex");
  if (fromPath) return fromPath;
  const fallback = join(homedir(), ".local/bin/codex");
  return existsSync(fallback) ? fallback : undefined;
}

export async function codexLoggedIn(): Promise<boolean> {
  if (process.env.OPENAI_API_KEY) return true;
  const codexBin = codexExecutable();
  if (!codexBin) return false;
  try {
    const proc = Bun.spawn([codexBin, "login", "status"], { stdout: "ignore", stderr: "ignore" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      proc.exited,
      new Promise<number>((resolveTimeout) => {
        timer = setTimeout(() => {
          proc.kill();
          resolveTimeout(1);
        }, CODEX_LOGIN_TIMEOUT_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return exitCode === 0;
  } catch {
    return false;
  }
}

export function codexPrerequisites(): Prerequisite[] {
  return [
    {
      name: "Codex CLI",
      fix: "Install Codex CLI and make sure `codex` is on your PATH.",
      check: async () => codexExecutable() !== undefined,
    },
    {
      name: "Codex login",
      fix: "Run `codex login`, or set OPENAI_API_KEY.",
      check: codexLoggedIn,
    },
  ];
}

// OpenAI strict JSON Schema requires every object property to appear in `required`, optional fields to allow `null`,
// and `additionalProperties: false` on every object node.
export function toStrictOpenAISchema(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(toStrictOpenAISchema);
  const obj: Record<string, unknown> = { ...(node as Record<string, unknown>) };
  if (obj.properties && typeof obj.properties === "object") {
    const required = new Set(Array.isArray(obj.required) ? (obj.required as string[]) : []);
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
      const child = toStrictOpenAISchema(value);
      props[key] = required.has(key) ? child : { anyOf: [child, { type: "null" }] };
    }
    obj.properties = props;
    obj.required = Object.keys(props);
    obj.additionalProperties = false;
  }
  if (obj.items !== undefined) obj.items = toStrictOpenAISchema(obj.items);
  if (Array.isArray(obj.anyOf)) obj.anyOf = obj.anyOf.map(toStrictOpenAISchema);
  if (Array.isArray(obj.oneOf)) obj.oneOf = obj.oneOf.map(toStrictOpenAISchema);
  if (Array.isArray(obj.allOf)) obj.allOf = obj.allOf.map(toStrictOpenAISchema);
  if (obj.$defs && typeof obj.$defs === "object") {
    obj.$defs = Object.fromEntries(
      Object.entries(obj.$defs as Record<string, unknown>).map(([key, value]) => [key, toStrictOpenAISchema(value)]),
    );
  }
  return obj;
}

// Reverses the `{ anyOf: [T, { type: "null" }] }` encoding used for optional properties before Zod parses the result.
export function stripNullFields(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripNullFields);
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== null) cleaned[key] = stripNullFields(entry);
  }
  return cleaned;
}

export function parseCodexJsonl(stdout: string): CodexTurnSummary {
  const summary: CodexTurnSummary = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    completedTurns: 0,
    commands: [],
  };
  let sawFinalAnswer = false;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      summary.threadId = event.thread_id;
    } else if (event.type === "item.completed" && event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      if (item.type === "command_execution" && typeof item.command === "string") {
        summary.commands.push(item.command);
      } else if (item.type === "agent_message" && typeof item.text === "string") {
        if (item.phase === "final_answer" || !sawFinalAnswer) {
          summary.finalText = item.text;
          if (item.phase === "final_answer") sawFinalAnswer = true;
        }
      }
    } else if (event.type === "turn.completed" && event.usage && typeof event.usage === "object") {
      const usage = event.usage as Record<string, unknown>;
      summary.completedTurns += 1;
      if (typeof usage.input_tokens === "number") summary.inputTokens += usage.input_tokens;
      if (typeof usage.cached_input_tokens === "number") summary.cachedInputTokens += usage.cached_input_tokens;
      if (typeof usage.cache_write_input_tokens === "number") summary.cacheWriteInputTokens += usage.cache_write_input_tokens;
      if (typeof usage.output_tokens === "number") summary.outputTokens += usage.output_tokens;
    } else if (event.type === "turn.failed" && event.error && typeof event.error === "object") {
      const err = event.error as Record<string, unknown>;
      if (typeof err.message === "string") summary.error = err.message;
    } else if (event.type === "error" && typeof event.message === "string") {
      summary.error = event.message;
    }
  }
  return summary;
}

export function recordCodexOpenedFiles(command: string, readableDir: string, opened: Set<string>): void {
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^['"`(]+|['"`),;]+$/g, "");
    if (!token || token.startsWith("-")) continue;
    const resolved = isAbsolute(token) ? token : resolve(readableDir, token);
    if (!isInsideDir(readableDir, resolved)) continue;
    try {
      if (statSync(resolved).isFile()) recordOpenedFile(readableDir, resolved, opened);
    } catch {
      // Ignore non-file command tokens.
    }
  }
}

export async function spawnCodexExec(params: CodexExecParams): Promise<CodexExecResult> {
  const proc = Bun.spawn(params.args, {
    cwd: params.cwd,
    stdin: new Response(params.prompt),
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => proc.kill();
  if (params.signal.aborted) proc.kill();
  else params.signal.addEventListener("abort", onAbort, { once: true });

  const readStdout = async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let chunks = "";
    let notified = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!notified) {
        notified = true;
        params.onFirstChunk?.();
      }
      chunks += decoder.decode(value, { stream: true });
    }
    chunks += decoder.decode();
    return chunks;
  };

  try {
    const [stdout, stderr, exitCode] = await Promise.all([readStdout(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
  } finally {
    params.signal.removeEventListener("abort", onAbort);
  }
}

export async function listCodexModels(
  execFn: CodexExecFn = spawnCodexExec,
  codexBin: string | null = codexExecutable() ?? null,
): Promise<CodexModel[]> {
  if (!codexBin) throw new Error("Codex CLI is not available.");
  const signal = AbortSignal.timeout(CODEX_MODELS_TIMEOUT_MS);
  const { stdout, stderr, exitCode } = await execFn({ args: [codexBin, "debug", "models"], cwd: tmpdir(), prompt: "", signal });
  if (signal.aborted) throw new Error(`timed out after ${CODEX_MODELS_TIMEOUT_MS / 1000}s`);
  if (exitCode !== 0) throw new Error(stderr.trim() || `codex exited with code ${exitCode}`);
  return CodexCatalogSchema.parse(JSON.parse(stdout)).models;
}

// Codex names models gpt-<version>-<shorthand>, and hides the ones it is retiring.
function newestCodexModel(models: readonly CodexModel[], shorthand: string): string | undefined {
  const versions = models.flatMap(({ slug, visibility }) => {
    const version = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(slug);
    return visibility === "list" && version?.[2] === shorthand ? [{ slug, version: version[1]! }] : [];
  });
  return versions.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))[0]?.slug;
}

// The version a shorthand such as astra stands for, or undefined when model is already a full ID.
export function exactCodexModel(
  models: readonly CodexModel[],
  model: string,
  warn: (message: string) => void,
): string | undefined {
  if (!isShorthandOf("codex", model)) return undefined;
  const newest = newestCodexModel(models, model);
  if (newest) return newest;
  const fallback = FALLBACK_MODELS[model];
  warn(`Codex lists no version of ${model}, so this run uses ${fallback}.`);
  return fallback;
}

function parseCodexError(summary: CodexTurnSummary, stderr: string, exitCode: number): string {
  const raw = summary.error || stderr.trim() || `codex exited with code ${exitCode}`;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string };
    return parsed.error?.message || parsed.message || raw;
  } catch {
    return raw;
  }
}

async function readCodexOutput<T extends z.ZodType>(
  outPath: string,
  summary: CodexTurnSummary,
  schema: T,
): Promise<z.infer<T>> {
  const file = Bun.file(outPath);
  const rawText = (await file.exists()) ? await file.text() : (summary.finalText ?? "");
  if (!rawText.trim()) {
    throw new Error("the session ended without structured output");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`output was not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(stripNullFields(parsedJson));
  if (!parsed.success) {
    throw new Error(`output did not match the contract: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export async function runCodexSession<T extends z.ZodType>(
  input: SessionInput<T>,
  execFn: CodexExecFn = spawnCodexExec,
  codexBin: string | null = codexExecutable() ?? null,
): Promise<SessionResult<z.infer<T>>> {
  if (!codexBin) {
    throw new Error("Codex CLI is not available. Install Codex CLI and make sure `codex` is on your PATH.");
  }
  const profile = input.profile ?? DEFAULT_PROFILE;
  const model = exactModel(profile);
  const effort = sessionEffort(input);
  const workDir = mkdtempSync(join(tmpdir(), "clueless-codex-"));
  const schemaPath = join(workDir, "schema.json");
  const out1Path = join(workDir, "out-1.json");
  const out2Path = join(workDir, "out-2.json");
  const emptyCwd = join(workDir, "empty-cwd");
  mkdirSync(emptyCwd, { recursive: true });
  const cwd = input.readableDir ?? emptyCwd;

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), input.limits.timeoutMs);
  const startedAt = Date.now();
  const openedFiles = new Set<string>();
  let replied = false;
  let totalInput = 0;
  let totalCached = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalCommands = 0;
  let completedTurns = 0;
  let threadId: string | undefined;
  let firstOutput: z.infer<T> | undefined;
  let followUpOutput: z.infer<T> | undefined;
  let error: string | undefined;

  const accumulate = (summary: CodexTurnSummary) => {
    if (summary.threadId) threadId = summary.threadId;
    totalInput += summary.inputTokens;
    totalCached += summary.cachedInputTokens;
    totalCacheWrite += summary.cacheWriteInputTokens;
    totalOutput += summary.outputTokens;
    totalCommands += summary.commands.length;
    completedTurns += summary.completedTurns;
  };

  try {
    await Bun.write(schemaPath, JSON.stringify(toStrictOpenAISchema(outputSchema(input.schema)), null, 2));
    const effortArgs = effort ? ["-c", `model_reasoning_effort=${effort}`] : [];
    const ephemeralArgs = !input.followUp && !profile.keepSessions ? ["--ephemeral"] : [];
    const turn1Args = [
      codexBin,
      "exec",
      "--model",
      model,
      ...effortArgs,
      "-c",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "-C",
      cwd,
      "--skip-git-repo-check",
      ...ephemeralArgs,
      "--ignore-user-config",
      "--ignore-rules",
      "--output-schema",
      schemaPath,
      "-o",
      out1Path,
      "--json",
      "-",
    ];
    const prompt1 = `${input.systemPrompt.trimEnd()}\n\n${input.prompt}`;
    const res1 = await execFn({
      args: turn1Args,
      cwd,
      prompt: prompt1,
      signal: abortController.signal,
      onFirstChunk: () => {
        if (!replied) {
          replied = true;
          input.onFirstReply?.();
        }
      },
    });
    const summary1 = parseCodexJsonl(res1.stdout);
    accumulate(summary1);
    if (input.readableDir) {
      for (const cmd of summary1.commands) recordCodexOpenedFiles(cmd, input.readableDir, openedFiles);
    }
    if (abortController.signal.aborted) {
      throw new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
    }
    if (res1.exitCode !== 0 || summary1.error) {
      throw new Error(parseCodexError(summary1, res1.stderr, res1.exitCode));
    }
    firstOutput = await readCodexOutput(out1Path, summary1, input.schema);

    if (input.followUp && threadId) {
      const prompt2 = input.followUp(firstOutput, { openedFiles });
      if (prompt2 && !abortController.signal.aborted) {
        const turn2Args = [
          codexBin,
          "exec",
          "resume",
          "--model",
          model,
          ...effortArgs,
          "-c",
          'approval_policy="never"',
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--ignore-rules",
          "--output-schema",
          schemaPath,
          "-o",
          out2Path,
          "--json",
          threadId,
          "-",
        ];
        try {
          const res2 = await execFn({
            args: turn2Args,
            cwd,
            prompt: prompt2,
            signal: abortController.signal,
          });
          const summary2 = parseCodexJsonl(res2.stdout);
          accumulate(summary2);
          if (res2.exitCode === 0 && !summary2.error && !abortController.signal.aborted) {
            followUpOutput = await readCodexOutput(out2Path, summary2, input.schema);
          }
        } catch {
          // Keep pass 1 if optional follow-up fails or times out.
        }
      }
    }

    return {
      output: firstOutput,
      ...(followUpOutput !== undefined ? { followUpOutput } : {}),
      costUsd: 0,
      durationMs: Date.now() - startedAt,
    };
  } catch (caught) {
    if (firstOutput !== undefined) {
      return {
        output: firstOutput,
        ...(followUpOutput !== undefined ? { followUpOutput } : {}),
        costUsd: 0,
        durationMs: Date.now() - startedAt,
      };
    }
    const failure = abortController.signal.aborted
      ? new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`)
      : caught;
    error = failure instanceof Error ? failure.message : String(failure);
    throw failure;
  } finally {
    clearTimeout(timeout);
    rmSync(workDir, { recursive: true, force: true });
    profile.onSessionEnd?.({
      name: input.name,
      provider: "codex",
      model,
      effort: effort ?? undefined,
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      durationMs: Date.now() - startedAt,
      sessionId: threadId,
      usage:
        completedTurns > 0
          ? {
              turns: Math.max(1, totalCommands + completedTurns),
              costUsd: 0,
              modelUsage: {
                [model]: {
                  inputTokens: Math.max(0, totalInput - totalCached),
                  outputTokens: totalOutput,
                  cacheReadInputTokens: totalCached,
                  cacheCreationInputTokens: totalCacheWrite,
                  webSearchRequests: 0,
                  costUSD: 0,
                  contextWindow: 0,
                  maxOutputTokens: 0,
                },
              },
            }
          : undefined,
      error,
    });
  }
}

export const codexProvider: ProviderAdapter = {
  id: "codex",
  prerequisites: codexPrerequisites,
  runSession: (input) => runCodexSession(input),
};
