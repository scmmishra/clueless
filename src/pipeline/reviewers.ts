import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadReviewerPrompt, type ReviewerPromptSource } from "../prompts.ts";
import { ReviewerOutputSchema, type Finding, type IntentBrief } from "../schema.ts";
import { describeChange, describeIntent } from "./context.ts";
import { checkLocation } from "./locations.ts";
import type { PreparedReview } from "./prepare.ts";

export const DEFAULT_REVIEWER_CONCURRENCY = 6;
const REVIEWER_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };

// The prompt for a reviewer lives in prompts/reviewers/<id>/. `entry` is the skill entry
// file, relative to that directory. See src/prompts.ts.
export type SkillReviewer = ReviewerPromptSource & {
  name: string;
};

// Ordered slowest first, so the slow reviewers overlap with the fast ones under the concurrency limit.
export const SKILL_REVIEWERS: readonly SkillReviewer[] = [
  { id: "97", name: "97", entry: "skills/using-97/SKILL.md" },
  { id: "code-modularity", name: "Reviewing Code Modularity", entry: "SKILL.md" },
  { id: "boring-engineering", name: "Boring Engineering", entry: "SKILL.md" },
  { id: "brooks-lint", name: "brooks-lint", entry: "skills/brooks-review/SKILL.md" },
  { id: "software-design", name: "Software Design Agent Skill", entry: "skills/software-design/SKILL.md" },
  { id: "code-simplifier", name: "Code Simplifier", entry: "agents/code-simplifier.md" },
];

export type ReviewerResult =
  | { reviewerId: string; status: "completed"; findings: Finding[]; costUsd?: number }
  | { reviewerId: string; status: "failed"; error: string };

export type RunReviewersOptions = {
  reviewers?: readonly SkillReviewer[];
  intent?: IntentBrief;
  profile?: SessionProfile;
  concurrency?: number;
  onStart?: (reviewer: SkillReviewer) => void;
  onEnd?: (result: ReviewerResult) => void;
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

function reviewRequest(reviewer: SkillReviewer, prepared: PreparedReview, intent?: IntentBrief): string {
  return [
    `You are the ${reviewer.name} reviewer for Clueless. Review the change below using the guidance in your instructions.`,
    "Question whether the implementation takes the right approach. Explore the snapshot to find existing code the change could reuse.",
    "",
    describeChange(prepared),
    "",
    describeIntent(intent),
  ].join("\n");
}

export async function runSkillReviewer(
  reviewer: SkillReviewer,
  prepared: PreparedReview,
  intent?: IntentBrief,
  profile?: SessionProfile,
): Promise<ReviewerResult> {
  const { output, costUsd } = await runSession({
    name: reviewer.id,
    systemPrompt: await loadReviewerPrompt(reviewer),
    prompt: reviewRequest(reviewer, prepared, intent),
    schema: ReviewerOutputSchema,
    effort: "high",
    limits: REVIEWER_LIMITS,
    profile,
    readableDir: prepared.snapshot.dir,
  });
  const findings = await Promise.all(
    output.findings.map(async (reviewerFinding, index) => {
      const finding: Finding = { ...reviewerFinding, id: `${reviewer.id}-${index + 1}`, reviewerId: reviewer.id };
      const locationNote = await checkLocation(prepared.snapshot.dir, finding);
      return locationNote ? { ...finding, locationNote } : finding;
    }),
  );
  return { reviewerId: reviewer.id, status: "completed", findings, costUsd };
}

export async function runSkillReviewers(
  prepared: PreparedReview,
  options: RunReviewersOptions = {},
): Promise<ReviewerResult[]> {
  const reviewers = options.reviewers ?? SKILL_REVIEWERS;
  const concurrency = options.concurrency ?? DEFAULT_REVIEWER_CONCURRENCY;
  return mapWithConcurrency(reviewers, concurrency, async (reviewer) => {
    options.onStart?.(reviewer);
    let result: ReviewerResult;
    try {
      result = await runSkillReviewer(reviewer, prepared, options.intent, options.profile);
    } catch (error) {
      result = {
        reviewerId: reviewer.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    options.onEnd?.(result);
    return result;
  });
}
