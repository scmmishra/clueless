import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { outputSchema, type SessionStats } from "../src/agent.ts";
import {
  exactCodexModel,
  listCodexModels,
  parseCodexJsonl,
  recordCodexOpenedFiles,
  runCodexSession,
  stripNullFields,
  toStrictOpenAISchema,
  type CodexExecParams,
} from "../src/providers/codex.ts";
import {
  DedupeOutputSchema,
  ReviewerOutputSchema,
  ReviewPlanModelSchema,
  SynthesisOutputSchema,
  VerifierOutputSchema,
} from "../src/schema.ts";

function assertStrictSchema(node: unknown, path = "$"): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertStrictSchema(item, `${path}[${index}]`));
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.properties && typeof obj.properties === "object") {
    expect(obj.additionalProperties, `${path}.additionalProperties`).toBe(false);
    const keys = Object.keys(obj.properties as Record<string, unknown>).sort();
    expect(Array.isArray(obj.required), `${path}.required`).toBe(true);
    expect([...(obj.required as string[])].sort(), `${path}.required keys`).toEqual(keys);
    for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertStrictSchema(value, `${path}.${key}`);
    }
  }
  if (obj.items !== undefined) assertStrictSchema(obj.items, `${path}.items`);
  if (Array.isArray(obj.anyOf)) obj.anyOf.forEach((entry, index) => assertStrictSchema(entry, `${path}.anyOf[${index}]`));
  if (Array.isArray(obj.oneOf)) obj.oneOf.forEach((entry, index) => assertStrictSchema(entry, `${path}.oneOf[${index}]`));
}

describe("toStrictOpenAISchema and stripNullFields", () => {
  test("converts every Clueless output schema into strict OpenAI JSON Schema", () => {
    for (const schema of [
      ReviewerOutputSchema,
      ReviewPlanModelSchema,
      DedupeOutputSchema,
      VerifierOutputSchema,
      SynthesisOutputSchema,
    ]) {
      const strict = toStrictOpenAISchema(outputSchema(schema));
      assertStrictSchema(strict);
    }

    const strictVerify = toStrictOpenAISchema(outputSchema(VerifierOutputSchema)) as {
      properties: { verdicts: { items: { properties: Record<string, { anyOf?: unknown[] }> } } };
    };
    const itemProps = strictVerify.properties.verdicts.items.properties;
    expect(itemProps.dropReason?.anyOf).toEqual([{ type: "string", enum: ["disproven", "intentional", "rare_or_guarded", "low_impact_nit", "speculative"] }, { type: "null" }]);
    expect(itemProps.priority?.anyOf).toBeDefined();
    expect(itemProps.candidateId?.anyOf).toBeUndefined();
  });

  test("stripNullFields removes null object fields recursively while preserving primitives and arrays", () => {
    expect(
      stripNullFields({
        verdicts: [
          { candidateId: "g1", verdict: "keep", dropReason: null, priority: "high", verificationNote: "Verified.", cause: null },
        ],
        flag: false,
        count: 0,
        note: null,
      }),
    ).toEqual({
      verdicts: [{ candidateId: "g1", verdict: "keep", priority: "high", verificationNote: "Verified." }],
      flag: false,
      count: 0,
    });
  });
});

describe("parseCodexJsonl", () => {
  test("extracts threadId, commands, finalText, token usage, and errors", () => {
    const jsonl = [
      "non-json warning line",
      JSON.stringify({ type: "thread.started", thread_id: "thread-123" }),
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "/bin/zsh -lc 'cat src/a.ts'" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "reading..." } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: '{"items":[]}' } }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 50, output_tokens: 120 },
      }),
    ].join("\n");
    expect(parseCodexJsonl(jsonl)).toEqual({
      threadId: "thread-123",
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 50,
      outputTokens: 120,
      completedTurns: 1,
      commands: ["/bin/zsh -lc 'cat src/a.ts'"],
      finalText: '{"items":[]}',
    });

    const failed = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-err" }),
      JSON.stringify({ type: "turn.failed", error: { message: "bad schema" } }),
    ].join("\n");
    expect(parseCodexJsonl(failed).error).toBe("bad schema");
  });
});

describe("recordCodexOpenedFiles", () => {
  let root: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "clueless-codex-files-"));
    mkdirSync(join(root, "src"), { recursive: true });
    await Bun.write(join(root, "src/a.ts"), "export const a = 1;\n");
    await Bun.write(join(root, "src/b.ts"), "export const b = 2;\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("records files inside readableDir and ignores flags, directories, and outside paths", () => {
    const opened = new Set<string>();
    recordCodexOpenedFiles(`/bin/zsh -lc 'cat src/a.ts ${join(root, "src/b.ts")} src /etc/passwd'`, root, opened);
    expect([...opened].sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

const SimpleSchema = z.object({
  items: z.array(z.string()),
  note: z.string().optional(),
});

function outputPathFromArgs(args: string[]): string {
  const index = args.indexOf("-o");
  return args[index + 1]!;
}

describe("runCodexSession", () => {
  let snapDir: string;
  beforeAll(async () => {
    snapDir = mkdtempSync(join(tmpdir(), "clueless-codex-snap-"));
    mkdirSync(join(snapDir, "src"), { recursive: true });
    await Bun.write(join(snapDir, "src/app.ts"), "export const x = 1;\n");
  });
  afterAll(() => rmSync(snapDir, { recursive: true, force: true }));

  test("runs pass 1 with read-only sandbox, strips null fields, and reports usage and callbacks", async () => {
    const seenParams: CodexExecParams[] = [];
    let firstReplied = false;
    let recordedStats: SessionStats | undefined;

    const result = await runCodexSession(
      {
        name: "correctness",
        systemPrompt: "sys prompt",
        prompt: "user prompt",
        schema: SimpleSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 30_000 },
        profile: {
          model: "astra",
          exactModel: "gpt-6.3-astra",
          effort: "high",
          onSessionEnd: (stats) => {
            recordedStats = stats;
          },
        },
        readableDir: snapDir,
        onFirstReply: () => {
          firstReplied = true;
        },
      },
      async (params) => {
        seenParams.push(params);
        params.onFirstChunk?.();
        await Bun.write(outputPathFromArgs(params.args), JSON.stringify({ items: ["bug-1"], note: null }));
        return {
          exitCode: 0,
          stderr: "",
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
            JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat src/app.ts" } }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: 20, output_tokens: 80 },
            }),
          ].join("\n"),
        };
      },
      "/usr/local/bin/codex",
    );

    expect(firstReplied).toBe(true);
    expect(result.output).toEqual({ items: ["bug-1"] });
    expect(result.costUsd).toBe(0);
    expect(seenParams[0]?.args).toContain("--sandbox");
    expect(seenParams[0]?.args).toContain("read-only");
    expect(seenParams[0]?.args).toContain("--ephemeral");
    expect(seenParams[0]?.args).toContain("model_reasoning_effort=high");
    expect(seenParams[0]?.prompt).toBe("sys prompt\n\nuser prompt");
    expect(recordedStats).toMatchObject({
      name: "correctness",
      model: "gpt-6.3-astra",
      effort: "high",
      sessionId: "thr-1",
      usage: {
        turns: 2,
        costUsd: 0,
        modelUsage: {
          "gpt-6.3-astra": {
            inputTokens: 300,
            outputTokens: 80,
            cacheReadInputTokens: 200,
            cacheCreationInputTokens: 20,
          },
        },
      },
    });
  });

  test("omits --ephemeral when followUp is provided and resumes the thread for pass 2", async () => {
    const calls: CodexExecParams[] = [];
    let observedOpened: string[] = [];

    const result = await runCodexSession(
      {
        name: "correctness",
        systemPrompt: "sys",
        prompt: "pass 1",
        schema: SimpleSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 30_000 },
        profile: { model: "gpt-6.3-astra" },
        readableDir: snapDir,
        followUp: (_output, { openedFiles }) => {
          observedOpened = [...openedFiles];
          return "pass 2 follow-up";
        },
      },
      async (params) => {
        calls.push(params);
        if (calls.length === 1) {
          await Bun.write(outputPathFromArgs(params.args), JSON.stringify({ items: ["one"], note: null }));
          return {
            exitCode: 0,
            stderr: "",
            stdout: [
              JSON.stringify({ type: "thread.started", thread_id: "thr-resume" }),
              JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat src/app.ts" } }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }),
            ].join("\n"),
          };
        }
        await Bun.write(outputPathFromArgs(params.args), JSON.stringify({ items: ["two"], note: null }));
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, cached_input_tokens: 30, output_tokens: 10 } }),
        };
      },
      "/usr/local/bin/codex",
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).not.toContain("--ephemeral");
    expect(calls[1]?.args).toContain("resume");
    expect(calls[1]?.args).toContain("thr-resume");
    expect(observedOpened).toEqual(["src/app.ts"]);
    expect(result.output).toEqual({ items: ["one"] });
    expect(result.followUpOutput).toEqual({ items: ["two"] });
  });

  test("keeps pass 1 output when pass 2 fails", async () => {
    let call = 0;
    const result = await runCodexSession(
      {
        name: "correctness",
        systemPrompt: "sys",
        prompt: "pass 1",
        schema: SimpleSchema,
        effort: "medium",
        limits: { maxTurns: 10, maxBudgetUsd: 5, timeoutMs: 30_000 },
        profile: { model: "gpt-6.3-astra" },
        readableDir: snapDir,
        followUp: () => "pass 2",
      },
      async (params) => {
        call += 1;
        if (call === 1) {
          await Bun.write(outputPathFromArgs(params.args), JSON.stringify({ items: ["kept"], note: null }));
          return {
            exitCode: 0,
            stderr: "",
            stdout: [
              JSON.stringify({ type: "thread.started", thread_id: "thr-keep" }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } }),
            ].join("\n"),
          };
        }
        return { exitCode: 1, stderr: "boom", stdout: "" };
      },
      "/usr/local/bin/codex",
    );

    expect(result.output).toEqual({ items: ["kept"] });
    expect(result.followUpOutput).toBeUndefined();
  });

  test("reports timeout, missing binary, and invalid schema errors", async () => {
    await expect(
      runCodexSession(
        {
          name: "correctness",
          systemPrompt: "sys",
          prompt: "p",
          schema: SimpleSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 1000 },
          profile: { model: "gpt-6.3-astra" },
        },
        async () => ({ exitCode: 0, stderr: "", stdout: "" }),
        null,
      ),
    ).rejects.toThrow("Codex CLI is not available");

    let statsOnTimeout: SessionStats | undefined;
    await expect(
      runCodexSession(
        {
          name: "correctness",
          systemPrompt: "sys",
          prompt: "p",
          schema: SimpleSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 25 },
          profile: { model: "gpt-6.3-astra", onSessionEnd: (s) => { statsOnTimeout = s; } },
        },
        ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ exitCode: 143, stderr: "", stdout: "" }), { once: true });
          }),
        "/usr/local/bin/codex",
      ),
    ).rejects.toThrow("timed out after 0s");
    expect(statsOnTimeout?.error).toContain("timed out");
    expect(statsOnTimeout?.usage).toBeUndefined();

    await expect(
      runCodexSession(
        {
          name: "correctness",
          systemPrompt: "sys",
          prompt: "p",
          schema: SimpleSchema,
          effort: "medium",
          limits: { maxTurns: 5, maxBudgetUsd: 1, timeoutMs: 5000 },
          profile: { model: "gpt-6.3-astra" },
        },
        async (params) => {
          await Bun.write(outputPathFromArgs(params.args), JSON.stringify({ items: "wrong-type" }));
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
          };
        },
        "/usr/local/bin/codex",
      ),
    ).rejects.toThrow("output did not match the contract");
  });
});

describe("Codex model list", () => {
  const listed = (...slugs: string[]) => slugs.map((slug) => ({ slug, visibility: "list" }));
  const noWarning = (message: string) => {
    throw new Error(message);
  };

  test("exactCodexModel picks the newest listed version of the shorthand", () => {
    const models = [
      ...listed("gpt-6.9-astra", "gpt-6.10-astra", "gpt-6-astra", "gpt-7-sol", "gpt-8-astra-mini"),
      { slug: "gpt-9-astra", visibility: "hide" },
    ];
    expect(exactCodexModel(models, "astra", noWarning)).toBe("gpt-6.10-astra");
    expect(exactCodexModel(listed("gpt-6.3-luna", "gpt-7-luna"), "luna", noWarning)).toBe("gpt-7-luna");
  });

  test("exactCodexModel leaves full IDs and other providers' shorthands alone", () => {
    expect(exactCodexModel([], "gpt-5.4", noWarning)).toBeUndefined();
    expect(exactCodexModel([], "opus", noWarning)).toBeUndefined();
  });

  test("listCodexModels reads the catalog and rejects a failed or changed command", async () => {
    const run = (stdout: string, exitCode = 0) =>
      listCodexModels(async () => ({ stdout, stderr: "no such command", exitCode }), "codex");
    expect(await run(JSON.stringify({ models: [{ slug: "gpt-7-sol", visibility: "list", priority: 1 }] }))).toEqual(
      listed("gpt-7-sol"),
    );
    await expect(run("", 2)).rejects.toThrow("no such command");
    await expect(run(JSON.stringify({ items: [] }))).rejects.toThrow();
  });
});
