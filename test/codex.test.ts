import { describe, expect, test } from "bun:test";
import { countCodexTokens, dropNulls, isCodexModel, readEvent, strictSchema, type CodexEvents } from "../src/codex.ts";

describe("isCodexModel", () => {
  test("matches Codex model IDs and not Claude ones", () => {
    expect(isCodexModel("gpt-test-codex")).toBe(true);
    expect(isCodexModel("codex-test")).toBe(true);
    expect(isCodexModel("claude-opus-5-5")).toBe(false);
    expect(isCodexModel("gpt")).toBe(false);
  });
});

describe("strictSchema", () => {
  test("makes optional properties required and nullable, and drops bounds", () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        cause: { type: "string", minLength: 1 },
        lines: { type: "array", items: { type: "integer", exclusiveMinimum: 0 }, minItems: 1 },
      },
      required: ["name", "lines"],
      additionalProperties: false,
    };
    expect(strictSchema(schema)).toEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        cause: { anyOf: [{ type: "string" }, { type: "null" }] },
        lines: { type: "array", items: { type: "integer" } },
      },
      required: ["name", "cause", "lines"],
      additionalProperties: false,
    });
  });
});

describe("dropNulls", () => {
  test("removes null properties at any depth and keeps other values", () => {
    expect(dropNulls({ a: null, b: [{ c: null, d: 0 }], e: false })).toEqual({ b: [{ d: 0 }], e: false });
  });
});

describe("readEvent", () => {
  const read = (lines: unknown[]) => {
    const events: CodexEvents = { turns: 0 };
    const replies = lines.map((line) => readEvent(events, typeof line === "string" ? line : JSON.stringify(line)).replied);
    return { events, replies };
  };

  test("collects the thread, final message, usage and turns", () => {
    const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 5 };
    const { events, replies } = read([
      { type: "thread.started", thread_id: "thread-1" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "item_0", type: "command_execution", command: "rg foo" } },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: '{"findings":[]}' } },
      { type: "turn.completed", usage },
    ]);
    expect(events).toEqual({ threadId: "thread-1", finalMessage: '{"findings":[]}', usage, turns: 2 });
    expect(replies).toEqual([false, false, true, true, false]);
  });

  test("keeps reconnect errors as notes and records a failed turn", () => {
    const { events } = read([
      { type: "error", message: "Reconnecting... 2/5" },
      { type: "item.completed", item: { id: "item_0", type: "error", message: "Falling back to HTTPS" } },
      "not json",
      { type: "turn.failed", error: { message: "usage limit reached" } },
    ]);
    expect(events).toEqual({ turns: 0, lastError: "Reconnecting... 2/5", failure: "usage limit reached" });
  });
});

describe("countCodexTokens", () => {
  test("leaves out cached input", () => {
    expect(countCodexTokens({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 })).toBe(70);
  });
});

describe("runCodexSession", () => {
  test("sends the prompt on stdin, isolates the session and parses the final message", async () => {
    const { mkdtemp, readFile, chmod } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { z } = await import("zod");
    const { runCodexSession } = await import("../src/codex.ts");
    const dir = await mkdtemp(join(tmpdir(), "fake-codex-"));
    const fake = join(dir, "codex");
    await Bun.write(
      fake,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > ${join(dir, "args")}`,
        `cat > ${join(dir, "stdin")}`,
        `echo '{"type":"thread.started","thread_id":"thread-1"}'`,
        `echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{\\"name\\":\\"x\\",\\"cause\\":null}"}}'`,
        `echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":5}}'`,
      ].join("\n"),
    );
    await chmod(fake, 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    const stats: unknown[] = [];
    try {
      const result = await runCodexSession(
        {
          name: "contracts",
          systemPrompt: "You review code.",
          prompt: "Review the change.",
          schema: z.object({ name: z.string(), cause: z.string().optional() }),
          effort: "medium",
          limits: { maxTurns: 1, maxBudgetUsd: 1, timeoutMs: 10_000 },
        },
        { model: "gpt-test-codex", onSessionEnd: (entry) => stats.push(entry) },
        "high",
      );
      expect(result.output).toEqual({ name: "x" });
      const args = (await readFile(join(dir, "args"), "utf8")).split("\n");
      expect(args).toContain("--ignore-user-config");
      expect(args).toContain("--ephemeral");
      expect(args).toContain('model_reasoning_effort="high"');
      expect(await readFile(join(dir, "stdin"), "utf8")).toBe(
        "<instructions>\nYou review code.\n</instructions>\n\nReview the change.",
      );
      expect(stats).toEqual([
        expect.objectContaining({
          name: "contracts",
          sessionId: "thread-1",
          usage: expect.objectContaining({ turns: 1, tokens: 15 }),
        }),
      ]);
    } finally {
      process.env.PATH = path;
    }
  });
});
