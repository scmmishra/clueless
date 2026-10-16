import { z } from "zod";
import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadExpertFile, loadExpertPrompt } from "../prompts.ts";
import { ReviewerOutputSchema, type Finding, type IntentBrief } from "../schema.ts";
import { describeChange, describeIntent } from "./context.ts";
import { checkLocation } from "./locations.ts";
import type { PreparedReview } from "./prepare.ts";

const REVIEWER_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };
const DESIGN_LIMITS: SessionLimits = { maxTurns: 40, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 };

// The prompt for an expert lives in prompts/experts/<id>/. See src/prompts.ts.
export type Expert = {
  id: string;
  name: string;
  // Designs its own approach from the intent and the base code before it sees the branch.
  blindFirst?: boolean;
};

// A1 runs two sessions in a row, so it goes first.
export const EXPERTS: readonly Expert[] = [
  { id: "a1-alternatives", name: "Alternatives", blindFirst: true },
  { id: "a2-failure-modes", name: "Failure modes" },
  { id: "c1-defensiveness", name: "Defensiveness" },
  { id: "c2-yagni", name: "YAGNI" },
  { id: "c3-abstractions", name: "Abstractions" },
  { id: "c4-reuse", name: "Reuse" },
  { id: "c5-cohesion", name: "Cohesion and elegance" },
];

export const DEFAULT_REVIEWER_CONCURRENCY = EXPERTS.length;

const BlindDesignSchema = z.object({ design: z.string().min(1) });

export type ReviewerResult =
  | { reviewerId: string; status: "completed"; findings: Finding[] }
  | { reviewerId: string; status: "failed"; error: string };

export type RunReviewersOptions = {
  experts?: readonly Expert[];
  intent?: IntentBrief;
  profile?: SessionProfile;
  concurrency?: number;
  onStart?: (expert: Expert) => void;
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
  expert: Expert,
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

async function reviewRequest(
  expert: Expert,
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  design: string | undefined,
): Promise<string> {
  const opening = design
    ? [await loadExpertFile(expert.id, "turn-2.md"), "", "## Your turn 1 design", "", design, ""]
    : [`Review the change below as the ${expert.name} expert.`, ""];
  return [...opening, describeChange(prepared), "", describeIntent(intent)].join("\n");
}

export async function runExpert(
  expert: Expert,
  prepared: PreparedReview,
  intent?: IntentBrief,
  profile?: SessionProfile,
): Promise<ReviewerResult> {
  const design = expert.blindFirst ? await designBlind(expert, prepared, intent, profile) : undefined;
  const { output } = await runSession({
    name: expert.id,
    systemPrompt: await loadExpertPrompt(expert.id, { withContract: true }),
    prompt: await reviewRequest(expert, prepared, intent, design),
    schema: ReviewerOutputSchema,
    effort: "high",
    limits: REVIEWER_LIMITS,
    profile,
    readableDir: prepared.snapshot.dir,
  });
  const findings = await Promise.all(
    output.findings.map(async (expertFinding, index) => {
      const finding: Finding = { ...expertFinding, id: `${expert.id}-${index + 1}`, reviewerId: expert.id };
      const locationNote = await checkLocation(prepared.snapshot.dir, finding);
      return locationNote ? { ...finding, locationNote } : finding;
    }),
  );
  return { reviewerId: expert.id, status: "completed", findings };
}

export async function runExperts(
  prepared: PreparedReview,
  options: RunReviewersOptions = {},
): Promise<ReviewerResult[]> {
  const experts = options.experts ?? EXPERTS;
  const concurrency = options.concurrency ?? DEFAULT_REVIEWER_CONCURRENCY;
  return mapWithConcurrency(experts, concurrency, async (expert) => {
    options.onStart?.(expert);
    let result: ReviewerResult;
    try {
      result = await runExpert(expert, prepared, options.intent, options.profile);
    } catch (error) {
      result = {
        reviewerId: expert.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    options.onEnd?.(result);
    return result;
  });
}
