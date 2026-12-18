import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agent from "../src/agent.ts";
import { MAX_INLINE_DIFF_CHARS } from "../src/pipeline/context.ts";
import {
  ASTRA_MODEL,
  CARBON_MODEL,
  HYDROGEN_MODEL,
  NEON_MODEL,
  OPUS_MODEL,
  SONNET_MODEL,
} from "../src/models.ts";
import {
  buildReviewerSpecs,
  buildReviewTasks,
  buildSecondLookPrompt,
  collectLensFindings,
  countChangedLinesByFile,
  DEFAULT_LENS_CONCURRENCY,
  FINDER_STANCE,
  LENS_EFFORT,
  LENSES,
  lensRequest,
  RETRY_TASK_PREFIX,
  runLenses,
  SECOND_LOOK_CHANGED_LINES,
  selectLenses,
  sharedV2ReviewPrompt,
  shouldRetryEmptyReview,
  type LensResult,
  type ReviewTask,
} from "../src/pipeline/lenses.ts";
import { DIFF_PATH, type PreparedReview } from "../src/pipeline/prepare.ts";
import { loadBasePrompt, loadReviewerPrompt } from "../src/prompts.ts";
import { ReviewerOutputSchema, type Finding, type ReviewerFinding, type ReviewPlan, type Slice } from "../src/schema.ts";

function slice(id: string, files: string[], contextFiles: string[] = []): Slice {
  return { id, name: `${id} name`, summary: `The ${id} slice.`, files, contextFiles };
}

function plan(slices: Slice[], overrides: Partial<ReviewPlan> = {}): ReviewPlan {
  return {
    outcome: "Customers can pay by card.",
    requirements: [],
    authorDesign: [],
    constraints: [],
    slices,
    nonProductionFiles: [],
    crossSliceNotes: [],
    userSupplied: false,
    ...overrides,
  };
}

function reviewerFinding(overrides: Partial<ReviewerFinding> = {}): ReviewerFinding {
  return {
    level: "code",
    file: "app.ts",
    lines: { start: 1, end: 2 },
    challengedDecision: "Adds a constant.",
    evidence: "app.ts:1",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "Nothing.",
    alternative: "Remove it.",
    tradeoff: "None.",
    ...overrides,
  };
}

let folder: string;
let prepared: PreparedReview;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-lenses-test-"));
  await Bun.write(join(folder, DIFF_PATH), "diff --git a/app.ts b/app.ts\n+const added = 1;\n");
  await Bun.write(join(folder, "app.ts"), "const added = 1;\nconst other = 2;\nconst third = 3;\n");
  prepared = {
    repoPath: folder,
    refs: { currentBranch: "feature", currentCommit: "abc", baseBranch: "main", baseCommit: "def", mergeBase: "def" },
    snapshot: { dir: folder, commit: "abc", excludedPaths: [] },
    baseSnapshot: { dir: join(folder, "base"), commit: "def", excludedPaths: [] },
    changedFiles: [{ status: "modified", path: "app.ts" }],
    excludedChangedFiles: [],
    commits: [{ subject: "Add a constant" }],
    dependencyDirs: [],
  } as unknown as PreparedReview;
});

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("LENSES", () => {
  test("has always-on and conditional slice lenses plus one branch lens, at medium effort", () => {
    expect(LENSES.map((lens) => [lens.id, lens.scope, lens.activation])).toEqual([
      ["correctness", "slice", "always"],
      ["contracts", "slice", "always"],
      ["security", "slice", "conditional"],
      ["concurrency", "slice", "conditional"],
      ["structure", "branch", "always"],
    ]);
    expect(LENS_EFFORT).toBe("medium");
    expect(DEFAULT_LENS_CONCURRENCY).toBe(10);
  });
});

describe("buildReviewerSpecs", () => {
  test("assigns unique short tags across all models", () => {
    const specs = buildReviewerSpecs([
      { model: OPUS_MODEL, effort: "high" },
      { model: ASTRA_MODEL, effort: "medium" },
      { model: NEON_MODEL, effort: "high" },
      { model: CARBON_MODEL, effort: "medium" },
      { model: HYDROGEN_MODEL, effort: "high" },
      { model: OPUS_MODEL, effort: "medium" },
      { model: SONNET_MODEL, effort: "high" },
    ]);
    expect(specs.map((s) => ({ tag: s.tag, model: s.profile.model, effort: s.profile.effort }))).toEqual([
      { tag: "opus", model: OPUS_MODEL, effort: "high" },
      { tag: "astra", model: ASTRA_MODEL, effort: "medium" },
      { tag: "neon", model: NEON_MODEL, effort: "high" },
      { tag: "carbon", model: CARBON_MODEL, effort: "medium" },
      { tag: "hydrogen", model: HYDROGEN_MODEL, effort: "high" },
      { tag: "opus-2", model: OPUS_MODEL, effort: "medium" },
      { tag: "sonnet", model: SONNET_MODEL, effort: "high" },
    ]);
  });
});

describe("selectLenses", () => {
  test("returns lenses in canonical order without duplicates", () => {
    expect(selectLenses(["structure", "concurrency", "correctness", "structure"]).map((lens) => lens.id)).toEqual([
      "correctness",
      "concurrency",
      "structure",
    ]);
  });

  test("throws on unknown names and lists the valid choices", () => {
    expect(() => selectLenses(["correctness", "defects", "slop"])).toThrow(
      "Unknown lens defects, slop. Choose from correctness, contracts, security, concurrency, structure.",
    );
  });
});

describe("buildReviewTasks", () => {
  test("makes no tasks for a branch with no slices", () => {
    expect(buildReviewTasks(plan([]))).toEqual([]);
  });

  test("one slice uses lens ids and the Slice group, with no slice diff", () => {
    const only = slice("all", ["app.ts"]);
    const tasks = buildReviewTasks(plan([only]));
    expect(tasks.map(({ id, label, group }) => ({ id, label, group }))).toEqual([
      { id: "correctness", label: "correctness", group: "Slice" },
      { id: "contracts", label: "contracts", group: "Slice" },
      { id: "structure", label: "structure", group: "Whole branch" },
    ]);
    expect(tasks[0]?.slice).toBe(only);
    expect(tasks[0]?.diffPath).toBeUndefined();
    expect(tasks[2]?.slice).toBeUndefined();
  });

  test("several slices get a task per slice lens, then the branch lenses", () => {
    const billing = slice("billing", ["billing.ts"]);
    const api = slice("api", ["api.ts"]);
    const sliceDiffs = new Map([
      ["billing", ".clueless/slices/billing.diff"],
      ["api", ".clueless/slices/api.diff"],
    ]);
    const tasks = buildReviewTasks(plan([billing, api]), { sliceDiffs });
    expect(tasks.map(({ id, label, group, diffPath }) => ({ id, label, group, diffPath }))).toEqual([
      { id: "slice:billing:correctness", label: "correctness", group: "billing name", diffPath: ".clueless/slices/billing.diff" },
      { id: "slice:billing:contracts", label: "contracts", group: "billing name", diffPath: ".clueless/slices/billing.diff" },
      { id: "slice:api:correctness", label: "correctness", group: "api name", diffPath: ".clueless/slices/api.diff" },
      { id: "slice:api:contracts", label: "contracts", group: "api name", diffPath: ".clueless/slices/api.diff" },
      { id: "structure", label: "structure", group: "Whole branch", diffPath: undefined },
    ]);
    expect(tasks[2]?.slice).toBe(api);
  });

  test("runs only the selected lenses", () => {
    const slices = [slice("billing", ["billing.ts"]), slice("api", ["api.ts"])];
    expect(buildReviewTasks(plan(slices), { lenses: selectLenses(["contracts"]) }).map((task) => task.id)).toEqual([
      "slice:billing:contracts",
      "slice:api:contracts",
    ]);
    expect(buildReviewTasks(plan(slices), { lenses: selectLenses(["structure"]) }).map((task) => task.id)).toEqual(["structure"]);
  });

  test("applies idPrefix for blind retries without changing labels or groups", () => {
    const tasks = buildReviewTasks(plan([slice("all", ["app.ts"])]), { idPrefix: RETRY_TASK_PREFIX });
    expect(tasks.map(({ id, label, group }) => ({ id, label, group }))).toEqual([
      { id: "retry:correctness", label: "correctness", group: "Slice" },
      { id: "retry:contracts", label: "contracts", group: "Slice" },
      { id: "retry:structure", label: "structure", group: "Whole branch" },
    ]);
  });

  test("tags every task with a single reviewer's tag", () => {
    const reviewers = buildReviewerSpecs([{ model: OPUS_MODEL, effort: "high" }]);
    const tasks = buildReviewTasks(plan([slice("all", ["app.ts"])]), { reviewers });
    expect(tasks.map((task) => task.reviewerTag)).toEqual(["opus", "opus", "opus"]);
  });

  test("runs conditional lenses only on slices that activate them, unless forced", () => {
    const auth: Slice = { ...slice("auth", ["auth.ts"]), extraLenses: ["security", "concurrency"] };
    const ui = slice("ui", ["ui.ts"]);
    const tasks = buildReviewTasks(plan([auth, ui]));
    expect(tasks.map((task) => task.id)).toEqual([
      "slice:auth:correctness",
      "slice:auth:contracts",
      "slice:auth:security",
      "slice:auth:concurrency",
      "slice:ui:correctness",
      "slice:ui:contracts",
      "structure",
    ]);

    const forced = buildReviewTasks(plan([auth, ui]), {
      lenses: selectLenses(["security"]),
      forceConditional: true,
    });
    expect(forced.map((task) => task.id)).toEqual(["slice:auth:security", "slice:ui:security"]);
  });

  test("runs the full panel across every reviewer, including conditional lenses and structure", () => {
    const reviewers = buildReviewerSpecs([
      { model: OPUS_MODEL, effort: "high" },
      { model: ASTRA_MODEL, effort: "medium" },
    ]);
    const singleSliceTasks = buildReviewTasks(
      plan([{ ...slice("all", ["app.ts"]), extraLenses: ["security"] }]),
      { reviewers },
    );
    expect(singleSliceTasks.map(({ id, label, group, reviewerId, reviewerTag, profile }) => ({
      id,
      label,
      group,
      reviewerId,
      reviewerTag,
      model: profile?.model,
    }))).toEqual([
      { id: "opus:correctness", label: "correctness", group: "Slice", reviewerId: "opus/correctness", reviewerTag: "opus", model: OPUS_MODEL },
      { id: "opus:contracts", label: "contracts", group: "Slice", reviewerId: "opus/contracts", reviewerTag: "opus", model: OPUS_MODEL },
      { id: "opus:security", label: "security", group: "Slice", reviewerId: "opus/security", reviewerTag: "opus", model: OPUS_MODEL },
      { id: "astra:correctness", label: "correctness", group: "Slice", reviewerId: "astra/correctness", reviewerTag: "astra", model: ASTRA_MODEL },
      { id: "astra:contracts", label: "contracts", group: "Slice", reviewerId: "astra/contracts", reviewerTag: "astra", model: ASTRA_MODEL },
      { id: "astra:security", label: "security", group: "Slice", reviewerId: "astra/security", reviewerTag: "astra", model: ASTRA_MODEL },
      { id: "opus:structure", label: "structure", group: "Whole branch", reviewerId: "opus/structure", reviewerTag: "opus", model: OPUS_MODEL },
      { id: "astra:structure", label: "structure", group: "Whole branch", reviewerId: "astra/structure", reviewerTag: "astra", model: ASTRA_MODEL },
    ]);

    const twoSlicesTasks = buildReviewTasks(
      plan([{ ...slice("billing", ["b.ts"]), extraLenses: ["concurrency"] }, slice("api", ["a.ts"])]),
      { reviewers },
    );
    expect(twoSlicesTasks.map((t) => t.id)).toEqual([
      "slice:billing:opus:correctness",
      "slice:billing:opus:contracts",
      "slice:billing:opus:concurrency",
      "slice:billing:astra:correctness",
      "slice:billing:astra:contracts",
      "slice:billing:astra:concurrency",
      "slice:api:opus:correctness",
      "slice:api:opus:contracts",
      "slice:api:astra:correctness",
      "slice:api:astra:contracts",
      "opus:structure",
      "astra:structure",
    ]);
  });
});

describe("sharedV2ReviewPrompt", () => {
  const reviewPlan = plan([slice("all", ["app.ts"])], { constraints: ["Do not add foreign keys."] });

  test("holds the base prompt, the inline diff and the plan constraints", () => {
    const shared = sharedV2ReviewPrompt(prepared, reviewPlan, "+const added = 1;\n");
    expect(shared.startsWith(loadBasePrompt().trimEnd())).toBe(true);
    expect(shared).toContain("<diff>\n+const added = 1;\n</diff>");
    expect(shared).toContain("- Do not add foreign keys.");
    expect(shared).toContain("## Other sources");
    expect(shared.endsWith("\n")).toBe(true);
  });

  test("leaves a diff that is too large in its file", () => {
    const shared = sharedV2ReviewPrompt(prepared, reviewPlan, "x".repeat(MAX_INLINE_DIFF_CHARS + 1));
    expect(shared).not.toContain("<diff>");
    expect(shared).toContain(`is in ${DIFF_PATH}. Read it first.`);
  });

  test("is the same for every task and holds no lens prompt or finder stance", () => {
    const shared = sharedV2ReviewPrompt(prepared, reviewPlan, "+x\n");
    expect(sharedV2ReviewPrompt(prepared, reviewPlan, "+x\n")).toBe(shared);
    for (const lens of LENSES) expect(shared).not.toContain(loadReviewerPrompt(lens.id).split("\n")[0] ?? "");
    expect(shared).not.toContain(FINDER_STANCE);
    expect(shared.toLowerCase()).not.toContain("verifier");
  });

  test("works without a plan", () => {
    expect(sharedV2ReviewPrompt(prepared, undefined, "+x\n")).toContain("No review plan is available.");
  });
});

describe("lensRequest", () => {
  test("a slice task names its slice, files, context files and slice diff", () => {
    const billing = slice("billing", ["billing.ts", "invoice.ts"], ["billing.test.ts"]);
    const [task] = buildReviewTasks(plan([billing, slice("api", ["api.ts"])]), {
      sliceDiffs: new Map([["billing", ".clueless/slices/billing.diff"]]),
    });
    const request = lensRequest(task!);
    expect(request.startsWith(loadReviewerPrompt("correctness"))).toBe(true);
    expect(request).toContain("billing name");
    expect(request).toContain("The billing slice.");
    expect(request).toContain("- billing.ts\n- invoice.ts");
    expect(request).toContain("- billing.test.ts");
    expect(request).toContain(".clueless/slices/billing.diff");
    expect(request).toContain(FINDER_STANCE);
  });

  test("a slice task without context files or a slice diff leaves them out", () => {
    const [task] = buildReviewTasks(plan([slice("all", ["app.ts"])]));
    const own = lensRequest(task!).slice(loadReviewerPrompt("correctness").length);
    expect(own).toContain("- app.ts");
    expect(own).not.toContain("context");
    expect(own).not.toContain(".clueless/slices");
  });

  test("appends securityFocus packs only to the security lens prompt", () => {
    const auth: Slice = {
      ...slice("auth", ["auth.ts"]),
      extraLenses: ["security", "concurrency"],
      securityFocus: ["auth-session", "access-control"],
    };
    const tasks = buildReviewTasks(plan([auth]));
    const securityTask = tasks.find((task) => task.lens.id === "security")!;
    const correctnessTask = tasks.find((task) => task.lens.id === "correctness")!;
    const concurrencyTask = tasks.find((task) => task.lens.id === "concurrency")!;

    const securityPrompt = lensRequest(securityTask);
    expect(securityPrompt.startsWith(loadReviewerPrompt("security").trimEnd())).toBe(true);
    expect(securityPrompt).toContain("## Focus areas for this slice");
    expect(securityPrompt).toContain("### Authentication and sessions (ASVS V2, V3)");
    expect(securityPrompt).toContain("### Access control and tenant isolation (ASVS V4)");
    expect(securityPrompt).not.toContain("### Files, paths, and uploads (ASVS V12)");

    expect(lensRequest(correctnessTask)).not.toContain("## Focus areas for this slice");
    expect(lensRequest(concurrencyTask)).not.toContain("## Focus areas for this slice");

    // A security task with no securityFocus tagged uses only the base security prompt.
    const plainSecurity = buildReviewTasks(plan([{ ...slice("plain", ["p.ts"]), extraLenses: ["security"] }])).find(
      (task) => task.lens.id === "security",
    )!;
    expect(lensRequest(plainSecurity)).not.toContain("## Focus areas for this slice");
  });

  test("a branch task reviews the whole branch", () => {
    const tasks = buildReviewTasks(plan([slice("billing", ["billing.ts"]), slice("api", ["api.ts"])]));
    const request = lensRequest(tasks.find((task) => task.id === "structure")!);
    expect(request.startsWith(loadReviewerPrompt("structure"))).toBe(true);
    const own = request.slice(loadReviewerPrompt("structure").length);
    expect(own).toContain("whole branch");
    expect(own).not.toContain("billing.ts");
    expect(own).toContain(FINDER_STANCE);
  });
});

describe("collectLensFindings", () => {
  test("joins findings from completed tasks in order and skips failures", () => {
    const finding = (id: string) => ({ id }) as Finding;
    const results: LensResult[] = [
      { taskId: "a", reviewerId: "correctness", status: "completed", findings: [finding("a-1"), finding("a-2")] },
      { taskId: "b", reviewerId: "contracts", status: "failed", error: "boom" },
      { taskId: "c", reviewerId: "structure", status: "completed", findings: [finding("c-1")] },
    ];
    expect(collectLensFindings(results).map((f) => f.id)).toEqual(["a-1", "a-2", "c-1"]);
  });
});

describe("shouldRetryEmptyReview", () => {
  test("triggers only when tasks ran, every task completed, and 0 findings were returned", () => {
    const finding = { id: "a-1" } as Finding;
    expect(shouldRetryEmptyReview([])).toBe(false);
    expect(
      shouldRetryEmptyReview([
        { taskId: "correctness", reviewerId: "correctness", status: "completed", findings: [] },
        { taskId: "contracts", reviewerId: "contracts", status: "completed", findings: [] },
      ]),
    ).toBe(true);
    expect(
      shouldRetryEmptyReview([
        { taskId: "correctness", reviewerId: "correctness", status: "completed", findings: [finding] },
        { taskId: "contracts", reviewerId: "contracts", status: "completed", findings: [] },
      ]),
    ).toBe(false);
    expect(
      shouldRetryEmptyReview([
        { taskId: "correctness", reviewerId: "correctness", status: "completed", findings: [] },
        { taskId: "contracts", reviewerId: "contracts", status: "failed", error: "boom" },
      ]),
    ).toBe(false);
  });
});

describe("runLenses", () => {
  const twoSlices = plan([slice("billing", ["billing.ts"]), slice("api", ["api.ts"])]);
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => spy?.mockRestore());

  function fakeRunner(events: string[], options: { fail?: string } = {}) {
    return async (task: ReviewTask, session: { onFirstReply?: () => void }): Promise<LensResult> => {
      events.push(`start ${task.id}`);
      await Bun.sleep(10);
      if (task.id === options.fail) {
        events.push(`end ${task.id}`);
        throw new Error("rate limited");
      }
      events.push(`reply ${task.id}`);
      session.onFirstReply?.();
      await Bun.sleep(10);
      events.push(`end ${task.id}`);
      return { taskId: task.id, reviewerId: task.lens.id, status: "completed", findings: [] };
    };
  }

  test("runs at most --concurrency tasks at once", async () => {
    const events: string[] = [];
    await runLenses(prepared, twoSlices, { concurrency: 2, runTask: fakeRunner(events) });
    let running = 0;
    let most = 0;
    for (const event of events) {
      if (event.startsWith("start")) running++;
      if (event.startsWith("end")) running--;
      most = Math.max(most, running);
    }
    expect(most).toBe(2);
  });

  test("the first task replies before the other tasks start, and results keep task order", async () => {
    const events: string[] = [];
    const { results, sharedPrompt } = await runLenses(prepared, twoSlices, { runTask: fakeRunner(events) });
    const firstReply = events.indexOf("reply slice:billing:correctness");
    expect(events[0]).toBe("start slice:billing:correctness");
    for (const id of ["slice:billing:contracts", "slice:api:correctness", "slice:api:contracts", "structure"]) {
      expect(events.indexOf(`start ${id}`)).toBeGreaterThan(firstReply);
    }
    expect(results.map((result) => result.taskId)).toEqual(buildReviewTasks(twoSlices).map((task) => task.id));
    expect(sharedPrompt).toBe(sharedV2ReviewPrompt(prepared, twoSlices, await Bun.file(join(folder, DIFF_PATH)).text()));
  });

  test("a failed first task still lets the others start, and its error stays in its own result", async () => {
    const events: string[] = [];
    const { results } = await runLenses(prepared, twoSlices, {
      runTask: fakeRunner(events, { fail: "slice:billing:correctness" }),
    });
    expect(results[0]).toEqual({
      taskId: "slice:billing:correctness",
      reviewerId: "correctness",
      sliceId: "billing",
      status: "failed",
      error: "rate limited",
    });
    expect(results.slice(1).every((result) => result.status === "completed")).toBe(true);
    expect(events.indexOf("start slice:api:correctness")).toBeGreaterThan(events.indexOf("end slice:billing:correctness"));
  });

  test("skipWarmup starts retry tasks concurrently with prefixed ids", async () => {
    const events: string[] = [];
    const { results } = await runLenses(prepared, twoSlices, {
      idPrefix: RETRY_TASK_PREFIX,
      skipWarmup: true,
      runTask: fakeRunner(events),
    });
    expect(results.map((r) => r.taskId)).toEqual(buildReviewTasks(twoSlices, { idPrefix: RETRY_TASK_PREFIX }).map((t) => t.id));
    // All 5 tasks start before the first reply arrives when warmup is skipped.
    const firstReply = events.findIndex((event) => event.startsWith("reply "));
    expect(events.slice(0, firstReply).filter((event) => event.startsWith("start "))).toHaveLength(5);
  });

  test("a failed branch task has no slice id", async () => {
    const { results } = await runLenses(prepared, twoSlices, { runTask: fakeRunner([], { fail: "structure" }) });
    expect(results.at(-1)).toEqual({ taskId: "structure", reviewerId: "structure", status: "failed", error: "rate limited" });
  });

  test("calls onStart and onEnd for each task", async () => {
    const started: string[] = [];
    const ended: string[] = [];
    await runLenses(prepared, twoSlices, {
      runTask: fakeRunner([]),
      onStart: (task) => started.push(task.id),
      onEnd: (task, result) => ended.push(`${task.id}:${result.status}`),
    });
    expect(started.toSorted()).toEqual(buildReviewTasks(twoSlices).map((task) => task.id).toSorted());
    expect(ended).toHaveLength(5);
    expect(ended.every((entry) => entry.endsWith(":completed"))).toBe(true);
  });

  test("the default runner sends the shared prompt and the lens request, and gives findings unique ids", async () => {
    const inputs: agent.SessionInput<never>[] = [];
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      inputs.push(input);
      input.onFirstReply?.();
      const findings = input.name === "structure"
        ? [reviewerFinding({ lines: { start: 1, end: 99 } })]
        : [reviewerFinding(), reviewerFinding({ file: "missing.ts" })];
      return { output: { findings }, costUsd: 0, durationMs: 0 };
    }) as unknown as typeof agent.runSession);

    const { results, sharedPrompt } = await runLenses(prepared, twoSlices, {
      sliceDiffs: new Map([["billing", ".clueless/slices/billing.diff"]]),
    });
    const tasks = buildReviewTasks(twoSlices, { sliceDiffs: new Map([["billing", ".clueless/slices/billing.diff"]]) });

    expect(inputs.map((input) => input.name).toSorted()).toEqual(tasks.map((task) => task.id).toSorted());
    for (const input of inputs) {
      const task = tasks.find((candidate) => candidate.id === input.name)!;
      expect(input.systemPrompt).toBe(sharedPrompt);
      expect(input.prompt).toBe(lensRequest(task));
      expect<unknown>(input.schema).toBe(ReviewerOutputSchema);
      expect(input.effort).toBe(LENS_EFFORT);
      expect(input.readableDir).toBe(folder);
      expect(input.alsoReadable).toEqual([join(folder, "base")]);
      expect(input.limits).toEqual({ maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 });
      expect(input.extraTools?.names.length).toBeGreaterThan(0);
    }

    const findings = collectLensFindings(results);
    const ids = findings.map((finding) => finding.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("slice:billing:correctness-1");
    expect(ids).toContain("slice:api:correctness-2");
    expect(ids).toContain("structure-1");
    expect(results[0]).toMatchObject({ taskId: "slice:billing:correctness", reviewerId: "correctness", sliceId: "billing" });
    expect(results.at(-1)).not.toHaveProperty("sliceId");

    const byId = new Map(findings.map((finding) => [finding.id, finding]));
    expect(byId.get("slice:api:contracts-1")?.reviewerId).toBe("contracts");
    expect(byId.get("slice:api:contracts-1")?.locationNote).toBeUndefined();
    expect(byId.get("slice:api:contracts-2")?.locationNote).toBe("file is not in the reviewed snapshot");
    expect(byId.get("structure-1")?.locationNote).toBe("file has 3 lines, so this range may be wrong");
  });

  test("a branch with no slices runs nothing", async () => {
    const events: string[] = [];
    const { results } = await runLenses(prepared, plan([]), { runTask: fakeRunner(events) });
    expect(results).toEqual([]);
    expect(events).toEqual([]);
  });

  test("wires followUp on slice tasks only and merges pass 1 and pass 2 findings", async () => {
    const followUpPresence = new Map<string, boolean>();
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      followUpPresence.set(input.name, typeof input.followUp === "function");
      input.onFirstReply?.();
      const first = reviewerFinding({ challengedDecision: "First pass issue." });
      const second = reviewerFinding({ file: "app.ts", lines: { start: 2, end: 3 }, challengedDecision: "Second look issue." });
      return {
        output: { findings: [first] },
        ...(input.name === "slice:billing:correctness" ? { followUpOutput: { findings: [first, second] } } : {}),
        costUsd: 0,
        durationMs: 0,
      };
    }) as unknown as typeof agent.runSession);

    const { results } = await runLenses(prepared, twoSlices);
    expect(followUpPresence.get("slice:billing:correctness")).toBe(true);
    expect(followUpPresence.get("slice:api:contracts")).toBe(true);
    expect(followUpPresence.get("structure")).toBe(false);

    const billingCorrectness = results.find((r) => r.taskId === "slice:billing:correctness");
    expect(billingCorrectness?.status).toBe("completed");
    if (billingCorrectness?.status === "completed") {
      // Exact duplicate from pass 2 is dropped, while new finding is merged with a unique id.
      expect(billingCorrectness.findings.map((f) => [f.id, f.challengedDecision])).toEqual([
        ["slice:billing:correctness-1", "First pass issue."],
        ["slice:billing:correctness-2", "Second look issue."],
      ]);
    }
  });

  test("runs non-warmup providers at t=0 without waiting on warmup providers or starving concurrency slots", async () => {
    const reviewers = buildReviewerSpecs([
      { model: OPUS_MODEL, effort: "high" },
      { model: ASTRA_MODEL, effort: "medium" },
    ]);
    const events: string[] = [];
    const opusReplyGate = Promise.withResolvers<void>();

    const { results } = await runLenses(prepared, plan([slice("all", ["app.ts"])]), {
      reviewers,
      concurrency: 2,
      runTask: async (task, session) => {
        events.push(`start ${task.id}`);
        if (task.id === "opus:correctness") {
          await opusReplyGate.promise;
          events.push(`reply ${task.id}`);
          session.onFirstReply?.();
          await Bun.sleep(15);
        } else {
          await Bun.sleep(5);
          session.onFirstReply?.();
        }
        events.push(`end ${task.id}`);
        if (task.id === "astra:structure") {
          opusReplyGate.resolve();
        }
        return { taskId: task.id, reviewerId: task.reviewerId, status: "completed", findings: [] };
      },
    });

    // All astra tasks complete before opus:correctness even replies, proving blocked opus siblings did not occupy slots.
    const opusReplyIndex = events.indexOf("reply opus:correctness");
    expect(events.indexOf("start astra:correctness")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("start astra:contracts")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("start astra:structure")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("end astra:structure")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("start opus:contracts")).toBeGreaterThan(opusReplyIndex);
    expect(events.indexOf("start opus:structure")).toBeGreaterThan(opusReplyIndex);
    expect(results.map((r) => [r.taskId, r.reviewerId])).toEqual([
      ["opus:correctness", "opus/correctness"],
      ["opus:contracts", "opus/contracts"],
      ["astra:correctness", "astra/correctness"],
      ["astra:contracts", "astra/contracts"],
      ["opus:structure", "opus/structure"],
      ["astra:structure", "astra/structure"],
    ]);
  });

  test("gates extraTools on provider supportsMcpTools metadata", async () => {
    const extraToolsByTask = new Map<string, boolean>();
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      extraToolsByTask.set(input.name, input.extraTools !== undefined);
      input.onFirstReply?.();
      return { output: { findings: [] }, costUsd: 0, durationMs: 0 };
    }) as unknown as typeof agent.runSession);

    const reviewers = buildReviewerSpecs([
      { model: OPUS_MODEL, effort: "high" },
      { model: ASTRA_MODEL, effort: "medium" },
      { model: NEON_MODEL, effort: "high" },
    ]);
    await runLenses(prepared, plan([slice("all", ["app.ts"])]), { reviewers });

    expect(extraToolsByTask.get("opus:correctness")).toBe(true);
    expect(extraToolsByTask.get("astra:correctness")).toBe(false);
    expect(extraToolsByTask.get("neon:correctness")).toBe(false);
  });

  test("runs antigravity tasks at t=0 without waiting on warmup providers", async () => {
    const reviewers = buildReviewerSpecs([
      { model: OPUS_MODEL, effort: "high" },
      { model: NEON_MODEL, effort: "high" },
    ]);
    const events: string[] = [];
    const opusReplyGate = Promise.withResolvers<void>();

    await runLenses(prepared, plan([slice("all", ["app.ts"])]), {
      reviewers,
      concurrency: 2,
      runTask: async (task, session) => {
        events.push(`start ${task.id}`);
        if (task.id === "opus:correctness") {
          await opusReplyGate.promise;
          events.push(`reply ${task.id}`);
          session.onFirstReply?.();
          await Bun.sleep(15);
        } else {
          await Bun.sleep(5);
          session.onFirstReply?.();
        }
        events.push(`end ${task.id}`);
        if (task.id === "neon:contracts") opusReplyGate.resolve();
        return { taskId: task.id, reviewerId: task.reviewerId, status: "completed", findings: [] };
      },
    });

    const opusReplyIndex = events.indexOf("reply opus:correctness");
    expect(events.indexOf("start neon:correctness")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("end neon:contracts")).toBeLessThan(opusReplyIndex);
    expect(events.indexOf("start opus:contracts")).toBeGreaterThan(opusReplyIndex);
  });
});

describe("countChangedLinesByFile", () => {
  test("counts added and removed lines per file and ignores deleted files and headers", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " unchanged",
      "-old line",
      "+new line 1",
      "+++counter",
      "\\ No newline at end of file",
      "diff --git a/src/removed.ts b/src/removed.ts",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-gone 1",
      "-gone 2",
      'diff --git "a/src/with space.ts" "b/src/with space.ts"',
      '--- "a/src/with space.ts"',
      '+++ "b/src/with space.ts"',
      "@@ -0,0 +1,2 @@",
      "+line 1",
      "+line 2",
    ].join("\n");
    const counts = countChangedLinesByFile(diff);
    expect(counts.get("src/a.ts")).toBe(3);
    expect(counts.get("src/removed.ts")).toBeUndefined();
    expect(counts.get("src/with space.ts")).toBe(2);
  });
});

describe("buildSecondLookPrompt", () => {
  const [sliceTask, , branchTask] = buildReviewTasks(plan([slice("all", ["small.ts", "big.ts", "gone.ts"])]));
  const deletedFiles = new Set(["gone.ts"]);
  const changedLines = new Map([
    ["small.ts", 5],
    ["big.ts", SECOND_LOOK_CHANGED_LINES],
  ]);

  test("skips branch tasks and slices whose readable owned files were all opened", () => {
    expect(
      buildSecondLookPrompt({
        task: branchTask!,
        findingsCount: 0,
        openedFiles: new Set(),
        deletedFiles,
        changedLines,
        diffInlined: false,
      }),
    ).toBeUndefined();

    expect(
      buildSecondLookPrompt({
        task: sliceTask!,
        findingsCount: 0,
        openedFiles: new Set(["small.ts", "big.ts"]),
        deletedFiles,
        changedLines,
        diffInlined: false,
      }),
    ).toBeUndefined();
  });

  test("triggers on large unopened owned files and lists only the large unopened files when diff is inlined", () => {
    const prompt = buildSecondLookPrompt({
      task: sliceTask!,
      findingsCount: 1,
      openedFiles: new Set(),
      deletedFiles,
      changedLines,
      diffInlined: true,
    });
    expect(prompt).toContain("- big.ts");
    expect(prompt).not.toContain("- small.ts");
    expect(prompt).not.toContain("- gone.ts");
  });

  test("skips when diff is inlined, no large file was missed, and either findings exist or an owned file was read", () => {
    expect(
      buildSecondLookPrompt({
        task: sliceTask!,
        findingsCount: 1,
        openedFiles: new Set(["big.ts"]),
        deletedFiles,
        changedLines,
        diffInlined: true,
      }),
    ).toBeUndefined();

    expect(
      buildSecondLookPrompt({
        task: sliceTask!,
        findingsCount: 0,
        openedFiles: new Set(["big.ts"]),
        deletedFiles,
        changedLines,
        diffInlined: true,
      }),
    ).toBeUndefined();
  });

  test("triggers for all unopened owned files when diff was not inlined or 0 findings with 0 owned files read", () => {
    const zeroReadPrompt = buildSecondLookPrompt({
      task: sliceTask!,
      findingsCount: 0,
      openedFiles: new Set(),
      deletedFiles,
      changedLines: new Map([["small.ts", 5], ["big.ts", 10]]),
      diffInlined: true,
    });
    expect(zeroReadPrompt).toContain("- small.ts");
    expect(zeroReadPrompt).toContain("- big.ts");

    const nonInlinedPrompt = buildSecondLookPrompt({
      task: sliceTask!,
      findingsCount: 2,
      openedFiles: new Set(["big.ts"]),
      deletedFiles,
      changedLines,
      diffInlined: false,
    });
    expect(nonInlinedPrompt).toContain("- small.ts");
    expect(nonInlinedPrompt).not.toContain("- big.ts");
  });
});
