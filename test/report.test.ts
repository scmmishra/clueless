import { describe, expect, test } from "bun:test";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import { READING_GUIDE, renderReport, type ReportInput } from "../src/report.ts";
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

function report(groups: CompiledGroup[], runName?: string): string {
  const input: ReportInput = {
    prepared,
    runName,
    reviewerResults: [{ reviewerId: "design", status: "completed", findings: groups.length > 0 ? [finding] : [] }],
    compile: { compiled: { groups } },
    sessions: [],
  };
  return renderReport(input);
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
