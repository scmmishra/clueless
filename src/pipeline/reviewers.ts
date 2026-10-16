import type { ReviewerPromptSource } from "../prompts.ts";
import type { Finding } from "../schema.ts";
import type { PreparedReview } from "./prepare.ts";

export const DEFAULT_REVIEWER_CONCURRENCY = 3;

// The prompt for a reviewer lives in prompts/reviewers/<id>/. `entry` is the skill entry
// file, relative to that directory. See src/prompts.ts.
export type SkillReviewer = ReviewerPromptSource & {
  name: string;
};

export const SKILL_REVIEWERS: readonly SkillReviewer[] = [
  { id: "brooks-lint", name: "brooks-lint", entry: "skills/brooks-review/SKILL.md" },
  { id: "software-design", name: "Software Design Agent Skill", entry: "skills/software-design/SKILL.md" },
  { id: "boring-engineering", name: "Boring Engineering", entry: "SKILL.md" },
  { id: "code-modularity", name: "Reviewing Code Modularity", entry: "SKILL.md" },
  { id: "97", name: "97", entry: "skills/using-97/SKILL.md" },
  { id: "code-simplifier", name: "Code Simplifier", entry: "agents/code-simplifier.md" },
];

export type ReviewerResult =
  | { reviewerId: string; status: "completed"; findings: Finding[] }
  | { reviewerId: string; status: "failed"; error: string };

export type RunReviewersOptions = {
  reviewers?: readonly SkillReviewer[];
  concurrency?: number;
  onProgress?: (message: string) => void;
};

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`concurrency must be a positive integer, got ${limit}`);
  }
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Stub: returns no findings. Does not start an Agent SDK session.
export async function runSkillReviewer(
  reviewer: SkillReviewer,
  _prepared: PreparedReview,
): Promise<ReviewerResult> {
  return { reviewerId: reviewer.id, status: "completed", findings: [] };
}

export async function runSkillReviewers(
  prepared: PreparedReview,
  options: RunReviewersOptions = {},
): Promise<ReviewerResult[]> {
  const reviewers = options.reviewers ?? SKILL_REVIEWERS;
  const concurrency = options.concurrency ?? DEFAULT_REVIEWER_CONCURRENCY;
  return mapWithConcurrency(reviewers, concurrency, async (reviewer) => {
    options.onProgress?.(`Reviewing with ${reviewer.name}`);
    try {
      return await runSkillReviewer(reviewer, prepared);
    } catch (error) {
      return {
        reviewerId: reviewer.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}
