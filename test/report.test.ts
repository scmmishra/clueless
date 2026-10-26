import { describe, expect, test } from "bun:test";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import { READING_GUIDE, renderReport, renderReportYaml, reportFormat, type ReportInput } from "../src/report.ts";
import type { CompiledGroup, Finding } from "../src/schema.ts";

const prepared = {
  refs: { currentBranch: "feature", currentCommit: "a".repeat(40), baseBranch: "main", mergeBase: "c".repeat(40) },
  changedFiles: [{ path: "src/cache.ts", status: "modified" }],
  commits: [],
  excludedChangedFiles: [],
} as unknown as PreparedReview;

const finding: Finding = {
  id: "design-1",
  reviewerId: "design",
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

const group: CompiledGroup = {
  id: "G1",
  level: "code",
  priority: "medium",
  summary: "Adds a second cache.",
  sourceFindingIds: ["design-1"],
  decision: "Adds a custom cache.",
  evidence: ["src/cache.ts:1-2 reimplements eviction."],
  consequence: "Two caches to maintain.",
  tradeoff: "No TTL support.",
  remedies: ["Reuse the existing cache."],
  contradictions: [],
};

function input(groups: CompiledGroup[], runName?: string): ReportInput {
  return {
    prepared,
    runName,
    reviewerResults: [{ reviewerId: "design", status: "completed", findings: groups.length > 0 ? [finding] : [] }],
    compile: { compiled: { groups } },
    sessions: [],
  };
}

function report(groups: CompiledGroup[], runName?: string): string {
  return renderReport(input(groups, runName));
}

// A full run: a finding with an unverified location, a structure item, a failed reviewer and session costs.
function fullInput(): ReportInput {
  return {
    ...input([{ ...group, cause: "No shared cache module." }], "brave-otter-k7m"),
    intent: {
      outcome: "Cache account settings.",
      requirements: [],
      authorDesign: [],
      otherGoals: ["Rename the settings loader."],
      assumptions: [],
      reach: { level: "extension", reason: "Adds a cache to an existing loader." },
      pullRequest: { number: 42, url: "https://github.com/acme/app/pull/42", headCommit: "a".repeat(40) },
    },
    reviewerResults: [
      { reviewerId: "design", status: "completed", findings: [{ ...finding, locationNote: "file has 1 line", assumptions: ["Settings change rarely."] }] },
      { reviewerId: "defects", status: "failed", error: "timed out after 1200s" },
    ],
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
      { name: "intent", turns: 2, tokens: 1000, costUsd: 0.1 },
      { name: "design", turns: 4, tokens: 2000, costUsd: 0.2 },
    ],
    reviewerSetup: "claude-opus-5-5 · medium effort",
  } as unknown as ReportInput;
}

describe("report", () => {
  test("explains how to read the review when it has findings", () => {
    expect(report([group])).toContain(READING_GUIDE);
  });

  test("names the run in the header, so a saved report says which run to label", () => {
    expect(report([group], "brave-otter-k7m")).toContain("0 commits. Run brave-otter-k7m.");
    expect(report([group])).not.toContain("Run ");
  });

  test("leaves the guide out when there is nothing to act on", () => {
    expect(report([])).not.toContain("How to read this review");
  });
});

describe("markdown report", () => {
  test("shows a finding's tags, fields and locations", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("### 1. Adds a second cache.\n\n`code` · `medium` · raised by design\n");
    expect(markdown).toContain("**Cause:** No shared cache module.");
    expect(markdown).toContain("**Locations:** `src/cache.ts:1-2` (unverified: file has 1 line)");
    expect(markdown).toContain("**Assumptions:**\n\n- Settings change rarely.");
  });

  test("lists sessions with results and costs", () => {
    const markdown = renderReport(fullInput());
    expect(markdown).toContain("Reviewers: claude-opus-5-5 · medium effort\n\n- intent: done · ~$0.10\n- design: 1 finding · ~$0.20\n- defects: failed\n");
    expect(markdown).toContain("Estimated total: ~$0.30");
  });
});

describe("findings marked intentional earlier", () => {
  const setAside = {
    group: { ...group, summary: "Keeps a second cache." },
    earlier: { runName: "brave-otter-k7m", summary: "Adds a second cache.", decision: "Adds a custom cache.", note: "Deferred." },
  };
  const withSetAside = (): ReportInput => ({ ...input([]), compile: { compiled: { groups: [] }, setAside: [setAside] } });

  test("lists them apart from the numbered findings, with the earlier run and note", () => {
    const markdown = renderReport(withSetAside());
    expect(markdown).toContain("1 more matched decisions marked intentional earlier.");
    expect(markdown).toContain("## Marked intentional earlier");
    expect(markdown).toContain('- Keeps a second cache. Matches "Adds a second cache." from run brave-otter-k7m. Note: Deferred.');
    expect(markdown).not.toContain("## Findings");
  });

  test("writes them to their own YAML key", () => {
    const yaml = Bun.YAML.parse(renderReportYaml(withSetAside())) as Record<string, any>;
    expect(yaml.findings).toEqual([]);
    expect(yaml.marked_intentional_earlier).toEqual([
      { summary: "Keeps a second cache.", earlier_run: "brave-otter-k7m", earlier_summary: "Adds a second cache.", note: "Deferred." },
    ]);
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
      how_to_read: READING_GUIDE.replaceAll("**", ""),
      intent: {
        source: "from PR #42",
        outcome: "Cache account settings.",
        reach: { level: "extension", reason: "Adds a cache to an existing loader." },
        other_goals: ["Rename the settings loader."],
      },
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
          raised_by: ["design"],
          pre_existing: false,
          judgement: false,
          decision: "Adds a custom cache.",
          cause: "No shared cache module.",
          locations: ["src/cache.ts:1-2 (unverified: file has 1 line)"],
          evidence: ["src/cache.ts:1-2 reimplements eviction."],
          consequence: "Two caches to maintain.",
          alternatives: ["Reuse the existing cache."],
          tradeoff: "No TTL support.",
          assumptions: ["Settings change rarely."],
        },
      ],
      limitations: ["Reviewer defects failed: timed out after 1200s"],
      sessions: {
        reviewers: "claude-opus-5-5 · medium effort",
        list: [
          { name: "intent", result: "done", cost_usd: 0.1 },
          { name: "design", result: "1 finding", cost_usd: 0.2 },
          { name: "defects", result: "failed" },
          { name: "synthesis", result: "1 item" },
        ],
        total_cost_usd: 0.3,
      },
    });
  });

  test("leaves out empty sections and the guide when there are no findings", () => {
    const yaml = parse(input([]));
    expect(yaml.findings).toEqual([]);
    expect(yaml.how_to_read).toBeUndefined();
    expect(yaml.structure).toBeUndefined();
    expect(yaml.intent).toBeUndefined();
    expect(yaml.limitations).toEqual([]);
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
