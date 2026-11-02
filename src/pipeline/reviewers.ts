import { z } from "zod";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_PROFILE, runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { isCodexModel } from "../codex.ts";
import { join } from "node:path";
import {
  EXPERT_SYSTEM_FILE,
  loadBasePrompt,
  loadExpertFile,
  loadExpertPrompt,
  loadOutputContract,
  loadWritingRules,
} from "../prompts.ts";
import { ReviewerOutputSchema, type Finding, type IntentBrief } from "../schema.ts";
import { describeChange, describeIntent } from "./context.ts";
import { describeSources, GIT_TOOLS, gitHistoryServer } from "./sources.ts";
import { checkLocation } from "./locations.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";

const REVIEWER_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };
const DESIGN_LIMITS: SessionLimits = { maxTurns: 40, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 };
// Applies to the review sessions and the blind design turn.
export const REVIEWER_EFFORT: EffortLevel = "medium";

// Approach reviewers judge the whole change, generalists are broad, and specialists go deep on one concern.
export type ReviewerLayer = "approach" | "generalist" | "specialist";

export const LAYER_NAMES: Record<ReviewerLayer, string> = {
  approach: "Approach",
  generalist: "Generalists",
  specialist: "Specialists",
};

// Each reviewer reads its prompt from prompts/experts/<id>/. See src/prompts.ts.
export type Reviewer = {
  id: string;
  name: string;
  layer: ReviewerLayer;
  // Designs its own approach from the intent and the base code before it sees the branch.
  blindFirst?: boolean;
};

// Grouped by layer, and ordered slowest first within the list, so the reviewers that wait for a free slot are the quick
// ones. The generalists overlap the specialists on purpose. See prompts/experts/<id>/system.md.
export const REVIEWERS: readonly Reviewer[] = [
  { id: "alternatives", name: "Alternatives", layer: "approach", blindFirst: true },
  { id: "failure-modes", name: "Failure modes", layer: "approach" },
  { id: "codebase-health", name: "Codebase health", layer: "generalist" },
  { id: "defects", name: "Defects", layer: "generalist" },
  { id: "design", name: "Design", layer: "generalist" },
  { id: "reuse", name: "Reuse", layer: "specialist" },
  { id: "structure", name: "Structure", layer: "specialist" },
  { id: "efficiency", name: "Efficiency", layer: "specialist" },
  { id: "contracts", name: "Contracts", layer: "specialist" },
  { id: "defensiveness", name: "Defensiveness", layer: "specialist" },
  { id: "intent-fit", name: "Intent fit", layer: "specialist" },
  { id: "readability", name: "Readability", layer: "specialist" },
  { id: "slop", name: "Slop", layer: "specialist" },
];

// A layer is named by its key or its display name, so "generalist" and "generalists" both work.
function layerOf(name: string): ReviewerLayer | undefined {
  return (Object.keys(LAYER_NAMES) as ReviewerLayer[]).find(
    (layer) => layer === name || LAYER_NAMES[layer].toLowerCase() === name.toLowerCase(),
  );
}

// The reviewers with these ids, or in these layers, in REVIEWERS order. Throws on an unknown name.
export function selectReviewers(names: readonly string[]): Reviewer[] {
  const layers = new Set(names.flatMap((name) => layerOf(name) ?? []));
  const unknown = names.filter((name) => !layerOf(name) && !REVIEWERS.some((reviewer) => reviewer.id === name));
  if (unknown.length > 0) {
    const choices = [...Object.values(LAYER_NAMES).map((name) => name.toLowerCase()), ...REVIEWERS.map((reviewer) => reviewer.id)];
    throw new Error(`Unknown reviewer or layer ${unknown.join(", ")}. Choose from ${choices.join(", ")}.`);
  }
  return REVIEWERS.filter((reviewer) => names.includes(reviewer.id) || layers.has(reviewer.layer));
}

// Every reviewer runs at once by default, so the run takes as long as its slowest reviewer. --concurrency lowers it
// when a run hits rate limits.
export const REVIEWER_CONCURRENCY = REVIEWERS.length;

const BlindDesignSchema = z.object({ design: z.string().min(1) });

export type ReviewerResult =
  | { reviewerId: string; status: "completed"; findings: Finding[] }
  | { reviewerId: string; status: "failed"; error: string };

export type RunReviewersOptions = {
  // Defaults to every reviewer.
  reviewers?: readonly Reviewer[];
  intent?: IntentBrief;
  profile?: SessionProfile;
  // Defaults to REVIEWER_CONCURRENCY.
  concurrency?: number;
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
    systemPrompt: loadExpertPrompt(expert.id, { withContract: false }),
    prompt: [
      loadExpertFile(expert.id, "turn-1.md"),
      "",
      "Your working directory is the base code before the change. The branch and its diff are not available in this turn.",
      "Return your design in the design field.",
      "",
      // The author's design describes the branch, so turn 1 must not see it.
      describeIntent({ ...intent, authorDesign: [] }),
    ].join("\n"),
    schema: BlindDesignSchema,
    effort: REVIEWER_EFFORT,
    limits: DESIGN_LIMITS,
    profile,
    readableDir: prepared.baseSnapshot.dir,
  });
  return output.design;
}

// The same text for every reviewer in a run, byte for byte, so the API caches it once and each reviewer reads it from
// the cache. Everything that differs between reviewers goes in the first message instead.
export function sharedReviewPrompt(
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  diff: string,
  gitHistory = true,
): string {
  const parts = [
    loadBasePrompt(),
    loadOutputContract(),
    loadWritingRules(),
    describeChange(prepared, diff),
    describeSources({ baseDir: prepared.baseSnapshot.dir, dependencyDirs: prepared.dependencyDirs, gitHistory }),
    describeIntent(intent),
  ];
  return `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;
}

export function reviewRequest(reviewer: Reviewer, design: string | undefined): string {
  const opening = design
    ? [loadExpertFile(reviewer.id, "turn-2.md"), "", "## Your turn 1 design", "", design]
    : [`Review the change described in the system prompt as the ${reviewer.name} reviewer.`];
  return [loadExpertFile(reviewer.id, EXPERT_SYSTEM_FILE).trimEnd(), "", ...opening].join("\n");
}

// The git history tools run in process, which only Claude sessions support.
function hasGitHistory(profile: SessionProfile | undefined): boolean {
  return !isCodexModel((profile ?? DEFAULT_PROFILE).model);
}

export type ReviewerSession = {
  sharedPrompt: string;
  intent?: IntentBrief;
  profile?: SessionProfile;
  // Resolves once the shared prompt is cached. The review session waits for it, the blind design turn does not.
  cached: Promise<void>;
  onFirstReply?: () => void;
};

export async function runReviewer(
  reviewer: Reviewer,
  prepared: PreparedReview,
  session: ReviewerSession,
): Promise<ReviewerResult> {
  const { intent, profile } = session;
  const gitHistory = hasGitHistory(profile);
  const design = reviewer.blindFirst ? await designBlind(reviewer, prepared, intent, profile) : undefined;
  await session.cached;
  const { output } = await runSession({
    name: reviewer.id,
    systemPrompt: session.sharedPrompt,
    prompt: reviewRequest(reviewer, design),
    onFirstReply: session.onFirstReply,
    schema: ReviewerOutputSchema,
    effort: REVIEWER_EFFORT,
    limits: REVIEWER_LIMITS,
    profile,
    readableDir: prepared.snapshot.dir,
    alsoReadable: [prepared.baseSnapshot.dir, ...prepared.dependencyDirs],
    ...(gitHistory
      ? { extraTools: { servers: gitHistoryServer(prepared.repoPath, prepared.refs.currentCommit), names: GIT_TOOLS } }
      : {}),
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

// Runs the reviewers from one queue. A reviewer starts as soon as another finishes.
// Requests sent before the shared prompt is cached all miss the cache, so the first reviewer without a blind design
// turn goes alone. The others' review sessions wait for its first reply, or for it to end.
export async function runReviewers(
  prepared: PreparedReview,
  options: RunReviewersOptions = {},
): Promise<ReviewerResult[]> {
  const reviewers = options.reviewers ?? REVIEWERS;
  const diff = await Bun.file(join(prepared.snapshot.dir, DIFF_PATH)).text();
  const sharedPrompt = sharedReviewPrompt(prepared, options.intent, diff, hasGitHistory(options.profile));
  const first = reviewers.find((reviewer) => !reviewer.blindFirst);
  const { promise: cached, resolve: markCached } = Promise.withResolvers<void>();
  if (!first) markCached();
  const session = { sharedPrompt, intent: options.intent, profile: options.profile };
  // The first reviewer goes to the front of the queue. Results keep the panel order.
  const queue = first ? [first, ...reviewers.filter((reviewer) => reviewer !== first)] : reviewers;
  const results = await mapWithConcurrency(queue, options.concurrency ?? REVIEWER_CONCURRENCY, async (reviewer) => {
    options.onStart?.(reviewer);
    const warming = reviewer === first;
    let result: ReviewerResult;
    try {
      result = await runReviewer(reviewer, prepared, {
        ...session,
        cached: warming ? Promise.resolve() : cached,
        ...(warming ? { onFirstReply: markCached } : {}),
      });
    } catch (error) {
      result = {
        reviewerId: reviewer.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (warming) markCached();
    options.onEnd?.(result);
    return result;
  });
  return reviewers.map((reviewer) => results[queue.indexOf(reviewer)] as ReviewerResult);
}
