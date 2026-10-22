import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agent from "../src/agent.ts";
import { MAX_INLINE_DIFF_CHARS, describeChange } from "../src/pipeline/context.ts";
import { DIFF_PATH, type PreparedReview } from "../src/pipeline/prepare.ts";
import type { IntentBrief } from "../src/schema.ts";

// Each fake session records when it started, and replies after a short wait, so the test can see who waited.
const events: string[] = [];
mock.module("../src/agent.ts", () => ({
  ...agent,
  runSession: async (input: { name: string; systemPrompt: string; prompt: string; onFirstReply?: () => void }) => {
    events.push(`start ${input.name}`);
    await Bun.sleep(20);
    events.push(`reply ${input.name}`);
    input.onFirstReply?.();
    return { output: input.name.endsWith(":design") ? { design: "My design." } : { findings: [] }, costUsd: 0, durationMs: 0 };
  },
}));

const { REVIEWERS, reviewRequest, runReviewers, sharedReviewPrompt } = await import("../src/pipeline/reviewers.ts");

let folder: string;
let prepared: PreparedReview;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-reviewers-test-"));
  await Bun.write(join(folder, DIFF_PATH), "diff --git a/app.ts b/app.ts\n+const added = 1;\n");
  prepared = {
    repoPath: folder,
    refs: { currentBranch: "feature", currentCommit: "abc", baseBranch: "main", baseCommit: "def", mergeBase: "def" },
    snapshot: { dir: folder, commit: "abc", excludedPaths: [] },
    baseSnapshot: { dir: folder, commit: "def", excludedPaths: [] },
    changedFiles: [{ status: "modified", path: "app.ts" }],
    excludedChangedFiles: [],
    commits: [{ subject: "Add a constant" }],
  } as unknown as PreparedReview;
});

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("shared review prompt", () => {
  test("holds the diff and no reviewer's own instructions", () => {
    const shared = sharedReviewPrompt(prepared, undefined, "+const added = 1;\n");
    expect(shared).toContain("<diff>\n+const added = 1;\n</diff>");
    for (const reviewer of REVIEWERS) {
      const own = reviewRequest(reviewer, undefined).split("\n")[0] ?? "";
      expect(shared).not.toContain(own);
    }
  });

  test("puts the change map after the diff and before the intent, and leaves it out when absent", () => {
    const map = "## Change map\n\n- `AccountSid` (1 hit)";
    const shared = sharedReviewPrompt(prepared, undefined, "+const added = 1;\n", map);
    expect(shared).toContain(`</diff>\n\n${map}\n\nNo intent brief is available.`);
    expect(sharedReviewPrompt(prepared, undefined, "+const added = 1;\n")).not.toContain("## Change map");
  });

  test("leaves a diff that is too large in its file", () => {
    const change = describeChange(prepared, "x".repeat(MAX_INLINE_DIFF_CHARS + 1));
    expect(change).not.toContain("<diff>");
    expect(change).toContain(`is in ${DIFF_PATH}. Read it first.`);
  });

  test("a reviewer's request starts with its own instructions", () => {
    const defects = REVIEWERS.find((reviewer) => reviewer.id === "defects");
    expect(reviewRequest(defects!, undefined)).toContain("as the Defects reviewer.");
  });
});

describe("runReviewers", () => {
  test("runs at most --concurrency review sessions at once", async () => {
    events.length = 0;
    const intent = { outcome: "Add a constant.", requirements: [], authorDesign: [], otherGoals: [], assumptions: [] };
    await runReviewers(prepared, { intent: intent as unknown as IntentBrief, concurrency: 2 });
    let running = 0;
    let most = 0;
    for (const event of events) {
      running += event.startsWith("start") ? 1 : -1;
      most = Math.max(most, running);
    }
    expect(most).toBe(2);
  });

  test("one reviewer replies before the other review sessions start, and results keep panel order", async () => {
    events.length = 0;
    const intent = { outcome: "Add a constant.", requirements: [], authorDesign: [], otherGoals: [], assumptions: [] };
    const results = await runReviewers(prepared, { intent: intent as unknown as IntentBrief });
    expect(results.filter((result) => result.status === "failed")).toEqual([]);
    const firstReply = events.indexOf("reply failure-modes");
    for (const reviewer of REVIEWERS.filter((reviewer) => reviewer.id !== "failure-modes")) {
      expect(events.indexOf(`start ${reviewer.id}`)).toBeGreaterThan(firstReply);
    }
    // The blind design turn does not use the shared prompt, so it does not wait.
    expect(events.indexOf("start alternatives:design")).toBeLessThan(firstReply);
    expect(results.map((result) => result.reviewerId)).toEqual(REVIEWERS.map((reviewer) => reviewer.id));
  });
});
