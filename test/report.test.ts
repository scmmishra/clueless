import { describe, expect, test } from "bun:test";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import { verifyStats } from "../src/pipeline/verify.ts";
import { readingGuide, renderReport, renderReportYaml, reportFormat, type ReportInput } from "../src/report.ts";
import type { Finding, ReviewPlan, VerifiedGroup } from "../src/schema.ts";

const prepared = {
  refs: { currentBranch: "feature", currentCommit: "a".repeat(40), baseBranch: "main", mergeBase: "c".repeat(40) },
  changedFiles: [{ path: "src/cache.ts", status: "modified" }],
  commits: [],
  excludedChangedFiles: [],
} as unknown as PreparedReview;

const finding: Finding = {
  id: "correctness-1",
  reviewerId: "correctness",
  level: "code",
  file: "src/cache.ts",
  lines: { start: 1, end: 2 },
  challengedDecision: "Adds a custom cache.",
  evidence: "src/cache.ts:1-2 reimplements eviction.",
  checked: [],
  assumptions: [],
  preExisting: false,
  consequence: "Two caches to maintain.",
  alternative: "Reuse the existing cache.",
  tradeoff: "No TTL support.",
};

const group: VerifiedGroup = {
  id: "G1",
  level: "code",
  priority: "medium",
  summary: "Adds a second cache.",
  sourceFindingIds: ["correctness-1"],
  decision: "Adds a custom cache.",
  evidence: ["src/cache.ts:1-2 reimplements eviction."],
  consequence: "Two caches to maintain.",
  tradeoff: "No TTL support.",
  remedies: ["Reuse the existing cache."],
  contradictions: [],
  verdict: "keep",
  verificationNote: "Eviction is copied from src/lru.ts:10.",
  shown: true,
};

const hiddenLow: VerifiedGroup = {
  ...group,
  id: "G2",
  priority: "low",
  summary: "Names the cache vaguely.",
  verificationNote: "True, but minor.",
  shown: false,
};

const dropped: VerifiedGroup = {
  ...group,
  id: "G3",
  priority: "low",
  summary: "Leaks the cache.",
  verdict: "drop",
  dropReason: "disproven",
  verificationNote: "The cache is cleared on logout.",
  shown: false,
};

const plan: ReviewPlan = {
  outcome: "Cache account settings.",
  requirements: [],
  authorDesign: [],
  constraints: [],
  slices: [
    { id: "cache", name: "Settings cache", summary: "The cache.", files: ["src/cache.ts"], contextFiles: [] },
    { id: "loader", name: "Loader rename", summary: "The rename.", files: ["src/loader.ts"], contextFiles: [] },
  ],
  nonProductionFiles: [],
  crossSliceNotes: [],
  userSupplied: true,
  pullRequest: { number: 42, url: "https://github.com/acme/app/pull/42", headCommit: "a".repeat(40) },
};

function input(groups: VerifiedGroup[], runName?: string): ReportInput {
  return {
    prepared,
    runName,
    lensResults: [{ taskId: "correctness", reviewerId: "correctness", status: "completed", findings: groups.length > 0 ? [finding] : [] }],
    dedupe: { groups },
    verify: { groups, stats: verifyStats(groups), errors: [] },
    sessions: [],
  };
}

function report(groups: VerifiedGroup[], runName?: string): string {
  return renderReport(input(groups, runName));
}

// A full run: a shown finding with an unverified location, a hidden low finding, a dropped one, a structure item,
// a failed lens task and session costs.
function fullInput(): ReportInput {
  const groups = [{ ...group, cause: "No shared cache module." }, hiddenLow, dropped];
  return {
    ...input(groups, "brave-otter-k7m"),
    plan,
    lensResults: [
      {
        taskId: "slice:cache:correctness",
        reviewerId: "correctness",
        sliceId: "cache",
        status: "completed",
        findings: [{ ...finding, locationNote: "file has 1 line", assumptions: ["Settings change rarely."] }],
      },
      { taskId: "structure", reviewerId: "structure", status: "failed", error: "timed out after 1200s" },
    ],
    verify: { groups, stats: verifyStats(groups), errors: ["verify-2: timed out"] },
    synthesis: {
      items: [
        {
          kind: "cause",
          level: "structure",
          title: "Caching has no home.",
          groups: [1],
          counterfactual: "The next cache reuses one module.",
          remains: "Group 1: nothing.",
          evidence: "src/cache.ts:1-2.",
          direction: "Add a cache module.",
          wouldBeWrongIf: "The existing cache cannot hold settings.",
        },
      ],
    },
    sessions: [
      { name: "plan", turns: 2, tokens: 1000, costUsd: 0.1, model: "claude-opus-5-5", priced: true },
      { name: "slice:cache:correctness", turns: 4, tokens: 2000, costUsd: 0.2, model: "claude-opus-5-5", priced: true },
      { name: "dedupe", turns: 1, tokens: 500, costUsd: 0.05, model: "claude-opus-5-5", priced: true },
      { name: "verify-1", turns: 3, tokens: 800, costUsd: 0.1, model: "claude-opus-5-5", priced: true },
      { name: "verify-2", turns: 3, tokens: 800, costUsd: 0.05, model: "claude-opus-5-5", priced: true },
    ],
    reviewerSetup: "claude-opus-5-5 · medium effort",
  };
}

describe("report", () => {
  test("explains how to read the review when it has findings", () => {
    expect(report([group])).toContain(readingGuide({ unverified: 0 }));
  });

  test("does not mention judgement in the guide", () => {
    expect(readingGuide({ unverified: 0 })).not.toContain("judgement");
  });

  test("does not claim every finding was checked when a verifier failed, and warns prominently", () => {
    expect(readingGuide({ unverified: 0 })).toContain("A verifier checked each finding against the code.");
    const unverified = { ...group, verdict: "unverified" as const, verificationNote: "Kept unverified because its verification session failed." };
    const markdown = report([unverified, hiddenLow]);
    expect(markdown).toContain("**Warning: 1 candidate could not be verified — see Limitations.**");
    expect(markdown).toContain("1 finding (incomplete review: 1 candidate unverified — see Limitations).");
    expect(markdown).toContain("except the ones kept unverified");
    expect(markdown).toContain("**Not verified:** Kept unverified");
    expect(markdown).toContain("Verified 1 candidate: 0 shown, 1 low hidden. 1 candidate kept unverified.");

    const allUnverifiedMarkdown = report([unverified]);
    expect(allUnverifiedMarkdown).toContain(
      "**Warning: verification failed for all 1 candidate. Findings below are raw, unverified candidates — see Limitations.**",
    );
  });

  test("names the run in the header, so a saved report says which run to label", () => {
    expect(report([group], "brave-otter-k7m")).toContain("0 commits. Run brave-otter-k7m.");
    expect(report([group])).not.toContain("Run ");
  });

  test("leaves the guide out when there is nothing to act on", () => {
    expect(report([])).not.toContain("How to read this review");
    expect(report([hiddenLow, dropped])).not.toContain("How to read this review");
  });
});

describe("markdown report", () => {
  test("shows only the shown findings, numbered from 1", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("### 1. Adds a second cache.");
    expect(markdown).not.toContain("Names the cache vaguely.");
    expect(markdown).not.toContain("Leaks the cache.");
    expect(markdown).not.toContain("### 2.");
  });

  test("shows the intent, the slices, the finding count and the verification summary", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("**Intent (from PR #42):** Cache account settings.");
    expect(markdown).toContain("**Slices:** Settings cache, Loader rename.");
    expect(markdown).toContain("1 finding (incomplete review: 1 of 2 review tasks failed — see Limitations).");
    expect(markdown).toContain("Verified 3 candidates: 1 shown, 1 low hidden, 1 dropped (1 disproven).");
  });

  test("does not print a plain No findings when a lens task failed", () => {
    const failedOnly: ReportInput = {
      ...input([]),
      lensResults: [
        { taskId: "correctness", reviewerId: "correctness", status: "completed", findings: [] },
        { taskId: "contracts", reviewerId: "contracts", status: "failed", error: "hit budget" },
      ],
    };
    const markdown = renderReport(failedOnly);
    expect(markdown).not.toContain("No findings.");
    expect(markdown).toContain("No findings (incomplete review: 1 of 2 review tasks failed — see Limitations).");
  });

  test("prints plain finding count when every lens task completed", () => {
    expect(report([group])).toContain("1 finding.");
    expect(report([group])).not.toContain("incomplete review");
  });

  test("leaves out the slices with one slice and the verification summary with nothing checked", () => {
    const markdown = renderReport({ ...input([]), plan: { ...plan, slices: plan.slices.slice(0, 1) } });
    expect(markdown).not.toContain("**Slices:**");
    expect(markdown).not.toContain("Verified ");
    expect(markdown).toContain("No findings.");
  });

  test("shows a finding's tags, fields, locations and verification note", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("### 1. Adds a second cache.\n\n`code` · `medium` · raised by correctness\n");
    expect(markdown).toContain("**Cause:** No shared cache module.");
    expect(markdown).toContain("**Locations:** `src/cache.ts:1-2` (unverified: file has 1 line)");
    expect(markdown).toContain("**Verified:** Eviction is copied from src/lru.ts:10.");
    expect(markdown).toContain("**Assumptions:**\n\n- Settings change rarely.");
    expect(markdown).not.toContain("judgement");
  });

  test("lists limitations, including hidden low-priority findings", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("- Lens task structure failed: timed out after 1200s");
    expect(markdown).toContain("verify-2: timed out");
    expect(markdown).toContain("- 1 low-priority finding hidden. Pass --include-low to show them.");
  });

  test("lists the plan, lens, dedupe and verify sessions with results and costs", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain(
      [
        "Reviewers: claude-opus-5-5 · medium effort",
        "",
        "- plan: done · ~$0.10",
        "- slice:cache:correctness: 1 finding · ~$0.20",
        "- structure: failed",
        "- dedupe: 3 candidates · ~$0.05",
        "- verify-1: done · ~$0.10",
        "- verify-2: failed · ~$0.05",
        "- synthesis: 1 item",
      ].join("\n"),
    );
    expect(markdown).toContain("Estimated total: ~$0.50");
  });

  test("sorts verify sessions numerically regardless of completion order", () => {
    const markdown = renderReport({
      ...fullInput(),
      verify: { ...fullInput().verify, errors: ["verify-recheck-2: timed out"] },
      sessions: [
        { name: "verify-recheck-10", turns: 1, tokens: 100, costUsd: 0.01, model: "claude-opus-5-5", priced: true },
        { name: "verify-10", turns: 1, tokens: 100, costUsd: 0.01, model: "claude-opus-5-5", priced: true },
        { name: "verify-recheck-1", turns: 1, tokens: 100, costUsd: 0.01, model: "claude-opus-5-5", priced: true },
        { name: "verify-2", turns: 1, tokens: 100, costUsd: 0.01, model: "claude-opus-5-5", priced: true },
        { name: "verify-1", turns: 1, tokens: 100, costUsd: 0.01, model: "claude-opus-5-5", priced: true },
      ],
    });
    expect(markdown).toContain(
      [
        "- verify-1: done · ~$0.01",
        "- verify-2: done · ~$0.01",
        "- verify-10: done · ~$0.01",
        "- verify-recheck-1: done · ~$0.01",
        "- verify-recheck-2: failed",
        "- verify-recheck-10: done · ~$0.01",
      ].join("\n"),
    );
    expect(markdown).toContain("- A verifier recheck failed, pass 1 verdicts stand: verify-recheck-2: timed out");
  });
});

describe("yaml report", () => {
  const parse = (input: ReportInput) => Bun.YAML.parse(renderReportYaml(input)) as Record<string, any>;

  test("holds the same data as the markdown report", () => {
    expect(parse(fullInput())).toEqual({
      run: "brave-otter-k7m",
      branch: "feature",
      commit: "aaaaaaa",
      base: "main",
      merge_base: "ccccccc",
      changed_files: 1,
      commits: 0,
      incomplete: { failed_tasks: 1, total_tasks: 2 },
      how_to_read: readingGuide({ unverified: 0 }).replaceAll("**", ""),
      intent: { source: "from PR #42", outcome: "Cache account settings." },
      slices: ["Settings cache", "Loader rename"],
      verification: { checked: 3, shown: 1, hidden_low: 1, dropped: 1, dropped_by_reason: { disproven: 1 } },
      structure: [
        {
          id: "S1",
          kind: "cause",
          level: "structure",
          title: "Caching has no home.",
          findings: [1],
          if_this_changed: "The next cache reuses one module.",
          remains: "Group 1: nothing.",
          evidence: "src/cache.ts:1-2.",
          direction: "Add a cache module.",
          would_be_wrong_if: "The existing cache cannot hold settings.",
        },
      ],
      findings: [
        {
          number: 1,
          summary: "Adds a second cache.",
          level: "code",
          priority: "medium",
          raised_by: ["correctness"],
          pre_existing: false,
          decision: "Adds a custom cache.",
          cause: "No shared cache module.",
          locations: ["src/cache.ts:1-2 (unverified: file has 1 line)"],
          evidence: ["src/cache.ts:1-2 reimplements eviction."],
          consequence: "Two caches to maintain.",
          alternatives: ["Reuse the existing cache."],
          tradeoff: "No TTL support.",
          verified: "Eviction is copied from src/lru.ts:10.",
          assumptions: ["Settings change rarely."],
        },
      ],
      limitations: [
        "Lens task structure failed: timed out after 1200s",
        "A verifier failed, its candidates are kept unverified: verify-2: timed out",
        "1 low-priority finding hidden. Pass --include-low to show them.",
      ],
      sessions: {
        reviewers: "claude-opus-5-5 · medium effort",
        list: [
          { name: "plan", result: "done", cost_usd: 0.1 },
          { name: "slice:cache:correctness", result: "1 finding", cost_usd: 0.2 },
          { name: "structure", result: "failed" },
          { name: "dedupe", result: "3 candidates", cost_usd: 0.05 },
          { name: "verify-1", result: "done", cost_usd: 0.1 },
          { name: "verify-2", result: "failed", cost_usd: 0.05 },
          { name: "synthesis", result: "1 item" },
        ],
        total_cost_usd: 0.5,
      },
    });
  });

  test("leaves out empty sections and the guide when there are no findings", () => {
    const yaml = parse(input([]));
    expect(yaml.findings).toEqual([]);
    expect(yaml.incomplete).toBeUndefined();
    expect(yaml.how_to_read).toBeUndefined();
    expect(yaml.structure).toBeUndefined();
    expect(yaml.intent).toBeUndefined();
    expect(yaml.slices).toBeUndefined();
    expect(yaml.verification).toBeUndefined();
    expect(yaml.limitations).toEqual([]);
  });

  test("records unverified_candidates in incomplete when verifiers fail", () => {
    const unverified = {
      ...group,
      verdict: "unverified" as const,
      verificationNote: "Kept unverified because its verification session failed.",
    };
    const yaml = parse(input([unverified]));
    expect(yaml.incomplete).toEqual({ unverified_candidates: 1 });

    const combined = parse({
      ...input([unverified]),
      lensResults: [
        { taskId: "correctness", reviewerId: "correctness", status: "completed", findings: [finding] },
        { taskId: "contracts", reviewerId: "contracts", status: "failed", error: "timed out" },
      ],
    });
    expect(combined.incomplete).toEqual({ failed_tasks: 1, total_tasks: 2, unverified_candidates: 1 });
  });
});

describe("reportFormat", () => {
  test("writes YAML for .yml and .yaml files, and Markdown for everything else", () => {
    expect(reportFormat("review.yml")).toBe("yaml");
    expect(reportFormat("out/Review.YAML")).toBe("yaml");
    expect(reportFormat("review.md")).toBe("markdown");
    expect(reportFormat("review")).toBe("markdown");
  });
});
