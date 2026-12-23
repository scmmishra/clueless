import { isAbsolute, relative, resolve } from "node:path";
import type { EffortLevel, McpServerConfig, ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { OPUS_MODEL, type ProviderId } from "./models.ts";

export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

export type SessionLimits = {
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutMs: number;
};

export type SessionStats = {
  name: string;
  provider: ProviderId;
  // The exact version that ran, not a shorthand.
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
  // A shorthand such as opus, or a full model ID.
  model: string;
  // The version a Claude or Codex shorthand stands for in this run. Absent when model is already a full ID.
  exactModel?: string;
  // Replaces each stage's effort. Null leaves effort unset, for models that do not support it.
  effort?: EffortLevel | null;
  // Keeps each session's transcript in ~/.claude/projects. Sessions are not kept by default.
  keepSessions?: boolean;
  onSessionEnd?: (stats: SessionStats) => void;
};

export const DEFAULT_PROFILE: SessionProfile = { model: OPUS_MODEL };

export function exactModel(profile: SessionProfile): string {
  return profile.exactModel ?? profile.model;
}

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

export type Prerequisite = {
  name: string;
  fix: string;
  check: () => Promise<boolean>;
};

export type ProviderAdapter = {
  id: ProviderId;
  prerequisites: () => Prerequisite[];
  runSession: <T extends z.ZodType>(input: SessionInput<T>) => Promise<SessionResult<z.infer<T>>>;
};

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

// Claude Code's schema validator rejects the draft 2020-12 `$schema` key that Zod emits.
export function outputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _draft, ...jsonSchema } = z.toJSONSchema(schema);
  return jsonSchema;
}

export function sessionEffort(input: SessionInput<z.ZodType>): EffortLevel | undefined {
  const override = input.profile?.effort;
  if (override === null) return undefined;
  return override ?? input.effort;
}
