import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/git.ts";
import { describePlan } from "../src/pipeline/context.ts";
import {
  loadRepoGuidance,
  planFromAuthor,
  planPrompts,
  reconcilePlan,
  slugifySliceId,
  SLICE_DIFFS_DIR,
  writeSliceDiffs,
  type AuthorDescription,
} from "../src/pipeline/plan.ts";
import type { ChangedFile, PreparedReview } from "../src/pipeline/prepare.ts";
import type { PullRequest } from "../src/pipeline/pull-request.ts";
import type { ReviewPlan, ReviewPlanModel, Slice } from "../src/schema.ts";

function changed(...paths: string[]): ChangedFile[] {
  return paths.map((path) => ({ path, status: "modified" }));
}

function slice(id: string, files: string[], contextFiles: string[] = []): Slice {
  return { id, name: id, summary: `The ${id} slice.`, files, contextFiles };
}

function modelPlan(overrides: Partial<ReviewPlanModel> = {}): ReviewPlanModel {
  return {
    outcome: "Customers can pay by card.",
    requirements: [],
    authorDesign: [],
    constraints: [],
    slices: [],
    nonProductionFiles: [],
    crossSliceNotes: [],
    ...overrides,
  };
}

// Every changed path must be reviewable or knowingly set aside.
function covered(plan: ReviewPlanModel): Set<string> {
  return new Set([...plan.slices.flatMap((s) => [...s.files, ...s.contextFiles]), ...plan.nonProductionFiles]);
}

describe("slugifySliceId", () => {
  test("keeps lowercase ASCII letters, digits, and single dashes", () => {
    expect(slugifySliceId("Billing & Payments!", new Set())).toBe("billing-payments");
    expect(slugifySliceId("--API__v2--", new Set())).toBe("api-v2");
  });

  test("never produces a path", () => {
    for (const raw of ["../../etc/passwd", "a/b", "..", "./x", "a\\b"]) {
      const id = slugifySliceId(raw, new Set());
      expect(id).not.toContain("/");
      expect(id).not.toContain("\\");
      expect(id).not.toContain("..");
      expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  test("falls back to slice when nothing is left", () => {
    expect(slugifySliceId("日本語", new Set())).toBe("slice");
    expect(slugifySliceId("", new Set())).toBe("slice");
  });

  test("adds a number on a collision and records the id", () => {
    const used = new Set<string>();
    expect(slugifySliceId("api", used)).toBe("api");
    expect(slugifySliceId("API", used)).toBe("api-2");
    expect(slugifySliceId("api", used)).toBe("api-3");
    expect([...used]).toEqual(["api", "api-2", "api-3"]);
  });
});

describe("reconcilePlan", () => {
  test("returns no slices and no non-production files when nothing changed", () => {
    const plan = reconcilePlan(modelPlan({ slices: [slice("a", ["x.ts"])], nonProductionFiles: ["y.md"] }), []);
    expect(plan.slices).toEqual([]);
    expect(plan.nonProductionFiles).toEqual([]);
  });

  test("strips unknown paths and duplicates from a slice", () => {
    const plan = reconcilePlan(
      modelPlan({ slices: [slice("a", ["a.ts", "ghost.ts", "a.ts"], ["a.test.ts", "ghost.test.ts"])] }),
      changed("a.ts", "a.test.ts"),
    );
    expect(plan.slices).toEqual([slice("a", ["a.ts"], ["a.test.ts"])]);
  });

  test("gives a file listed by two slices to the first, and the second reads it as context", () => {
    const plan = reconcilePlan(
      modelPlan({ slices: [slice("a", ["shared.ts", "a.ts"]), slice("b", ["shared.ts", "b.ts"]), slice("c", ["a.ts"])] }),
      changed("shared.ts", "a.ts", "b.ts"),
    );
    expect(plan.slices.map((s) => [s.id, s.files, s.contextFiles])).toEqual([
      ["a", ["shared.ts", "a.ts"], []],
      ["b", ["b.ts"], ["shared.ts"]],
    ]);
  });

  test("strips unknown non-production files", () => {
    const plan = reconcilePlan(modelPlan({ slices: [slice("a", ["a.ts"])], nonProductionFiles: ["README.md", "ghost.md"] }), changed("a.ts", "README.md"));
    expect(plan.nonProductionFiles).toEqual(["README.md"]);
  });

  test("sanitizes slice ids and makes them unique", () => {
    const plan = reconcilePlan(
      modelPlan({ slices: [slice("../Billing", ["a.ts"]), slice("billing", ["b.ts"]), slice("", ["c.ts"])] }),
      changed("a.ts", "b.ts", "c.ts"),
    );
    expect(plan.slices.map((s) => s.id)).toEqual(["billing", "billing-2", "slice"]);
  });

  test("drops a slice whose files are all unknown", () => {
    const plan = reconcilePlan(modelPlan({ slices: [slice("a", ["a.ts"]), slice("ghost", ["ghost.ts"])] }), changed("a.ts"));
    expect(plan.slices.map((s) => s.id)).toEqual(["a"]);
  });

  test("normalizes, deduplicates, and strips unknown extraLenses and securityFocus on slices", () => {
    const plan = reconcilePlan(
      modelPlan({
        slices: [
          {
            ...slice("auth", ["a.ts"]),
            extraLenses: ["concurrency", "security", "concurrency", "unknown" as never],
            securityFocus: ["access-control", "auth-session", "access-control", "bogus" as never],
          },
          {
            ...slice("webhook", ["w.ts"]),
            // Tagging securityFocus automatically activates the security lens.
            securityFocus: ["crypto-webhooks"],
          },
          { ...slice("ui", ["b.ts"]), extraLenses: [], securityFocus: [] },
        ],
      }),
      changed("a.ts", "w.ts", "b.ts"),
    );
    expect(plan.slices[0]?.extraLenses).toEqual(["security", "concurrency"]);
    expect(plan.slices[0]?.securityFocus).toEqual(["auth-session", "access-control"]);
    expect(plan.slices[1]?.extraLenses).toEqual(["security"]);
    expect(plan.slices[1]?.securityFocus).toEqual(["crypto-webhooks"]);
    expect(plan.slices[2]?.extraLenses).toBeUndefined();
    expect(plan.slices[2]?.securityFocus).toBeUndefined();
  });

  test("puts omitted files in an all slice when the model gave none", () => {
    const plan = reconcilePlan(modelPlan(), changed("a.ts", "b.ts"));
    expect(plan.slices).toEqual([
      { id: "all", name: "All changes", summary: "All changed files in this branch.", files: ["a.ts", "b.ts"], contextFiles: [] },
    ]);
  });

  test("adds omitted files to the only slice", () => {
    const plan = reconcilePlan(modelPlan({ slices: [slice("a", ["a.ts"])] }), changed("a.ts", "b.ts"));
    expect(plan.slices).toEqual([slice("a", ["a.ts", "b.ts"])]);
  });

  test("puts omitted files in an other slice when there are several", () => {
    const plan = reconcilePlan(
      modelPlan({ slices: [slice("other", ["a.ts"]), slice("b", ["b.ts"])] }),
      changed("a.ts", "b.ts", "c.ts", "d.ts"),
    );
    expect(plan.slices.at(-1)).toEqual({
      id: "other-2",
      name: "Other changes",
      summary: "Changed files not assigned to another slice.",
      files: ["c.ts", "d.ts"],
      contextFiles: [],
    });
  });

  test("counts context and non-production files as covered", () => {
    const plan = reconcilePlan(
      modelPlan({ slices: [slice("a", ["a.ts"], ["a.test.ts"]), slice("b", ["b.ts"])], nonProductionFiles: ["README.md"] }),
      changed("a.ts", "a.test.ts", "b.ts", "README.md"),
    );
    expect(plan.slices.map((s) => s.id)).toEqual(["a", "b"]);
  });

  test("reviews a branch whose files are all non-production", () => {
    const plan = reconcilePlan(modelPlan({ nonProductionFiles: ["a.test.ts", "README.md"] }), changed("a.test.ts", "README.md"));
    expect(plan.slices).toEqual([
      { id: "all", name: "All changes", summary: "All changed files in this branch.", files: ["a.test.ts", "README.md"], contextFiles: [] },
    ]);
  });

  test("covers every changed file", () => {
    const files = changed("a.ts", "b.ts", "c.ts", "d.md", "e.test.ts", "f.ts");
    const raw = modelPlan({
      slices: [slice("a", ["a.ts", "nope.ts"]), slice("ghost", ["ghost.ts"]), slice("b", ["b.ts"], ["e.test.ts"])],
      nonProductionFiles: ["d.md"],
    });
    const plan = reconcilePlan(raw, files);
    for (const file of files) expect(covered(plan).has(file.path)).toBe(true);
    for (const s of plan.slices) expect(s.files.length).toBeGreaterThan(0);
  });
});

describe("writeSliceDiffs", () => {
  let folder: string;
  let repo: string;
  let snapshot: string;
  let prepared: PreparedReview;

  async function commit(message: string) {
    await git(repo, ["add", "-A"]);
    await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message]);
    return (await git(repo, ["rev-parse", "HEAD"])).trim();
  }

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "clueless-plan-test-"));
    repo = join(folder, "repo");
    snapshot = join(folder, "snapshot");
    await mkdir(snapshot);
    await git(folder, ["init", "-q", "-b", "main", repo]);
    await Bun.write(join(repo, "a.ts"), "export const a = 1;\n");
    await Bun.write(join(repo, "b.ts"), "export const b = 1;\n");
    await mkdir(join(repo, "routes"), { recursive: true });
    await Bun.write(join(repo, "routes/[id].ts"), "export const route = 'old';\n");
    await Bun.write(join(repo, "routes/i.ts"), "export const decoy = 1;\n");
    const mergeBase = await commit("base");
    await Bun.write(join(repo, "a.ts"), "export const a = 2;\n");
    await Bun.write(join(repo, "b.ts"), "export const b = 2;\n");
    await Bun.write(join(repo, "routes/[id].ts"), "export const route = 'new';\n");
    await Bun.write(join(repo, "routes/i.ts"), "export const decoy = 2;\n");
    const head = await commit("change");
    prepared = {
      repoPath: repo,
      refs: { currentBranch: "feature", currentCommit: head, baseBranch: "main", baseCommit: mergeBase, mergeBase },
      snapshot: { dir: snapshot, commit: head, excludedPaths: [] },
      changedFiles: changed("a.ts", "b.ts", "routes/[id].ts", "routes/i.ts"),
    } as unknown as PreparedReview;
  });

  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test("writes nothing for one slice", async () => {
    const paths = await writeSliceDiffs(prepared, [slice("all", ["a.ts", "b.ts"])]);
    expect(paths.size).toBe(0);
    expect(await Bun.file(join(snapshot, SLICE_DIFFS_DIR, "all.diff")).exists()).toBe(false);
  });

  test("writes one diff per slice with only that slice's files", async () => {
    const paths = await writeSliceDiffs(prepared, [slice("a", ["a.ts"]), slice("b", ["b.ts"])]);
    expect(Object.fromEntries(paths)).toEqual({ a: `${SLICE_DIFFS_DIR}/a.diff`, b: `${SLICE_DIFFS_DIR}/b.diff` });
    const a = await Bun.file(join(snapshot, SLICE_DIFFS_DIR, "a.diff")).text();
    const b = await Bun.file(join(snapshot, SLICE_DIFFS_DIR, "b.diff")).text();
    expect(a).toContain("+export const a = 2;");
    expect(a).not.toContain("b.ts");
    expect(b).toContain("+export const b = 2;");
    expect(b).not.toContain("a.ts");
  });

  test("treats glob characters in slice file names as literals", async () => {
    const paths = await writeSliceDiffs(prepared, [slice("route", ["routes/[id].ts"]), slice("other", ["a.ts"])]);
    const diff = await Bun.file(join(snapshot, paths.get("route") ?? "")).text();
    expect(diff).toContain("+export const route = 'new';");
    expect(diff).not.toContain("routes/i.ts");
  });
});

describe("planPrompts", () => {
  const prepared = {
    refs: { currentBranch: "feature", currentCommit: "abc", baseBranch: "main", baseCommit: "def", mergeBase: "def" },
    snapshot: { dir: "/nowhere", commit: "abc", excludedPaths: [] },
    changedFiles: changed("a.ts"),
    commits: [{ sha: "abc", subject: "Add card payments", body: "" }],
  } as unknown as PreparedReview;
  const pullRequest = { number: 7, url: "https://example.com/pr/7", title: "Card payments", body: "Adds cards.", headRefOid: "old" } as PullRequest;

  test("describes the change and the plan prompt", () => {
    const { systemPrompt, prompt } = planPrompts(prepared);
    expect(systemPrompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("- modified: a.ts");
    expect(prompt).toContain("Add card payments");
    expect(prompt).not.toContain("<author_description>");
  });

  test("includes the pull request description and notes a stale head", () => {
    const description: AuthorDescription = { text: "Card payments\n\nAdds cards.", pullRequest };
    const { prompt } = planPrompts(prepared, { description });
    expect(prompt).toContain("in pull request #7");
    expect(prompt).toContain("<author_description>\nCard payments\n\nAdds cards.\n</author_description>");
    expect(prompt).toContain("The pull request's head is old, not the reviewed commit.");
  });

  test("includes repo guidance files", () => {
    const { prompt } = planPrompts(prepared, { repoGuidance: [{ path: "CLAUDE.md", content: "Never add foreign keys." }] });
    expect(prompt).toContain('<repo_guidance path="CLAUDE.md">\nNever add foreign keys.\n</repo_guidance>');
  });

  test("gives the same prompt for the same input", () => {
    expect(planPrompts(prepared, { diff: "+x" })).toEqual(planPrompts(prepared, { diff: "+x" }));
  });
});

describe("loadRepoGuidance", () => {
  let folder: string;
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "clueless-guidance-test-"));
    await Bun.write(join(folder, "CLAUDE.md"), "Use Bun.");
    await Bun.write(join(folder, "CONTRIBUTING.md"), "x".repeat(20_000));
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test("reads the guidance files that exist and truncates long ones", async () => {
    const guidance = await loadRepoGuidance(folder);
    expect(guidance.map((file) => file.path)).toEqual(["CLAUDE.md", "CONTRIBUTING.md"]);
    expect(guidance[0]?.content).toBe("Use Bun.");
    expect(guidance[1]?.content.length).toBeLessThan(20_000);
    expect(guidance[1]?.content).toContain("truncated");
  });
});

describe("planFromAuthor", () => {
  const prepared = { changedFiles: changed("a.ts", "b.md") } as unknown as PreparedReview;

  test("reviews every changed file in one slice", () => {
    const plan = planFromAuthor(prepared);
    expect(plan.slices).toEqual([
      { id: "all", name: "All changes", summary: "All changed files in this branch.", files: ["a.ts", "b.md"], contextFiles: [] },
    ]);
    expect(plan.userSupplied).toBe(false);
  });

  test("uses the author's description as the outcome", () => {
    const pullRequest = { number: 7, url: "https://example.com/pr/7", headRefOid: "abc" } as PullRequest;
    const plan = planFromAuthor(prepared, { text: "Adds cards.", pullRequest });
    expect(plan.outcome).toBe("Adds cards.");
    expect(plan.userSupplied).toBe(true);
    expect(plan.pullRequest).toEqual({ number: 7, url: "https://example.com/pr/7", headCommit: "abc" });
  });
});

describe("describePlan", () => {
  const plan: ReviewPlan = {
    outcome: "Customers can pay by card.",
    requirements: [
      { text: "A failed charge leaves the order unpaid.", source: "stated" },
      { text: "Refunds still work.", source: "inferred" },
    ],
    authorDesign: ["Uses a new Charge model."],
    constraints: ["CLAUDE.md forbids foreign keys."],
    slices: [slice("billing", ["a.ts", "b.ts"]), slice("ui", ["c.vue"])],
    nonProductionFiles: [],
    crossSliceNotes: ["The UI reads the charge status the billing slice writes."],
    userSupplied: false,
  };

  test("lists the plan's parts", () => {
    const text = describePlan(plan);
    expect(text).toContain("inferred from the branch");
    expect(text).toContain("Outcome: Customers can pay by card.");
    expect(text).toContain("- [stated] A failed charge leaves the order unpaid.");
    expect(text).toContain("- [inferred] Refunds still work.");
    expect(text).toContain("- CLAUDE.md forbids foreign keys.");
    expect(text).toContain("- Uses a new Charge model.");
    expect(text).toContain("- billing: billing. The billing slice. (2 files)");
    expect(text).toContain("- ui: ui. The ui slice. (1 file)");
    expect(text).toContain("- The UI reads the charge status the billing slice writes.");
  });

  test("notes a user-supplied outcome and leaves out empty sections", () => {
    const text = describePlan({ ...plan, userSupplied: true, crossSliceNotes: [], constraints: [] });
    expect(text).toContain("based on the author's description");
    expect(text).not.toContain("Cross-slice notes");
    expect(text).not.toContain("Constraints");
  });

  test("says when there is no plan", () => {
    expect(describePlan(undefined)).toContain("No review plan");
  });
});
