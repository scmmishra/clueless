import type { CompiledFindings } from "./schema.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult } from "./pipeline/reviewers.ts";

export type ReportInput = {
  prepared: PreparedReview;
  reviewerResults: readonly ReviewerResult[];
  compiled: CompiledFindings;
};

export function renderReport({ prepared, reviewerResults, compiled }: ReportInput): string {
  const { refs } = prepared;
  const lines = [
    "# clueless review",
    "",
    `Reviewed ${refs.currentBranch} (${refs.currentCommit.slice(0, 7)}) against ${refs.baseBranch} (merge base ${refs.mergeBase.slice(0, 7)}).`,
    "",
    "## Excluded changed files",
    ...listOrNone(prepared.excludedChangedFiles.map((entry) => `${entry.path} (${entry.reason})`)),
    "",
    "## Reviewers",
    ...reviewerResults.map((result) =>
      result.status === "completed"
        ? `- ${result.reviewerId}: completed, ${result.findings.length} findings`
        : `- ${result.reviewerId}: failed, ${result.error}`,
    ),
    "",
    "## Findings",
    ...listOrNone(
      compiled.groups.map(
        (group) => `${group.summary} (sources: ${group.sourceFindingIds.join(", ")})`,
      ),
    ),
  ];
  return `${lines.join("\n")}\n`;
}

function listOrNone(items: readonly string[]): string[] {
  return items.length === 0 ? ["- None"] : items.map((item) => `- ${item}`);
}
