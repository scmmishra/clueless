import { z } from "zod";
import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadExpertFile, loadExpertPrompt, loadSkillPrompt } from "../prompts.ts";
import { ReviewerOutputSchema, type Finding, type IntentBrief } from "../schema.ts";
import { describeChange, describeIntent } from "./context.ts";
import { checkLocation } from "./locations.ts";
import type { PreparedReview } from "./prepare.ts";

const REVIEWER_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };
const DESIGN_LIMITS: SessionLimits = { maxTurns: 40, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 };

// A skill reviewer reads a bundled skill from prompts/reviewers/<id>/.
// An expert reads our own prompt from prompts/experts/<id>/. See src/prompts.ts.
export type Reviewer = {
  id: string;
  name: string;
  prompt: { kind: "skill"; entry: string } | { kind: "expert" };
  // Designs its own approach from the intent and the base code before it sees the branch.
  blindFirst?: boolean;
};

export type Track = {
  id: "skills" | "foundation";
  title: string;
  reviewers: readonly Reviewer[];
};

// Ordered slowest first.
export const SKILL_TRACK: Track = {
  id: "skills",
  title: "Skill review",
  reviewers: [
    { id: "97", name: "97", prompt: { kind: "skill", entry: "skills/using-97/SKILL.md" } },
    { id: "code-smells", name: "AI code smells", prompt: { kind: "expert" } },
    { id: "code-modularity", name: "Reviewing Code Modularity", prompt: { kind: "skill", entry: "SKILL.md" } },
    { id: "boring-engineering", name: "Boring Engineering", prompt: { kind: "skill", entry: "SKILL.md" } },
    { id: "brooks-lint", name: "brooks-lint", prompt: { kind: "skill", entry: "skills/brooks-review/SKILL.md" } },
    {
      id: "software-design",
      name: "Software Design Agent Skill",
      prompt: { kind: "skill", entry: "skills/software-design/SKILL.md" },
    },
    { id: "code-simplifier", name: "Code Simplifier", prompt: { kind: "skill", entry: "agents/code-simplifier.md" } },
  ],
};

// Questions the approach. It never sees the skill track's findings.
export const FOUNDATION_TRACK: Track = {
  id: "foundation",
  title: "Foundation review",
  reviewers: [
    { id: "a1-alternatives", name: "Alternatives", prompt: { kind: "expert" }, blindFirst: true },
    { id: "a2-failure-modes", name: "Failure modes", prompt: { kind: "expert" } },
  ],
};

// The tracks run one after the other to stay under rate limits.
export const TRACKS: readonly Track[] = [SKILL_TRACK, FOUNDATION_TRACK];

const BlindDesignSchema = z.object({ design: z.string().min(1) });

export type ReviewerResult =
  | { reviewerId: string; status: "completed"; findings: Finding[] }
  | { reviewerId: string; status: "failed"; error: string };

export type RunTrackOptions = {
  intent?: IntentBrief;
  profile?: SessionProfile;
  onStart?: (reviewer: Reviewer) => void;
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

// Turn 1 of a blind-first expert. It reads only the base snapshot, so the branch cannot shape the design.
async function designBlind(
  expert: Reviewer,
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  profile?: SessionProfile,
): Promise<string> {
  if (!intent) throw new Error("needs an intent brief to design before it sees the branch");
  const { output } = await runSession({
    name: `${expert.id}:design`,
    systemPrompt: await loadExpertPrompt(expert.id, { withContract: false }),
    prompt: [
      await loadExpertFile(expert.id, "turn-1.md"),
      "",
      "Your working directory is the base code before the change. The branch and its diff are not available in this turn.",
      "Return your design in the design field.",
      "",
      describeIntent(intent),
    ].join("\n"),
    schema: BlindDesignSchema,
    effort: "high",
    limits: DESIGN_LIMITS,
    profile,
    readableDir: prepared.baseSnapshot.dir,
  });
  return output.design;
}

function systemPrompt(reviewer: Reviewer): Promise<string> {
  return reviewer.prompt.kind === "skill"
    ? loadSkillPrompt({ id: reviewer.id, entry: reviewer.prompt.entry })
    : loadExpertPrompt(reviewer.id, { withContract: true });
}

async function openingLines(reviewer: Reviewer, design: string | undefined): Promise<string[]> {
  if (design) return [await loadExpertFile(reviewer.id, "turn-2.md"), "", "## Your turn 1 design", "", design];
  if (reviewer.prompt.kind === "expert") return [`Review the change below as the ${reviewer.name} expert.`];
  return [
    `You are the ${reviewer.name} reviewer for Clueless. Review the change below using the guidance in your instructions.`,
    "Question whether the implementation takes the right approach. Explore the snapshot to find existing code the change could reuse.",
  ];
}

async function reviewRequest(
  reviewer: Reviewer,
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  design: string | undefined,
): Promise<string> {
  const opening = await openingLines(reviewer, design);
  return [...opening, "", describeChange(prepared), "", describeIntent(intent)].join("\n");
}

export async function runReviewer(
  reviewer: Reviewer,
  prepared: PreparedReview,
  intent?: IntentBrief,
  profile?: SessionProfile,
): Promise<ReviewerResult> {
  const design = reviewer.blindFirst ? await designBlind(reviewer, prepared, intent, profile) : undefined;
  const { output } = await runSession({
    name: reviewer.id,
    systemPrompt: await systemPrompt(reviewer),
    prompt: await reviewRequest(reviewer, prepared, intent, design),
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
  return { reviewerId: reviewer.id, status: "completed", findings };
}

// Runs every reviewer in the track at once.
export async function runTrack(
  track: Track,
  prepared: PreparedReview,
  options: RunTrackOptions = {},
): Promise<ReviewerResult[]> {
  return mapWithConcurrency(track.reviewers, track.reviewers.length, async (reviewer) => {
    options.onStart?.(reviewer);
    let result: ReviewerResult;
    try {
      result = await runReviewer(reviewer, prepared, options.intent, options.profile);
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
