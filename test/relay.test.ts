import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agent from "../src/agent.ts";
import type { LensResult } from "../src/pipeline/lenses.ts";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import {
  buildRelayTasks,
  pass1FindingsForSlice,
  pass1LedgerForSlice,
  quietFilesForSlice,
  RELAY_REVIEWER_ID,
  relayRequest,
  runRelay,
  type RelayTask,
} from "../src/pipeline/relay.ts";
import { loadRelayPrompt } from "../src/prompts.ts";
import type { Finding, ReviewerFinding, ReviewPlan, Slice } from "../src/schema.ts";

function makeSlice(id: string, files: string[], contextFiles: string[] = []): Slice {
  return { id, name: `${id} name`, summary: `The ${id} slice.`, files, contextFiles };
}

function makePlan(slices: Slice[]): ReviewPlan {
  return {
    outcome: "Works.",
    requirements: [],
    authorDesign: [],
    constraints: [],
    slices,
    nonProductionFiles: [],
    crossSliceNotes: [],
    userSupplied: false,
  };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "correctness-1",
    reviewerId: "correctness",
    level: "code",
    file: "src/a.ts",
    lines: { start: 1, end: 5 },
    challengedDecision: "Skips a lock.",
    evidence: "src/a.ts:1-5",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "Lost update.",
    alternative: "Lock row.",
    tradeoff: "Contention.",
    ...overrides,
  };
}

function makeReviewerFinding(overrides: Partial<ReviewerFinding> = {}): ReviewerFinding {
  return {
    level: "code",
    file: "src/a.ts",
    lines: { start: 1, end: 2 },
    challengedDecision: "Adds a race.",
    evidence: "src/a.ts:1-2",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "Stale state.",
    alternative: "Lock.",
    tradeoff: "None.",
    ...overrides,
  };
}

let folder: string;
let prepared: PreparedReview;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-relay-test-"));
  await Bun.write(join(folder, "src/a.ts"), "export const a = 1;\nexport const b = 2;\n");
  prepared = {
    repoPath: folder,
    refs: { currentBranch: "feature", currentCommit: "abc", baseBranch: "main", baseCommit: "def", mergeBase: "def" },
    snapshot: { dir: folder, commit: "abc", excludedPaths: [] },
    baseSnapshot: { dir: join(folder, "base"), commit: "def", excludedPaths: [] },
    changedFiles: [
      { status: "modified", path: "src/a.ts" },
      { status: "deleted", path: "src/gone.ts" },
    ],
    excludedChangedFiles: [],
    commits: [{ subject: "Update" }],
    dependencyDirs: [],
  } as unknown as PreparedReview;
});

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("buildRelayTasks", () => {
  test("handles empty, single-slice, and multi-slice plans", () => {
    expect(buildRelayTasks(makePlan([]))).toEqual([]);
    const single = buildRelayTasks(makePlan([makeSlice("all", ["src/a.ts"])]));
    expect(single.map(({ id, label, group, diffPath }) => ({ id, label, group, diffPath }))).toEqual([
      { id: "relay", label: "relay", group: "Slice", diffPath: undefined },
    ]);

    const s1 = makeSlice("billing", ["billing.ts"]);
    const s2 = makeSlice("api", ["api.ts"]);
    const sliceDiffs = new Map([
      ["billing", ".clueless/slices/billing.diff"],
      ["api", ".clueless/slices/api.diff"],
    ]);
    expect(
      buildRelayTasks(makePlan([s1, s2]), { sliceDiffs }).map(({ id, label, group, diffPath }) => ({
        id,
        label,
        group,
        diffPath,
      })),
    ).toEqual([
      { id: "slice:billing:relay", label: "relay", group: "billing name", diffPath: ".clueless/slices/billing.diff" },
      { id: "slice:api:relay", label: "relay", group: "api name", diffPath: ".clueless/slices/api.diff" },
    ]);
  });
});

describe("quietFilesForSlice, pass1FindingsForSlice, pass1LedgerForSlice", () => {
  const billing = makeSlice("billing", ["src/a.ts", "src/quiet.ts", "src/gone.ts"]);
  const api = makeSlice("api", ["src/api.ts"]);

  const pass1Results: LensResult[] = [
    {
      taskId: "slice:billing:correctness",
      reviewerId: "correctness",
      sliceId: "billing",
      status: "completed",
      findings: [makeFinding({ id: "b-1", file: "src/a.ts" })],
      assumedSafe: [{ area: "locks", location: "src/a.ts:1-2", claim: "Safe.", whyAssumedSafe: "Atomic." }],
    },
    {
      taskId: "slice:api:contracts",
      reviewerId: "contracts",
      sliceId: "api",
      status: "completed",
      findings: [makeFinding({ id: "api-1", reviewerId: "contracts", file: "src/api.ts" })],
      assumedSafe: [{ area: "api", location: "src/api.ts:1", claim: "Checked.", whyAssumedSafe: "Guard." }],
    },
    {
      taskId: "structure",
      reviewerId: "structure",
      status: "completed",
      findings: [
        makeFinding({ id: "s-1", reviewerId: "structure", file: "src/quiet.ts" }),
        makeFinding({ id: "s-2", reviewerId: "structure", file: "src/api.ts" }),
      ],
    },
  ];

  test("filters pass 1 findings and ledger entries by slice, including overlapping branch findings", () => {
    const billingFindings = pass1FindingsForSlice(billing, pass1Results);
    expect(billingFindings.map((f) => f.id)).toEqual(["b-1", "s-1"]);
    expect(pass1FindingsForSlice(api, pass1Results).map((f) => f.id)).toEqual(["api-1", "s-2"]);
    expect(pass1LedgerForSlice(billing, pass1Results).map((e) => e.location)).toEqual(["src/a.ts:1-2"]);
  });

  test("computes quiet files excluding cited and deleted files", () => {
    expect(quietFilesForSlice(billing, [makeFinding({ file: "src/a.ts" })], new Set(["src/gone.ts"]))).toEqual([
      "src/quiet.ts",
    ]);
    expect(quietFilesForSlice(billing, [makeFinding({ file: "src/a.ts" }), makeFinding({ file: "src/quiet.ts" })], new Set(["src/gone.ts"]))).toEqual([]);
  });
});

describe("relayRequest", () => {
  test("includes relay prompt, quiet files, pass 1 summaries, ledger entries, and no semicolons", () => {
    const [task] = buildRelayTasks(makePlan([makeSlice("billing", ["src/a.ts", "src/b.ts"], ["test/a.test.ts"]), makeSlice("api", ["src/c.ts"])]), {
      sliceDiffs: new Map([["billing", ".clueless/slices/billing.diff"]]),
    });
    const text = relayRequest(task!, {
      quietFiles: ["src/b.ts"],
      pass1Findings: [makeFinding({ file: "src/a.ts", lines: { start: 3, end: 8 }, challengedDecision: "Skips validation." })],
      assumedSafe: [
        {
          taskId: "slice:billing:correctness",
          reviewerId: "correctness",
          sliceId: "billing",
          area: "concurrency",
          location: "src/a.ts:10-15",
          claim: "No lost updates.",
          whyAssumedSafe: "Uses row lock.",
        },
      ],
    });
    expect(text.startsWith(loadRelayPrompt().trimEnd())).toBe(true);
    expect(text).toContain("src/b.ts");
    expect(text).toContain("- [1] src/a.ts:3-8 — Skips validation.");
    expect(text).toContain("- [A1] (concurrency) src/a.ts:10-15");
    expect(text).toContain("  claim: No lost updates.");
    expect(text).toContain("  whyAssumedSafe: Uses row lock.");
    expect(text.replaceAll(/`[^`]*`/g, "")).not.toContain(";");
  });
});

describe("runRelay", () => {
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => spy?.mockRestore());

  test("assigns relay reviewerId, unique ids, locationNote, and isolates task failures", async () => {
    const twoSlices = makePlan([makeSlice("billing", ["src/a.ts"]), makeSlice("api", ["missing.ts"])]);
    const pass1: LensResult[] = [
      {
        taskId: "slice:billing:correctness",
        reviewerId: "correctness",
        sliceId: "billing",
        status: "completed",
        findings: [],
        assumedSafe: [{ area: "state", location: "src/a.ts:1", claim: "Safe.", whyAssumedSafe: "Literal." }],
      },
    ];
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      input.onFirstReply?.();
      if (input.name === "slice:api:relay") throw new Error("codex failed");
      expect(input.extraTools).toBeUndefined();
      return {
        output: { findings: [makeReviewerFinding({ file: "src/a.ts", lines: { start: 1, end: 99 } })] },
        costUsd: 0,
        durationMs: 10,
      };
    }) as unknown as typeof agent.runSession);

    const started: string[] = [];
    const ended: string[] = [];
    const results = await runRelay(prepared, twoSlices, pass1, {
      sharedPrompt: "shared",
      profile: { model: "gpt-6.3-astra" },
      onStart: (task) => started.push(task.id),
      onEnd: (task, res) => ended.push(`${task.id}:${res.status}`),
    });

    expect(started.toSorted()).toEqual(["slice:api:relay", "slice:billing:relay"]);
    expect(ended.toSorted()).toEqual(["slice:api:relay:failed", "slice:billing:relay:completed"]);
    expect(results[0]).toMatchObject({
      taskId: "slice:billing:relay",
      reviewerId: RELAY_REVIEWER_ID,
      sliceId: "billing",
      status: "completed",
    });
    if (results[0]?.status === "completed") {
      expect(results[0].findings[0]?.id).toBe("slice:billing:relay-1");
      expect(results[0].findings[0]?.reviewerId).toBe(RELAY_REVIEWER_ID);
      expect(results[0].findings[0]?.locationNote).toBe("file has 2 lines, so this range may be wrong");
    }
    expect(results[1]).toEqual({
      taskId: "slice:api:relay",
      reviewerId: RELAY_REVIEWER_ID,
      sliceId: "api",
      status: "failed",
      error: "codex failed",
    });
  });

  test("warms first task only when Pass 2 uses Claude without skipWarmup, and skips warmup for Codex", async () => {
    const twoSlices = makePlan([makeSlice("billing", ["src/a.ts"]), makeSlice("api", ["src/b.ts"])]);
    const events: string[] = [];
    const runTask = async (task: RelayTask, session: { onFirstReply?: () => void }): Promise<LensResult> => {
      events.push(`start ${task.id}`);
      await Bun.sleep(10);
      events.push(`reply ${task.id}`);
      session.onFirstReply?.();
      await Bun.sleep(10);
      events.push(`end ${task.id}`);
      return { taskId: task.id, reviewerId: RELAY_REVIEWER_ID, sliceId: task.slice.id, status: "completed", findings: [] };
    };

    await runRelay(prepared, twoSlices, [], {
      sharedPrompt: "shared",
      profile: { model: "claude-opus-5-5" },
      skipWarmup: false,
      runTask,
    });
    expect(events.indexOf("start slice:api:relay")).toBeGreaterThan(events.indexOf("reply slice:billing:relay"));

    events.length = 0;
    await runRelay(prepared, twoSlices, [], {
      sharedPrompt: "shared",
      profile: { model: "gpt-6.3-astra" },
      skipWarmup: false,
      runTask,
    });
    const firstReply = events.indexOf("reply slice:billing:relay");
    expect(events.slice(0, firstReply).filter((e) => e.startsWith("start "))).toHaveLength(2);
  });
});
