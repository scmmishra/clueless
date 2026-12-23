import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ModelInfo, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  exactClaudeModel,
  extractReadPaths,
  isInsideDir,
  lowestEffort,
  recordOpenedFile,
  runSession,
  twoTurnPrompt,
  type SessionStats,
} from "../src/agent.ts";
import { antigravityProvider } from "../src/providers/antigravity.ts";
import { codexProvider } from "../src/providers/codex.ts";

const OutputSchema = z.object({ items: z.array(z.string()) });

function resultMessage(overrides: Partial<{
  subtype: "success" | "error_max_turns";
  is_error: boolean;
  structured_output: unknown;
  num_turns: number;
  total_cost_usd: number;
  duration_ms: number;
  session_id: string;
}> = {}): SDKMessage {
  return {
    type: "result",
    subtype: overrides.subtype ?? "success",
    is_error: overrides.is_error ?? false,
    structured_output: overrides.structured_output,
    num_turns: overrides.num_turns ?? 2,
    total_cost_usd: overrides.total_cost_usd ?? 0.25,
    duration_ms: overrides.duration_ms ?? 100,
    duration_api_ms: 80,
    result: "",
    stop_reason: "end_turn",
    usage: {} as never,
    modelUsage: {},
    permission_denials: [],
    errors: overrides.subtype === "error_max_turns" ? ["hit max turns"] : [],
    uuid: "00000000-0000-0000-0000-000000000000",
    session_id: overrides.session_id ?? "sess-1",
  } as unknown as SDKMessage;
}

function assistantRead(filePath: string): SDKMessage {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: filePath } }],
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-0000-0000-000000000001",
    session_id: "sess-1",
  } as unknown as SDKMessage;
}

describe("opened-file tracking helpers", () => {
  test("recordOpenedFile records relative and absolute paths inside readableDir only", () => {
    const opened = new Set<string>();
    recordOpenedFile("/snap", "src/app.ts", opened);
    recordOpenedFile("/snap", "/snap/src/lib/util.ts", opened);
    recordOpenedFile("/snap", "/base/src/app.ts", opened);
    recordOpenedFile("/snap", "../outside.ts", opened);
    recordOpenedFile("/snap", ".", opened);
    expect([...opened].sort()).toEqual(["src/app.ts", "src/lib/util.ts"]);
    expect(isInsideDir("/snap", "/snap/src/app.ts")).toBe(true);
    expect(isInsideDir("/snap", "/base/src/app.ts")).toBe(false);
  });

  test("extractReadPaths pulls file_path only from Read tool_use blocks", () => {
    expect(
      extractReadPaths([
        { type: "text", text: "reading" },
        { type: "tool_use", name: "Grep", input: { path: "src" } },
        { type: "tool_use", name: "Read", input: { file_path: "src/a.ts" } },
        { type: "tool_use", name: "Read", input: { file_path: "/snap/src/b.ts" } },
        { type: "tool_use", name: "Read", input: {} },
      ]),
    ).toEqual(["src/a.ts", "/snap/src/b.ts"]);
    expect(extractReadPaths(null)).toEqual([]);
  });
});

describe("twoTurnPrompt", () => {
  test("yields the first message, then the follow-up when resolved", async () => {
    const gate = Promise.withResolvers<string | undefined>();
    const stream = twoTurnPrompt("pass 1", gate.promise, new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect((first.value as SDKUserMessage).message.content).toBe("pass 1");

    gate.resolve("pass 2");
    const second = await iterator.next();
    expect(second.done).toBe(false);
    expect((second.value as SDKUserMessage).message.content).toBe("pass 2");

    const end = await iterator.next();
    expect(end.done).toBe(true);
  });

  test("ends after one message when follow-up resolves to undefined", async () => {
    const stream = twoTurnPrompt("pass 1", Promise.resolve(undefined), new AbortController().signal);
    const messages: SDKUserMessage[] = [];
    for await (const msg of stream) messages.push(msg);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message.content).toBe("pass 1");
  });
});

describe("runSession followUp", () => {
  test("tracks Read tool calls and sends a cached second turn when followUp returns a prompt", async () => {
    const receivedPrompts: string[] = [];
    let observedOpened: string[] = [];
    let endedStats: SessionStats | undefined;
    let queriedModel: string | undefined;

    const fakeQuery = ((params: { prompt: string | AsyncIterable<SDKUserMessage>; options: { model: string } }) => {
      queriedModel = params.options.model;
      async function* messages(): AsyncGenerator<SDKMessage> {
        const iterable = params.prompt as AsyncIterable<SDKUserMessage>;
        const iterator = iterable[Symbol.asyncIterator]();
        const first = await iterator.next();
        receivedPrompts.push(String(first.value.message.content));
        yield assistantRead("src/opened.ts");
        yield assistantRead("/base/src/ignored.ts");
        yield resultMessage({ structured_output: { items: ["one"] }, num_turns: 3, total_cost_usd: 0.4, duration_ms: 100 });

        const second = await iterator.next();
        expect(second.done).toBe(false);
        receivedPrompts.push(String(second.value.message.content));
        yield assistantRead("/snap/src/missed.ts");
        yield resultMessage({ structured_output: { items: ["two"] }, num_turns: 2, total_cost_usd: 0.65, duration_ms: 60 });
      }
      return messages() as unknown as Query;
    }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;

    const res = await runSession(
      {
        name: "correctness",
        systemPrompt: "sys",
        prompt: "first prompt",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 5000 },
        readableDir: "/snap",
        alsoReadable: ["/base"],
        profile: { model: "opus", exactModel: "claude-opus-9", onSessionEnd: (stats) => { endedStats = stats; } },
        followUp: (output, { openedFiles }) => {
          observedOpened = [...openedFiles];
          return output.items.length === 1 ? "second look prompt" : undefined;
        },
      },
      fakeQuery,
    );

    expect(queriedModel).toBe("claude-opus-9");
    expect(endedStats).toMatchObject({ provider: "claude", model: "claude-opus-9" });
    expect(observedOpened).toEqual(["src/opened.ts"]);
    expect(receivedPrompts).toEqual(["first prompt", "second look prompt"]);
    expect(res).toEqual({ output: { items: ["one"] }, followUpOutput: { items: ["two"] }, costUsd: 0.65, durationMs: 160 });
    expect(endedStats?.usage).toEqual({ turns: 5, costUsd: 0.65, modelUsage: {} });
    expect(endedStats?.error).toBeUndefined();
  });

  test("ends cleanly after pass 1 when followUp returns undefined", async () => {
    const receivedPrompts: string[] = [];
    const fakeQuery = ((params: { prompt: string | AsyncIterable<SDKUserMessage> }) => {
      async function* messages(): AsyncGenerator<SDKMessage> {
        const iterable = params.prompt as AsyncIterable<SDKUserMessage>;
        const iterator = iterable[Symbol.asyncIterator]();
        const first = await iterator.next();
        receivedPrompts.push(String(first.value.message.content));
        yield resultMessage({ structured_output: { items: ["one"] }, num_turns: 2, total_cost_usd: 0.3, duration_ms: 50 });
        const second = await iterator.next();
        expect(second.done).toBe(true);
      }
      return messages() as unknown as Query;
    }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;

    const res = await runSession(
      {
        name: "correctness",
        systemPrompt: "sys",
        prompt: "first prompt",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 5000 },
        readableDir: "/snap",
        followUp: () => undefined,
      },
      fakeQuery,
    );

    expect(receivedPrompts).toEqual(["first prompt"]);
    expect(res).toEqual({ output: { items: ["one"] }, costUsd: 0.3, durationMs: 50 });
  });

  test("keeps pass 1 output when pass 2 fails or hits max turns", async () => {
    const fakeQuery = ((params: { prompt: string | AsyncIterable<SDKUserMessage> }) => {
      async function* messages(): AsyncGenerator<SDKMessage> {
        const iterable = params.prompt as AsyncIterable<SDKUserMessage>;
        const iterator = iterable[Symbol.asyncIterator]();
        await iterator.next();
        yield resultMessage({ structured_output: { items: ["pass-1"] }, num_turns: 4, total_cost_usd: 0.5, duration_ms: 100 });
        await iterator.next();
        yield resultMessage({ subtype: "error_max_turns", is_error: true, num_turns: 10, total_cost_usd: 1.2, duration_ms: 200 });
      }
      return messages() as unknown as Query;
    }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;

    const res = await runSession(
      {
        name: "correctness",
        systemPrompt: "sys",
        prompt: "first prompt",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 5000 },
        readableDir: "/snap",
        followUp: () => "second look",
      },
      fakeQuery,
    );

    expect(res).toEqual({ output: { items: ["pass-1"] }, costUsd: 1.2, durationMs: 300 });
  });
});

describe("Claude model list", () => {
  const models: ModelInfo[] = [
    { value: "opus", resolvedModel: "claude-opus-9", displayName: "", description: "" },
    { value: "sonnet", displayName: "", description: "" },
    {
      value: "haiku",
      resolvedModel: "claude-haiku-9",
      displayName: "",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
    },
  ];

  test("exactClaudeModel maps a shorthand and leaves full IDs alone", () => {
    expect(exactClaudeModel(models, "opus")).toBe("claude-opus-9");
    expect(exactClaudeModel(models, "claude-opus-5-5")).toBeUndefined();
    expect(exactClaudeModel(models, "gpt-6.3-astra")).toBeUndefined();
  });

  test("exactClaudeModel rejects a shorthand with no row or no version", () => {
    expect(() => exactClaudeModel(models, "fable")).toThrow('which version "fable" is. Update Claude Code');
    expect(() => exactClaudeModel(models, "sonnet")).toThrow('which version "sonnet" is. Update Claude Code');
  });

  test("lowestEffort reads the first supported level, or null without effort support", () => {
    expect(lowestEffort(models, "haiku")).toBe("low");
    expect(lowestEffort(models, "opus")).toBeNull();
  });
});

describe("runSession provider dispatch", () => {
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => spy?.mockRestore());

  test("routes codex models through codexProvider", async () => {
    spy = spyOn(codexProvider, "runSession").mockResolvedValue({
      output: { items: ["from-codex"] },
      costUsd: 0,
      durationMs: 12,
    });
    const res = await runSession({
      name: "astra:correctness",
      systemPrompt: "sys",
      prompt: "prompt",
      schema: OutputSchema,
      effort: "medium",
      limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 5000 },
      profile: { model: "gpt-6.3-astra" },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.output).toEqual({ items: ["from-codex"] });
  });

  test("routes antigravity models through antigravityProvider", async () => {
    spy = spyOn(antigravityProvider, "runSession").mockResolvedValue({
      output: { items: ["from-antigravity"] },
      costUsd: 0,
      durationMs: 15,
    });
    const res = await runSession({
      name: "neon:correctness",
      systemPrompt: "sys",
      prompt: "prompt",
      schema: OutputSchema,
      effort: "medium",
      limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 5000 },
      profile: { model: "gemini-4-neon" },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.output).toEqual({ items: ["from-antigravity"] });
  });
});
