import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { outputSchema, type SessionInput, type SessionProfile, type SessionResult, type SessionStats } from "./agent.ts";

// Runs a session on the Codex CLI with `codex exec --json`. The SDK cannot pass --ignore-user-config or --ephemeral, so
// Clueless spawns the CLI itself.
//
// Codex differs from a Claude session in four ways. Its read-only sandbox blocks writes but not reads, so a session can
// read files outside the snapshot. It gets no extra tools, such as the git history tools. It has no turn or budget cap,
// only the timeout. It reports tokens but no cost.

// Codex model IDs start with one of these. Claude model IDs start with "claude-".
const CODEX_MODEL_PREFIXES = ["gpt-", "codex-"];

export function isCodexModel(model: string): boolean {
  return CODEX_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix));
}

// Reads PATH at each call, so a PATH changed after startup counts.
export function codexExecutable(): string | undefined {
  return Bun.which("codex", { PATH: process.env.PATH ?? "" }) ?? undefined;
}

export async function codexLoggedIn(): Promise<boolean> {
  const executable = codexExecutable();
  if (!executable) return false;
  try {
    const proc = Bun.spawn([executable, "login", "status"], { stdout: "ignore", stderr: "ignore" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

// Bounds Clueless checks with Zod after the session. Leaving them out of the schema keeps it to what strict
// structured output accepts.
const BOUND_KEYWORDS = ["minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems"];

// Strict structured output needs every property listed as required. An optional property becomes required and
// nullable, and dropNulls removes the nulls before Zod reads the output.
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const entries = Object.entries(schema).filter(([key]) => !BOUND_KEYWORDS.includes(key));
  const result: Record<string, unknown> = Object.fromEntries(entries.map(([key, value]) => [key, strictSchema(value)]));
  const properties = result.properties as Record<string, unknown> | undefined;
  if (result.type === "object" && properties) {
    const required = new Set((result.required as string[] | undefined) ?? []);
    result.properties = Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [key, required.has(key) ? value : { anyOf: [value, { type: "null" }] }]),
    );
    result.required = Object.keys(properties);
  }
  return result;
}

export function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => (entry === null ? [] : [[key, dropNulls(entry)]])),
  );
}

type CodexUsage = {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
};

// What one `codex exec --json` run reported.
export type CodexEvents = {
  threadId?: string;
  finalMessage?: string;
  usage?: CodexUsage;
  // Model requests and tool calls, counted to compare with a Claude session's turns.
  turns: number;
  failure?: string;
  // The last non-fatal error, such as a reconnect. Explains a run that ends without a result.
  lastError?: string;
};

// Reads one JSONL event into the running summary. Lines that are not JSON are ignored.
export function readEvent(events: CodexEvents, line: string): { replied: boolean } {
  let event: { type?: string; [key: string]: unknown };
  try {
    event = JSON.parse(line);
  } catch {
    return { replied: false };
  }
  switch (event.type) {
    case "thread.started":
      events.threadId = event.thread_id as string;
      return { replied: false };
    case "turn.completed":
      events.usage = event.usage as CodexUsage;
      return { replied: false };
    case "turn.failed":
      events.failure = (event.error as { message?: string } | undefined)?.message ?? "the turn failed";
      return { replied: false };
    // Codex reports reconnects as errors and keeps going.
    case "error":
      events.lastError = event.message as string;
      return { replied: false };
    case "item.completed": {
      const item = event.item as { type?: string; text?: string };
      if (item.type === "error") return { replied: false };
      if (item.type === "agent_message") events.finalMessage = item.text;
      events.turns += 1;
      return { replied: true };
    }
    default:
      return { replied: false };
  }
}

// Cached input resends the same prompt prefix, so it is left out, as it is for Claude sessions.
export function countCodexTokens(usage: CodexUsage): number {
  return usage.input_tokens - usage.cached_input_tokens + usage.output_tokens;
}

function codexArgs(profile: SessionProfile, effort: EffortLevel | undefined, schemaPath: string, cwd: string): string[] {
  return [
    "exec",
    "--json",
    "--model",
    profile.model,
    "--sandbox",
    "read-only",
    "--cd",
    cwd,
    "--skip-git-repo-check",
    // Like a Claude session with no setting sources: no user config, MCP servers, rules or AGENTS.md.
    "--ignore-user-config",
    "--ignore-rules",
    "--config",
    "project_doc_max_bytes=0",
    "--config",
    'approval_policy="never"',
    "--config",
    'web_search="disabled"',
    ...(effort ? ["--config", `model_reasoning_effort="${effort}"`] : []),
    ...(profile.keepSessions ? [] : ["--ephemeral"]),
    "--output-schema",
    schemaPath,
    // The prompt comes from stdin, because the diff can be longer than one argument may be.
    "-",
  ];
}

// codex exec has no system prompt option. Its config can take developer instructions, but only as an argument, and the
// shared review prompt holds the whole diff. So the system prompt opens the message, where every reviewer shares it.
function codexPrompt(input: SessionInput<z.ZodType>): string {
  return ["<instructions>", input.systemPrompt.trimEnd(), "</instructions>", "", input.prompt].join("\n");
}

export async function runCodexSession<T extends z.ZodType>(
  input: SessionInput<T>,
  profile: SessionProfile,
  effort: EffortLevel | undefined,
): Promise<SessionResult<z.infer<T>>> {
  const startedAt = Date.now();
  const events: CodexEvents = { turns: 0 };
  const tempDir = await mkdtemp(join(tmpdir(), "clueless-codex-"));
  let timedOut = false;
  let error: string | undefined;

  try {
    const executable = codexExecutable();
    if (!executable) throw new Error("Codex is not installed. Install it and make sure `codex` is on your PATH.");
    const schemaPath = join(tempDir, "schema.json");
    await Bun.write(schemaPath, JSON.stringify(strictSchema(outputSchema(input.schema))));
    // A session with nothing to read starts in the empty temp folder.
    const cwd = input.readableDir ?? tempDir;
    const proc = Bun.spawn([executable, ...codexArgs(profile, effort, schemaPath, cwd)], {
      stdin: new Blob([codexPrompt(input)]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, input.limits.timeoutMs);
    const stderr = new Response(proc.stderr).text();

    try {
      let replied = false;
      let buffer = "";
      const decoder = new TextDecoder();
      const readLine = (line: string) => {
        if (readEvent(events, line).replied && !replied) {
          replied = true;
          input.onFirstReply?.();
        }
      };
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(readLine);
      }
      if (buffer) readLine(buffer);
      const exitCode = await proc.exited;

      if (timedOut) throw new Error(`timed out after ${Math.round(input.limits.timeoutMs / 1000)}s`);
      if (events.failure) throw new Error(events.failure);
      if (exitCode !== 0 || events.finalMessage === undefined) {
        const detail = events.lastError ?? lastLine(await stderr) ?? `codex exited with code ${exitCode}`;
        throw new Error(events.finalMessage === undefined ? `the session ended without a result: ${detail}` : detail);
      }
    } finally {
      clearTimeout(timer);
    }

    let output: unknown;
    try {
      output = dropNulls(JSON.parse(events.finalMessage));
    } catch {
      throw new Error("output was not JSON");
    }
    const parsed = input.schema.safeParse(output);
    if (!parsed.success) throw new Error(`output did not match the contract: ${z.prettifyError(parsed.error)}`);
    return { output: parsed.data, durationMs: Date.now() - startedAt };
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    throw caught;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    profile.onSessionEnd?.(sessionStats(input, profile, effort, events, Date.now() - startedAt, error));
  }
}

function lastLine(text: string): string | undefined {
  return text.trim().split("\n").at(-1) || undefined;
}

function sessionStats(
  input: SessionInput<z.ZodType>,
  profile: SessionProfile,
  effort: EffortLevel | undefined,
  events: CodexEvents,
  durationMs: number,
  error: string | undefined,
): SessionStats {
  return {
    name: input.name,
    model: profile.model,
    effort,
    systemPrompt: input.systemPrompt,
    prompt: input.prompt,
    durationMs,
    // A kept session's transcript is in ~/.codex/sessions, in a file whose name ends with the thread ID.
    sessionId: events.threadId,
    usage: events.usage && {
      turns: events.turns,
      tokens: countCodexTokens(events.usage),
      modelUsage: { [profile.model]: events.usage },
    },
    error,
  };
}
