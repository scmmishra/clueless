import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import packageJson from "../../package.json" with { type: "json" };
import {
  DEFAULT_PROFILE,
  isInsideDir,
  outputSchema,
  recordOpenedFile,
  sessionEffort,
  type Prerequisite,
  type ProviderAdapter,
  type SessionInput,
  type SessionResult,
} from "../session.ts";

const ANTIGRAVITY_LOGIN_TIMEOUT_MS = 15_000;
const ACP_CLOSE_TIMEOUT_MS = 2_000;
const THOUGHT_SCALE = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const PERMISSION_PATH_KEYS = ["Path", "path", "file_path", "SearchPath", "DirectoryPath"] as const;
const READ_FILE_PATH_KEYS = ["Path", "path", "file_path"] as const;
const READ_TOOL_NAMES = new Set(["read_file", "view_file", "Read"]);
const ALLOWED_TOOL_KINDS = new Set(["read", "search"]);

export type AcpTransport = {
  write: (line: string) => void;
  lines: AsyncIterable<string>;
  stderrText: () => Promise<string>;
  kill: () => void;
  exited: Promise<number>;
};

export type AcpSpawnFn = (params: { args: string[]; cwd: string; signal: AbortSignal }) => AcpTransport;

export type AcpConfigOptionValue = {
  value: string;
  name?: string;
};

export type AcpConfigOption = {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
};

export type AcpPermissionParams = {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    kind?: string;
    name?: string;
    title?: string;
    locations?: { path?: string }[];
    rawInput?: Record<string, unknown>;
    args?: Record<string, unknown>;
  };
  options?: { optionId: string; kind?: string; name?: string }[];
};

export type AcpPermissionResponse = {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};

type AcpUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
};

type TurnUsageTotals = {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
};

export function antigravityExecutable(): string | undefined {
  const fromPath = Bun.which("agy");
  if (fromPath) return fromPath;
  const fallback = join(homedir(), ".local/bin/agy");
  return existsSync(fallback) ? fallback : undefined;
}

export function spawnAgyAcp(params: { args: string[]; cwd: string; signal: AbortSignal }): AcpTransport {
  const proc = Bun.spawn(params.args, {
    cwd: params.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => proc.kill();
  if (params.signal.aborted) proc.kill();
  else params.signal.addEventListener("abort", onAbort, { once: true });
  void proc.exited.finally(() => params.signal.removeEventListener("abort", onAbort));

  const stderrPromise = new Response(proc.stderr).text();

  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let nl: number; (nl = buffer.indexOf("\n")) !== -1; ) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) yield line;
          }
        }
        buffer += decoder.decode();
        const tail = buffer.trim();
        if (tail) yield tail;
      } finally {
        reader.releaseLock();
      }
    },
  };

  return {
    write: (line: string) => {
      proc.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
    },
    lines,
    stderrText: () => stderrPromise,
    kill: () => proc.kill(),
    exited: proc.exited,
  };
}

export function resolveThoughtLevel(
  requested: EffortLevel | undefined,
  configOptions: readonly AcpConfigOption[] | undefined,
): string | undefined {
  if (!requested || !configOptions) return undefined;
  const option = configOptions.find((entry) => entry.id === "thought_level" || entry.category === "thought_level");
  const values = option?.options?.map((entry) => entry.value).filter(Boolean) ?? [];
  if (values.length === 0) return undefined;
  if (values.includes(requested)) return requested;

  const requestedRank = THOUGHT_SCALE.indexOf(requested);
  const ranked = values
    .map((value) => ({ value, rank: THOUGHT_SCALE.indexOf(value as (typeof THOUGHT_SCALE)[number]) }))
    .filter((entry) => entry.rank !== -1)
    .sort((a, b) => a.rank - b.rank);
  if (ranked.length === 0) return values[0];
  if (requestedRank === -1) return ranked[0]!.value;

  let clamped = ranked[0]!.value;
  for (const candidate of ranked) {
    if (candidate.rank <= requestedRank) clamped = candidate.value;
    else break;
  }
  return clamped;
}

function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function collectBalancedJsonObjects(text: string): string[] {
  const spans: string[] = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end !== -1) {
      spans.push(text.slice(start, end + 1));
      start = end;
    }
  }
  return spans;
}

export function extractJsonCandidate(text: string): string {
  const trimmed = text.trim();
  if (isValidJson(trimmed)) return trimmed;

  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const candidate = fencedMatches[i]?.[1]?.trim();
    if (candidate && isValidJson(candidate)) return candidate;
  }

  const objects = collectBalancedJsonObjects(trimmed);
  for (let i = objects.length - 1; i >= 0; i--) {
    const candidate = objects[i];
    if (candidate && isValidJson(candidate)) return candidate;
  }

  return trimmed;
}

function collectToolPaths(
  toolCall: { locations?: { path?: string }[]; rawInput?: Record<string, unknown>; args?: Record<string, unknown> },
  keys: readonly string[],
): string[] {
  const paths: string[] = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc.path === "string" && loc.path.length > 0) paths.push(loc.path);
    }
  }
  for (const container of [toolCall.rawInput, toolCall.args]) {
    if (!container || typeof container !== "object") continue;
    for (const key of keys) {
      const value = container[key];
      if (typeof value === "string" && value.length > 0) paths.push(value);
    }
  }
  return paths;
}

export function evaluatePermissionRequest(
  params: AcpPermissionParams,
  readableDir: string | undefined,
  alsoReadable: readonly string[],
): AcpPermissionResponse {
  const options = params.options ?? [];
  const allowOption = options.find((opt) => opt.kind === "allow_once" || opt.kind === "allow_always");
  const denyOption = options.find((opt) => opt.kind === "reject_once" || opt.kind === "reject_always");

  const toolCall = params.toolCall;
  const dirs = readableDir ? [readableDir, ...alsoReadable] : [];
  const allowed =
    readableDir !== undefined &&
    toolCall !== undefined &&
    toolCall.kind !== undefined &&
    ALLOWED_TOOL_KINDS.has(toolCall.kind) &&
    collectToolPaths(toolCall, PERMISSION_PATH_KEYS).every((rawPath) => {
      const resolved = isAbsolute(rawPath) ? rawPath : resolve(readableDir, rawPath);
      return dirs.some((dir) => isInsideDir(dir, resolved));
    });

  if (allowed) {
    return allowOption ? { outcome: { outcome: "selected", optionId: allowOption.optionId } } : { outcome: { outcome: "cancelled" } };
  }
  return denyOption ? { outcome: { outcome: "selected", optionId: denyOption.optionId } } : { outcome: { outcome: "cancelled" } };
}

export function recordAcpOpenedFiles(update: Record<string, unknown>, readableDir: string, opened: Set<string>): void {
  const isRead = update.kind === "read" || (typeof update.name === "string" && READ_TOOL_NAMES.has(update.name));
  if (!isRead) return;
  const paths = collectToolPaths(
    update as { locations?: { path?: string }[]; rawInput?: Record<string, unknown>; args?: Record<string, unknown> },
    READ_FILE_PATH_KEYS,
  );
  for (const filePath of paths) {
    recordOpenedFile(readableDir, filePath, opened);
  }
}

type AcpRpcClient = {
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  rejectAll: (error: Error) => void;
  done: Promise<void>;
};

function createAcpRpcClient(
  transport: AcpTransport,
  handlers: {
    onPermissionRequest?: (params: AcpPermissionParams) => AcpPermissionResponse;
    onUpdate?: (update: Record<string, unknown>) => void;
  },
): AcpRpcClient {
  let nextId = 1;
  let closedError: Error | undefined;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const rejectAll = (error: Error) => {
    if (!closedError) closedError = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const call = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (closedError) return Promise.reject(closedError);
    const id = nextId++;
    return new Promise((resolveCall, rejectCall) => {
      pending.set(id, { resolve: resolveCall, reject: rejectCall });
      try {
        transport.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        pending.delete(id);
        rejectCall(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const done = (async () => {
    try {
      for await (const line of transport.lines) {
        if (!line.startsWith("{")) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if ("id" in msg && ("result" in msg || "error" in msg)) {
          const entry = pending.get(msg.id as number);
          pending.delete(msg.id as number);
          if (!entry) continue;
          if (msg.error && typeof msg.error === "object") {
            const errObj = msg.error as { message?: string };
            entry.reject(new Error(errObj.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        } else if ("id" in msg && typeof msg.method === "string") {
          if (msg.method === "session/request_permission") {
            const result = handlers.onPermissionRequest
              ? handlers.onPermissionRequest((msg.params ?? {}) as AcpPermissionParams)
              : ({ outcome: { outcome: "cancelled" } } satisfies AcpPermissionResponse);
            transport.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } else {
            transport.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: `Unsupported method: ${msg.method}` },
              }),
            );
          }
        } else if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
          const update = (msg.params as { update?: unknown }).update;
          if (update && typeof update === "object") {
            handlers.onUpdate?.(update as Record<string, unknown>);
          }
        }
      }
      if (pending.size > 0) {
        const stderr = await transport.stderrText().catch(() => "");
        const exitCode = await Promise.race([transport.exited, Promise.resolve<number | undefined>(undefined)]);
        const detail = stderr.trim() || (exitCode !== undefined ? `agy acp exited with code ${exitCode}` : "stream closed");
        rejectAll(new Error(`Antigravity ACP session ended unexpectedly: ${detail}`));
      }
    } catch (err) {
      rejectAll(err instanceof Error ? err : new Error(String(err)));
    }
  })();

  return { call, rejectAll, done };
}

function initializeParams() {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: { name: "clueless", version: packageJson.version },
  };
}

function buildAcpArgs(acpBin: string, alsoReadable: readonly string[]): string[] {
  return [
    acpBin,
    "acp",
    "--stdio",
    "--sandbox",
    "--disable-telemetry",
    "--include-default-customizations=false",
    ...alsoReadable.flatMap((dir) => ["--add-dir", dir]),
  ];
}

export async function antigravityLoggedIn(
  acpBin: string | null = antigravityExecutable() ?? null,
  spawnFn: AcpSpawnFn = spawnAgyAcp,
): Promise<boolean> {
  if (process.env.GEMINI_API_KEY) return true;
  if (!acpBin) return false;

  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), ANTIGRAVITY_LOGIN_TIMEOUT_MS);
  const transport = spawnFn({
    args: buildAcpArgs(acpBin, []),
    cwd: tmpdir(),
    signal: abortController.signal,
  });
  const rpc = createAcpRpcClient(transport, {});

  try {
    await rpc.call("initialize", initializeParams());
    const sessionRes = (await rpc.call("session/new", { cwd: tmpdir(), mcpServers: [] })) as { sessionId?: unknown };
    if (typeof sessionRes?.sessionId !== "string" || sessionRes.sessionId.length === 0) return false;
    await Promise.race([
      rpc.call("session/close", { sessionId: sessionRes.sessionId }).catch(() => undefined),
      new Promise((resolveTimer) => setTimeout(resolveTimer, ACP_CLOSE_TIMEOUT_MS)),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    abortController.abort();
    transport.kill();
    await Promise.race([rpc.done, new Promise((resolveTimer) => setTimeout(resolveTimer, 200))]).catch(() => undefined);
  }
}

export function antigravityPrerequisites(): Prerequisite[] {
  return [
    {
      name: "Antigravity CLI",
      fix: "Install Antigravity CLI and make sure `agy` is on your PATH.",
      check: async () => antigravityExecutable() !== undefined,
    },
    {
      name: "Antigravity login",
      fix: "Run `agy login`, or set GEMINI_API_KEY.",
      check: () => antigravityLoggedIn(),
    },
  ];
}

function parseTurnOutput<T extends z.ZodType>(
  segments: readonly string[],
  schema: T,
): { ok: true; data: z.infer<T> } | { ok: false; error: string } {
  const nonEmpty = segments.map((segment) => segment.trim()).filter(Boolean);
  if (nonEmpty.length === 0) {
    return { ok: false, error: "the session ended without structured output" };
  }
  const last = nonEmpty.at(-1)!;
  const attempts = nonEmpty.length > 1 ? [last, nonEmpty.join("\n")] : [last];
  let lastError = "output did not match the contract";
  for (const raw of attempts) {
    const candidate = extractJsonCandidate(raw);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(candidate);
    } catch (err) {
      lastError = `output was not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    const validated = schema.safeParse(parsedJson);
    if (validated.success) {
      return { ok: true, data: validated.data };
    }
    lastError = `output did not match the contract: ${z.prettifyError(validated.error)}`;
  }
  return { ok: false, error: lastError };
}

function addUsage(totals: TurnUsageTotals, usage: AcpUsage | undefined): void {
  if (!usage) return;
  if (typeof usage.inputTokens === "number") totals.inputTokens += usage.inputTokens;
  if (typeof usage.outputTokens === "number") totals.outputTokens += usage.outputTokens;
  if (typeof usage.cachedReadTokens === "number") totals.cachedReadTokens += usage.cachedReadTokens;
  if (typeof usage.cachedWriteTokens === "number") totals.cachedWriteTokens += usage.cachedWriteTokens;
  if (typeof usage.thoughtTokens === "number") totals.thoughtTokens += usage.thoughtTokens;
}

export async function runAntigravitySession<T extends z.ZodType>(
  input: SessionInput<T>,
  spawnFn: AcpSpawnFn = spawnAgyAcp,
  acpBin: string | null = antigravityExecutable() ?? null,
): Promise<SessionResult<z.infer<T>>> {
  if (!acpBin) {
    throw new Error("Antigravity CLI is not available. Install Antigravity CLI and make sure `agy` is on your PATH.");
  }

  const profile = input.profile ?? DEFAULT_PROFILE;
  const effort = sessionEffort(input);
  const tempCwd = input.readableDir ? undefined : mkdtempSync(join(tmpdir(), "clueless-agy-"));
  const cwd = input.readableDir ?? tempCwd!;
  const alsoReadable = input.readableDir && input.alsoReadable ? input.alsoReadable : [];

  const abortController = new AbortController();
  const timeoutError = () => new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
  const timeout = setTimeout(() => abortController.abort(), input.limits.timeoutMs);
  const startedAt = Date.now();
  const openedFiles = new Set<string>();
  const seenToolCallIds = new Set<string>();

  let replied = false;
  let sessionId: string | undefined;
  let resolvedEffort: string | undefined;
  let completedPromptTurns = 0;
  let firstOutput: z.infer<T> | undefined;
  let followUpOutput: z.infer<T> | undefined;
  let error: string | undefined;

  const totals: TurnUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
  };

  let turnSegments: string[] = [];
  let currentSegment = "";
  let currentMessageId: string | undefined;
  let lastTurnUsage: AcpUsage | undefined;

  const transport = spawnFn({
    args: buildAcpArgs(acpBin, alsoReadable),
    cwd,
    signal: abortController.signal,
  });

  const rpc = createAcpRpcClient(transport, {
    onPermissionRequest: (params) => evaluatePermissionRequest(params, input.readableDir, alsoReadable),
    onUpdate: (update) => {
      const updateType = update.sessionUpdate;
      if (
        !replied &&
        (updateType === "agent_message_chunk" || updateType === "agent_thought_chunk" || updateType === "tool_call")
      ) {
        replied = true;
        input.onFirstReply?.();
      }

      if (updateType === "tool_call") {
        if (typeof update.toolCallId === "string") seenToolCallIds.add(update.toolCallId);
        if (input.readableDir) recordAcpOpenedFiles(update, input.readableDir, openedFiles);
        if (currentSegment && currentMessageId === undefined) {
          turnSegments.push(currentSegment);
          currentSegment = "";
        }
      } else if (updateType === "tool_call_update") {
        if (input.readableDir) recordAcpOpenedFiles(update, input.readableDir, openedFiles);
      } else if (updateType === "agent_message_chunk") {
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
          if (messageId !== undefined && currentMessageId !== undefined && messageId !== currentMessageId && currentSegment) {
            turnSegments.push(currentSegment);
            currentSegment = "";
          }
          if (messageId !== undefined) currentMessageId = messageId;
          currentSegment += content.text;
        }
      } else if (updateType === "usage_update") {
        const meta = update._meta as { antigravity?: { turnUsage?: AcpUsage } } | undefined;
        if (meta?.antigravity?.turnUsage) {
          lastTurnUsage = meta.antigravity.turnUsage;
        }
      }
    },
  });

  const onAbort = () => {
    transport.kill();
    rpc.rejectAll(timeoutError());
  };
  abortController.signal.addEventListener("abort", onAbort, { once: true });

  const executePrompt = async (promptText: string): Promise<string[]> => {
    turnSegments = [];
    currentSegment = "";
    currentMessageId = undefined;
    lastTurnUsage = undefined;
    const res = (await rpc.call("session/prompt", {
      sessionId: sessionId!,
      prompt: [{ type: "text", text: promptText }],
    })) as { usage?: AcpUsage } | undefined;
    if (currentSegment) {
      turnSegments.push(currentSegment);
      currentSegment = "";
    }
    completedPromptTurns += 1;
    addUsage(totals, res?.usage ?? lastTurnUsage);
    return turnSegments;
  };

  const runTurnWithRepair = async (promptText: string): Promise<z.infer<T>> => {
    const segments = await executePrompt(promptText);
    const parsed = parseTurnOutput(segments, input.schema);
    if (parsed.ok) return parsed.data;
    if (abortController.signal.aborted) throw timeoutError();

    const repairPrompt = [
      `Your previous response failed validation: ${parsed.error}`,
      "",
      "Reply ONLY with a single raw JSON object matching the required JSON Schema (no markdown fences, no commentary).",
    ].join("\n");
    const repairedSegments = await executePrompt(repairPrompt);
    const repaired = parseTurnOutput(repairedSegments, input.schema);
    if (!repaired.ok) throw new Error(repaired.error);
    return repaired.data;
  };

  try {
    await rpc.call("initialize", initializeParams());

    const jsonSchema = JSON.stringify(outputSchema(input.schema));
    const structuredSystemPrompt = [
      input.systemPrompt.trimEnd(),
      "",
      "## Structured JSON output requirement",
      "Return ONLY a single raw JSON object that conforms strictly to this JSON Schema. Do not wrap it in markdown code fences and do not add commentary before or after the JSON object.",
      jsonSchema,
    ].join("\n");

    const sessionRes = (await rpc.call("session/new", {
      cwd,
      mcpServers: [],
      _meta: {
        antigravity: {
          systemPrompt: { append: structuredSystemPrompt },
        },
      },
    })) as { sessionId?: string; configOptions?: AcpConfigOption[] };

    if (!sessionRes?.sessionId) {
      throw new Error("Antigravity ACP session/new returned no sessionId");
    }
    sessionId = sessionRes.sessionId;

    const modelRes = (await rpc.call("session/set_config_option", {
      sessionId,
      configId: "model",
      value: profile.model,
    })) as { configOptions?: AcpConfigOption[] } | undefined;

    const configOptions = modelRes?.configOptions ?? sessionRes.configOptions;
    resolvedEffort = resolveThoughtLevel(effort, configOptions);
    if (resolvedEffort !== undefined) {
      await rpc.call("session/set_config_option", {
        sessionId,
        configId: "thought_level",
        value: resolvedEffort,
      });
    }

    if (abortController.signal.aborted) throw timeoutError();

    firstOutput = await runTurnWithRepair(input.prompt);

    if (input.followUp && !abortController.signal.aborted) {
      const prompt2 = input.followUp(firstOutput, { openedFiles });
      if (prompt2 && !abortController.signal.aborted) {
        try {
          const followUpPrompt = [
            prompt2.trimEnd(),
            "",
            "Return ONLY a single raw JSON object matching the required JSON Schema (no markdown fences, no commentary).",
          ].join("\n");
          followUpOutput = await runTurnWithRepair(followUpPrompt);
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
    const failure = abortController.signal.aborted ? timeoutError() : caught;
    error = failure instanceof Error ? failure.message : String(failure);
    throw failure;
  } finally {
    abortController.signal.removeEventListener("abort", onAbort);
    clearTimeout(timeout);
    if (sessionId && !abortController.signal.aborted) {
      await Promise.race([
        rpc.call("session/close", { sessionId }).catch(() => undefined),
        new Promise((resolveTimer) => setTimeout(resolveTimer, ACP_CLOSE_TIMEOUT_MS)),
      ]);
    }
    transport.kill();
    await Promise.race([rpc.done, new Promise((resolveTimer) => setTimeout(resolveTimer, 200))]).catch(() => undefined);
    if (tempCwd) rmSync(tempCwd, { recursive: true, force: true });

    profile.onSessionEnd?.({
      name: input.name,
      provider: "antigravity",
      model: profile.model,
      effort: (resolvedEffort as EffortLevel | undefined) ?? effort,
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      durationMs: Date.now() - startedAt,
      sessionId,
      usage:
        completedPromptTurns > 0
          ? {
              turns: Math.max(1, seenToolCallIds.size + completedPromptTurns),
              costUsd: 0,
              modelUsage: {
                [profile.model]: {
                  inputTokens: totals.inputTokens,
                  outputTokens: totals.outputTokens + totals.thoughtTokens,
                  cacheReadInputTokens: totals.cachedReadTokens,
                  cacheCreationInputTokens: totals.cachedWriteTokens,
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

export const antigravityProvider: ProviderAdapter = {
  id: "antigravity",
  prerequisites: antigravityPrerequisites,
  runSession: (input) => runAntigravitySession(input),
};
