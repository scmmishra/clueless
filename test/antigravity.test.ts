import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { SessionStats } from "../src/agent.ts";
import {
  antigravityLoggedIn,
  evaluatePermissionRequest,
  extractJsonCandidate,
  recordAcpOpenedFiles,
  resolveThoughtLevel,
  runAntigravitySession,
  type AcpConfigOption,
  type AcpSpawnFn,
  type AcpTransport,
} from "../src/providers/antigravity.ts";

const OutputSchema = z.object({
  items: z.array(z.string()),
  note: z.string().optional(),
});

const NEON_CONFIG_OPTIONS: AcpConfigOption[] = [
  {
    id: "model",
    category: "model",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
];

const CARBON_CONFIG_OPTIONS: AcpConfigOption[] = [
  {
    id: "thought_level",
    category: "thought_level",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

type MockApi = {
  push: (msg: Record<string, unknown>) => void;
  close: (code?: number, stderr?: string) => void;
};

function createMockSpawn(
  onMessage: (msg: Record<string, unknown>, api: MockApi) => void | Promise<void>,
): { spawnFn: AcpSpawnFn; calls: { args: string[]; cwd: string }[]; sent: Record<string, unknown>[] } {
  const calls: { args: string[]; cwd: string }[] = [];
  const sent: Record<string, unknown>[] = [];

  const spawnFn: AcpSpawnFn = ({ args, cwd, signal }) => {
    calls.push({ args, cwd });
    const queue: (string | null)[] = [];
    const waiters: (() => void)[] = [];
    let closed = false;
    let stderrValue = "";
    const exitedGate = Promise.withResolvers<number>();

    const wake = () => {
      while (waiters.length > 0) waiters.shift()!();
    };

    const api: MockApi = {
      push: (msg) => {
        if (closed) return;
        queue.push(JSON.stringify(msg));
        wake();
      },
      close: (code = 0, stderr = "") => {
        if (closed) return;
        closed = true;
        if (stderr) stderrValue = stderr;
        queue.push(null);
        exitedGate.resolve(code);
        wake();
      },
    };

    signal.addEventListener("abort", () => api.close(143), { once: true });

    const transport: AcpTransport = {
      write: (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        sent.push(msg);
        queueMicrotask(() => {
          void onMessage(msg, api);
        });
      },
      lines: {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (queue.length === 0) {
              await new Promise<void>((resolve) => waiters.push(resolve));
            }
            const next = queue.shift();
            if (next === null || next === undefined) break;
            yield next;
          }
        },
      },
      stderrText: async () => stderrValue,
      kill: () => api.close(0),
      exited: exitedGate.promise,
    };
    return transport;
  };

  return { spawnFn, calls, sent };
}

describe("resolveThoughtLevel", () => {
  test("returns exact matches and clamps downward to available thought levels", () => {
    expect(resolveThoughtLevel("high", NEON_CONFIG_OPTIONS)).toBe("high");
    expect(resolveThoughtLevel("xhigh", NEON_CONFIG_OPTIONS)).toBe("xhigh");
    expect(resolveThoughtLevel("max", NEON_CONFIG_OPTIONS)).toBe("xhigh");
    expect(resolveThoughtLevel("xhigh", CARBON_CONFIG_OPTIONS)).toBe("high");
    expect(resolveThoughtLevel("max", CARBON_CONFIG_OPTIONS)).toBe("high");
    expect(resolveThoughtLevel(undefined, NEON_CONFIG_OPTIONS)).toBeUndefined();
    expect(resolveThoughtLevel("high", [])).toBeUndefined();

    const minMedium: AcpConfigOption[] = [
      { id: "thought_level", options: [{ value: "medium" }, { value: "high" }] },
    ];
    expect(resolveThoughtLevel("low", minMedium)).toBe("medium");
  });
});

describe("extractJsonCandidate", () => {
  test("extracts raw JSON, fenced blocks, trailing prose JSON, and nested braces in strings", () => {
    expect(extractJsonCandidate('  {"items": ["a"]}  ')).toBe('{"items": ["a"]}');
    expect(extractJsonCandidate('Here you go:\n```json\n{"items": ["fenced"]}\n```\nDone.')).toBe('{"items": ["fenced"]}');
    expect(
      extractJsonCandidate('Let me think {not json}. Final output: {"items": ["x"], "note": "keep { and } safe"} end.'),
    ).toBe('{"items": ["x"], "note": "keep { and } safe"}');
    expect(extractJsonCandidate('First {"items": ["old"]} then {"items": ["new"]}')).toBe('{"items": ["new"]}');
  });
});

describe("evaluatePermissionRequest", () => {
  const options = [
    { optionId: "allow-1", kind: "allow_once" },
    { optionId: "deny-1", kind: "reject_once" },
  ];

  test("allows read and search inside readableDir and alsoReadable", () => {
    expect(
      evaluatePermissionRequest(
        {
          toolCall: { kind: "read", locations: [{ path: "/snap/src/app.ts" }], rawInput: { Path: "src/app.ts" } },
          options,
        },
        "/snap",
        ["/base"],
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });

    expect(
      evaluatePermissionRequest(
        {
          toolCall: { kind: "search", rawInput: { SearchPath: "/base/lib" } },
          options,
        },
        "/snap",
        ["/base"],
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
  });

  test("denies edits, commands, outside paths, and requests when readableDir is omitted", () => {
    expect(
      evaluatePermissionRequest({ toolCall: { kind: "edit", locations: [{ path: "/snap/src/app.ts" }] }, options }, "/snap", []),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny-1" } });

    expect(
      evaluatePermissionRequest({ toolCall: { kind: "execute", rawInput: { command: "rm -rf ." } }, options }, "/snap", []),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny-1" } });

    expect(
      evaluatePermissionRequest({ toolCall: { kind: "read", locations: [{ path: "/etc/passwd" }] }, options }, "/snap", ["/base"]),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny-1" } });

    expect(
      evaluatePermissionRequest({ toolCall: { kind: "read", locations: [{ path: "/snap/a.ts" }] }, options }, undefined, []),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny-1" } });
  });
});

describe("recordAcpOpenedFiles", () => {
  test("records snapshot reads and ignores non-read updates or base paths", () => {
    const opened = new Set<string>();
    recordAcpOpenedFiles(
      { sessionUpdate: "tool_call", kind: "read", name: "read_file", locations: [{ path: "/snap/src/a.ts" }] },
      "/snap",
      opened,
    );
    recordAcpOpenedFiles(
      { sessionUpdate: "tool_call", name: "view_file", rawInput: { file_path: "src/b.ts" } },
      "/snap",
      opened,
    );
    recordAcpOpenedFiles(
      { sessionUpdate: "tool_call", kind: "read", locations: [{ path: "/base/src/old.ts" }] },
      "/snap",
      opened,
    );
    recordAcpOpenedFiles(
      { sessionUpdate: "tool_call", kind: "search", locations: [{ path: "/snap/src/c.ts" }] },
      "/snap",
      opened,
    );
    expect([...opened].sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("runAntigravitySession", () => {
  let snapDir: string;
  let baseDir: string;

  beforeAll(async () => {
    snapDir = mkdtempSync(join(tmpdir(), "clueless-agy-snap-"));
    baseDir = mkdtempSync(join(tmpdir(), "clueless-agy-base-"));
    mkdirSync(join(snapDir, "src"), { recursive: true });
    await Bun.write(join(snapDir, "src/app.ts"), "export const x = 1;\n");
  });

  afterAll(() => {
    rmSync(snapDir, { recursive: true, force: true });
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("runs ACP session, enforces read-only permissions, strips thought/commentary chunks, and reports usage", async () => {
    let firstReplyCount = 0;
    let recordedStats: SessionStats | undefined;
    let closedSession = false;

    const { spawnFn, calls, sent } = createMockSpawn((msg, api) => {
      const id = msg.id as number;
      if (msg.method === "initialize") {
        api.push({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        api.push({ jsonrpc: "2.0", id, result: { sessionId: "agy-sess-1", configOptions: NEON_CONFIG_OPTIONS } });
      } else if (msg.method === "session/set_config_option") {
        api.push({ jsonrpc: "2.0", id, result: { configOptions: CARBON_CONFIG_OPTIONS } });
      } else if (msg.method === "session/prompt") {
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-1",
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } },
          },
        });
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-1",
            update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "Let me read the file." } },
          },
        });
        api.push({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: "agy-sess-1",
            toolCall: { kind: "read", locations: [{ path: join(snapDir, "src/app.ts") }] },
            options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "deny-once", kind: "reject_once" }],
          },
        });
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              kind: "read",
              name: "read_file",
              locations: [{ path: join(snapDir, "src/app.ts") }],
            },
          },
        });
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "step-2",
              content: { type: "text", text: '{"items": ["bug-1"], "note": "checked"}' },
            },
          },
        });
        api.push({
          jsonrpc: "2.0",
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 400, cachedWriteTokens: 50, thoughtTokens: 300 },
          },
        });
      } else if (msg.method === "session/close") {
        closedSession = true;
        api.push({ jsonrpc: "2.0", id, result: {} });
      }
    });

    const res = await runAntigravitySession(
      {
        name: "carbon:correctness",
        systemPrompt: "sys prompt",
        prompt: "find bugs",
        schema: OutputSchema,
        effort: "xhigh",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 10_000 },
        profile: {
          model: "gemini-4-carbon",
          onSessionEnd: (stats) => {
            recordedStats = stats;
          },
        },
        readableDir: snapDir,
        alsoReadable: [baseDir],
        onFirstReply: () => {
          firstReplyCount += 1;
        },
      },
      spawnFn,
      "/usr/local/bin/agy",
    );

    expect(firstReplyCount).toBe(1);
    expect(closedSession).toBe(true);
    expect(res.output).toEqual({ items: ["bug-1"], note: "checked" });
    expect(res.costUsd).toBe(0);
    expect(calls[0]?.args).toEqual([
      "/usr/local/bin/agy",
      "acp",
      "--stdio",
      "--sandbox",
      "--disable-telemetry",
      "--include-default-customizations=false",
      "--add-dir",
      baseDir,
    ]);
    const newSessionMsg = sent.find((m) => m.method === "session/new") as {
      params: { _meta: { antigravity: { systemPrompt: { append: string } } } };
    };
    expect(newSessionMsg.params._meta.antigravity.systemPrompt.append).toContain("sys prompt");
    expect(newSessionMsg.params._meta.antigravity.systemPrompt.append).toContain('"properties"');
    const setConfigs = sent.filter((m) => m.method === "session/set_config_option") as {
      params: { configId: string; value: string };
    }[];
    expect(setConfigs.map((c) => [c.params.configId, c.params.value])).toEqual([
      ["model", "gemini-4-carbon"],
      ["thought_level", "high"],
    ]);
    const permReply = sent.find((m) => m.id === 9001);
    expect(permReply).toEqual({ jsonrpc: "2.0", id: 9001, result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    expect(recordedStats).toMatchObject({
      name: "carbon:correctness",
      model: "gemini-4-carbon",
      effort: "high",
      sessionId: "agy-sess-1",
      usage: {
        turns: 2,
        costUsd: 0,
        modelUsage: {
          "gemini-4-carbon": {
            inputTokens: 1200,
            outputTokens: 380,
            cacheReadInputTokens: 400,
            cacheCreationInputTokens: 50,
          },
        },
      },
    });
  });

  test("triggers one self-repair turn when turn 1 fails schema validation", async () => {
    let promptCalls = 0;
    const { spawnFn } = createMockSpawn((msg, api) => {
      const id = msg.id as number;
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id, result: {} });
      else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id, result: { sessionId: "agy-repair", configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/set_config_option") api.push({ jsonrpc: "2.0", id, result: { configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/prompt") {
        promptCalls += 1;
        const text = promptCalls === 1 ? "not valid json" : '{"items": ["fixed"]}';
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
        });
        api.push({ jsonrpc: "2.0", id, result: { usage: { inputTokens: 100, outputTokens: 20 } } });
      } else if (msg.method === "session/close") {
        api.push({ jsonrpc: "2.0", id, result: {} });
      }
    });

    const res = await runAntigravitySession(
      {
        name: "neon:correctness",
        systemPrompt: "sys",
        prompt: "go",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 10_000 },
        profile: { model: "gemini-4-neon" },
      },
      spawnFn,
      "/usr/local/bin/agy",
    );

    expect(promptCalls).toBe(2);
    expect(res.output).toEqual({ items: ["fixed"] });
  });

  test("runs followUp on the same sessionId and keeps pass 1 when pass 2 fails", async () => {
    let observedOpened: string[] = [];
    let promptCalls = 0;
    const { spawnFn } = createMockSpawn((msg, api) => {
      const id = msg.id as number;
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id, result: {} });
      else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id, result: { sessionId: "agy-fu", configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/set_config_option") api.push({ jsonrpc: "2.0", id, result: { configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          api.push({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-a", kind: "read", locations: [{ path: join(snapDir, "src/app.ts") }] } },
          });
          api.push({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"items": ["pass-1"]}' } } },
          });
          api.push({ jsonrpc: "2.0", id, result: {} });
        } else {
          api.push({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"items": ["pass-2"]}' } } },
          });
          api.push({ jsonrpc: "2.0", id, result: {} });
        }
      } else if (msg.method === "session/close") {
        api.push({ jsonrpc: "2.0", id, result: {} });
      }
    });

    const res = await runAntigravitySession(
      {
        name: "neon:correctness",
        systemPrompt: "sys",
        prompt: "pass 1",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 10_000 },
        profile: { model: "gemini-4-neon" },
        readableDir: snapDir,
        followUp: (_output, { openedFiles }) => {
          observedOpened = [...openedFiles];
          return "second look";
        },
      },
      spawnFn,
      "/usr/local/bin/agy",
    );

    expect(observedOpened).toEqual(["src/app.ts"]);
    expect(res.output).toEqual({ items: ["pass-1"] });
    expect(res.followUpOutput).toEqual({ items: ["pass-2"] });

    let failCall = 0;
    const { spawnFn: failSecondSpawn } = createMockSpawn((msg, api) => {
      const id = msg.id as number;
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id, result: {} });
      else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id, result: { sessionId: "agy-fu2", configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/set_config_option") api.push({ jsonrpc: "2.0", id, result: { configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/prompt") {
        failCall += 1;
        if (failCall === 1) {
          api.push({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"items": ["kept"]}' } } },
          });
          api.push({ jsonrpc: "2.0", id, result: {} });
        } else {
          api.push({ jsonrpc: "2.0", id, error: { code: -32000, message: "follow-up failed" } });
        }
      } else if (msg.method === "session/close") {
        api.push({ jsonrpc: "2.0", id, result: {} });
      }
    });

    const keptRes = await runAntigravitySession(
      {
        name: "neon:correctness",
        systemPrompt: "sys",
        prompt: "pass 1",
        schema: OutputSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 10_000 },
        profile: { model: "gemini-4-neon" },
        followUp: () => "pass 2",
      },
      failSecondSpawn,
      "/usr/local/bin/agy",
    );
    expect(keptRes.output).toEqual({ items: ["kept"] });
    expect(keptRes.followUpOutput).toBeUndefined();
  });

  test("reports missing binary, timeout, unexpected exit, and persistent schema mismatch", async () => {
    const { spawnFn: unusedSpawn } = createMockSpawn(() => {});
    await expect(
      runAntigravitySession(
        {
          name: "neon",
          systemPrompt: "sys",
          prompt: "go",
          schema: OutputSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 1000 },
          profile: { model: "gemini-4-neon" },
        },
        unusedSpawn,
        null,
      ),
    ).rejects.toThrow("Antigravity CLI is not available");

    let timeoutStats: SessionStats | undefined;
    const { spawnFn: hangSpawn } = createMockSpawn((msg, api) => {
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id: msg.id, result: {} });
    });
    await expect(
      runAntigravitySession(
        {
          name: "neon",
          systemPrompt: "sys",
          prompt: "go",
          schema: OutputSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 25 },
          profile: { model: "gemini-4-neon", onSessionEnd: (s) => { timeoutStats = s; } },
        },
        hangSpawn,
        "/usr/local/bin/agy",
      ),
    ).rejects.toThrow("timed out after 0s");
    expect(timeoutStats?.error).toContain("timed out");

    const { spawnFn: crashSpawn } = createMockSpawn((msg, api) => {
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/new") api.close(1, "fatal language server crash");
    });
    await expect(
      runAntigravitySession(
        {
          name: "neon",
          systemPrompt: "sys",
          prompt: "go",
          schema: OutputSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 5000 },
          profile: { model: "gemini-4-neon" },
        },
        crashSpawn,
        "/usr/local/bin/agy",
      ),
    ).rejects.toThrow("fatal language server crash");

    const { spawnFn: badSchemaSpawn } = createMockSpawn((msg, api) => {
      const id = msg.id as number;
      if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id, result: {} });
      else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id, result: { sessionId: "agy-bad", configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/set_config_option") api.push({ jsonrpc: "2.0", id, result: { configOptions: NEON_CONFIG_OPTIONS } });
      else if (msg.method === "session/prompt") {
        api.push({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"items": "wrong-type"}' } } },
        });
        api.push({ jsonrpc: "2.0", id, result: {} });
      } else if (msg.method === "session/close") {
        api.push({ jsonrpc: "2.0", id, result: {} });
      }
    });
    await expect(
      runAntigravitySession(
        {
          name: "neon",
          systemPrompt: "sys",
          prompt: "go",
          schema: OutputSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 5000 },
          profile: { model: "gemini-4-neon" },
        },
        badSchemaSpawn,
        "/usr/local/bin/agy",
      ),
    ).rejects.toThrow("output did not match the contract");
  });
});

describe("antigravityLoggedIn", () => {
  test("returns true on successful session/new and false on error or missing binary", async () => {
    const savedKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const { spawnFn: okSpawn } = createMockSpawn((msg, api) => {
        if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id: msg.id, result: {} });
        else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "login-ok" } });
        else if (msg.method === "session/close") api.push({ jsonrpc: "2.0", id: msg.id, result: {} });
      });
      expect(await antigravityLoggedIn("/usr/local/bin/agy", okSpawn)).toBe(true);

      const { spawnFn: errSpawn } = createMockSpawn((msg, api) => {
        if (msg.method === "initialize") api.push({ jsonrpc: "2.0", id: msg.id, result: {} });
        else if (msg.method === "session/new") api.push({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not authenticated" } });
      });
      expect(await antigravityLoggedIn("/usr/local/bin/agy", errSpawn)).toBe(false);
      expect(await antigravityLoggedIn(null, okSpawn)).toBe(false);
    } finally {
      if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey;
      else delete process.env.GEMINI_API_KEY;
    }
  });
});
