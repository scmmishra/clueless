import { join } from "node:path";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadBasePrompt, loadOutputContract, loadReviewerPrompt, loadWritingRules, type ReviewerLens } from "../prompts.ts";
import {
  LedgerReviewerOutputSchema,
  ReviewerOutputSchema,
  type AssumedSafeEntry,
  type Finding,
  type ReviewerFinding,
  type ReviewPlan,
  type Slice,
} from "../schema.ts";
import { describeChange, describePlan, MAX_INLINE_DIFF_CHARS } from "./context.ts";
import { checkLocation } from "./locations.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";
import { describeSources, GIT_TOOLS, gitHistoryServer } from "./sources.ts";

// Stage 2 of v2. Slice lenses run once per slice. Branch lenses run once, across every slice.
export type LensScope = "slice" | "branch";
export type LensId = ReviewerLens;
export type ReviewerId = LensId | "relay";
export type Lens = { id: LensId; name: string; scope: LensScope; ledger: boolean };

// Each lens reads its prompt from prompts/reviewers/<id>.md.
export const LENSES: readonly Lens[] = [
  { id: "correctness", name: "Correctness & failure", scope: "slice", ledger: true },
  { id: "contracts", name: "Contracts, intent & efficiency", scope: "slice", ledger: true },
  { id: "structure", name: "Structure & reuse", scope: "branch", ledger: false },
];

export const LENS_EFFORT: EffortLevel = "medium";
export const DEFAULT_LENS_CONCURRENCY = 10;
export const SECOND_LOOK_CHANGED_LINES = 30;
export const RETRY_TASK_PREFIX = "retry:";
const LENS_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };

const SINGLE_SLICE_GROUP = "Slice";
const BRANCH_GROUP = "Whole branch";
// Placed in the user prompt after the shared cached system prompt so finders do not self-censor around the verifier,
// while verify.ts keeps reusing the same cached prefix without inheriting this stance.
export const FINDER_STANCE =
  "Report every concrete bug, broken contract, or grounded issue you spot in the code. When a suspicion has real code evidence behind it, include it and state what you checked and what you assumed, rather than holding back a borderline call.";

export const LEDGER_STANCE =
  "As you audit each file, build your `assumedSafe` ledger of concrete, falsifiable invariants for the paths you leave unflagged, covering state transitions, concurrency, validation, error and rollback paths, security boundaries, and contracts. Keep each field to one short sentence. Whenever checking `whyAssumedSafe` reveals a reachable path where the invariant fails, promote it into `findings` instead of `assumedSafe`.";

// The lenses with these ids, in LENSES order. Throws on an unknown name.
export function selectLenses(names: readonly string[]): Lens[] {
  const unknown = names.filter((name) => !LENSES.some((lens) => lens.id === name));
  if (unknown.length > 0) {
    throw new Error(`Unknown lens ${unknown.join(", ")}. Choose from ${LENSES.map((lens) => lens.id).join(", ")}.`);
  }
  return LENSES.filter((lens) => names.includes(lens.id));
}

// One review session. Slice tasks carry their slice, and their slice diff when the branch has several slices.
export type ReviewTask = { id: string; label: string; group: string; lens: Lens; slice?: Slice; diffPath?: string };

export function buildReviewTasks(
  plan: ReviewPlan,
  options: { lenses?: readonly Lens[]; sliceDiffs?: ReadonlyMap<string, string>; idPrefix?: string } = {},
): ReviewTask[] {
  if (plan.slices.length === 0) return [];
  const lenses = options.lenses ?? LENSES;
  const prefix = options.idPrefix ?? "";
  // With one slice, the slice is the branch, so ids and groups need no slice name.
  const single = plan.slices.length === 1;
  const sliceTasks = plan.slices.flatMap((slice) =>
    lenses
      .filter((lens) => lens.scope === "slice")
      .map((lens) => ({
        id: `${prefix}${single ? lens.id : `slice:${slice.id}:${lens.id}`}`,
        label: lens.id,
        group: single ? SINGLE_SLICE_GROUP : slice.name,
        lens,
        slice,
        diffPath: options.sliceDiffs?.get(slice.id),
      })),
  );
  const branchTasks = lenses
    .filter((lens) => lens.scope === "branch")
    .map((lens) => ({ id: `${prefix}${lens.id}`, label: lens.id, group: BRANCH_GROUP, lens }));
  return [...sliceTasks, ...branchTasks];
}

// The same text for every review session in a run, byte for byte, so the API caches it once. Verifiers reuse it too.
// Everything that differs between tasks goes in the first message instead.
export function sharedV2ReviewPrompt(prepared: PreparedReview, plan: ReviewPlan | undefined, diff: string): string {
  const parts = [
    loadBasePrompt(),
    loadOutputContract(),
    loadWritingRules(),
    describeChange(prepared, diff),
    describeSources({ baseDir: prepared.baseSnapshot.dir, dependencyDirs: prepared.dependencyDirs }),
    describePlan(plan),
  ];
  return `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;
}

export function lensRequest(task: ReviewTask): string {
  const { slice } = task;
  const scope = slice
    ? [
        `Review the slice "${slice.name}". ${slice.summary}`,
        "",
        "You own these changed files:",
        ...slice.files.map((path) => `- ${path}`),
        ...(slice.contextFiles.length > 0
          ? ["", "Read these related tests and docs as context:", ...slice.contextFiles.map((path) => `- ${path}`)]
          : []),
        ...(task.diffPath
          ? [
              "",
              `Read this slice's diff at ${task.diffPath} first. You may still read callers, base code and dependencies anywhere in the readable sources.`,
            ]
          : []),
      ]
    : ["Review the whole branch, across every slice. Use the change map and the diff in the system prompt."];
  return [
    loadReviewerPrompt(task.lens.id).trimEnd(),
    "",
    ...scope,
    "",
    ...(task.lens.ledger ? [LEDGER_STANCE, ""] : []),
    FINDER_STANCE,
  ].join("\n");
}

export type LensResult =
  | {
      taskId: string;
      reviewerId: ReviewerId;
      sliceId?: string;
      status: "completed";
      findings: Finding[];
      assumedSafe?: AssumedSafeEntry[];
    }
  | { taskId: string; reviewerId: ReviewerId; sliceId?: string; status: "failed"; error: string };

export type LensAssumedSafeEntry = AssumedSafeEntry & { taskId: string; reviewerId: ReviewerId; sliceId?: string };

export function collectLensFindings(results: readonly LensResult[]): Finding[] {
  return results.flatMap((result) => (result.status === "completed" ? result.findings : []));
}

export function collectAssumedSafe(results: readonly LensResult[]): LensAssumedSafeEntry[] {
  return results.flatMap((result) =>
    result.status === "completed"
      ? (result.assumedSafe ?? []).map((entry) => ({
          ...entry,
          taskId: result.taskId,
          reviewerId: result.reviewerId,
          ...(result.sliceId ? { sliceId: result.sliceId } : {}),
        }))
      : [],
  );
}

// An empty pass on a reviewable branch needs a second blind pass to confirm the code is actually clean.
export function shouldRetryEmptyReview(results: readonly LensResult[]): boolean {
  return results.length > 0 && results.every((result) => result.status === "completed" && result.findings.length === 0);
}

export type LensSession = {
  sharedPrompt: string;
  profile?: SessionProfile;
  // Set on the first task only. Its first reply means the shared prompt is cached.
  onFirstReply?: () => void;
};

export type RunLensesOptions = {
  // Defaults to every lens.
  lenses?: readonly Lens[];
  sliceDiffs?: ReadonlyMap<string, string>;
  // Prefix prepended to task ids, such as "retry:" on an empty-review blind retry.
  idPrefix?: string;
  // Skips single-task cache warmup when an earlier pass already warmed the shared prompt.
  skipWarmup?: boolean;
  profile?: SessionProfile;
  // Defaults to DEFAULT_LENS_CONCURRENCY.
  concurrency?: number;
  onStart?: (task: ReviewTask) => void;
  onEnd?: (task: ReviewTask, result: LensResult) => void;
  // Replaces the review session. Tests use it.
  runTask?: (task: ReviewTask, session: LensSession) => Promise<LensResult>;
};

// Counts added and removed lines per destination path in a unified diff.
export function countChangedLinesByFile(diff: string): Map<string, number> {
  const counts = new Map<string, number>();
  let currentFile: string | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentFile = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const raw = line.slice(4);
      if (raw === "/dev/null") {
        currentFile = undefined;
      } else {
        const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
        currentFile = unquoted.startsWith("b/") ? unquoted.slice(2) : unquoted;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (inHunk && currentFile !== undefined && (line.startsWith("+") || line.startsWith("-"))) {
      counts.set(currentFile, (counts.get(currentFile) ?? 0) + 1);
    }
  }
  return counts;
}

// Triggers one cached second look on slice lenses when owned files went unopened and the change warrants reading them.
export function buildSecondLookPrompt(params: {
  task: ReviewTask;
  findingsCount: number;
  openedFiles: ReadonlySet<string>;
  deletedFiles: ReadonlySet<string>;
  changedLines: ReadonlyMap<string, number>;
  diffInlined: boolean;
}): string | undefined {
  const { task, findingsCount, openedFiles, deletedFiles, changedLines, diffInlined } = params;
  if (!task.slice) return undefined;
  const owned = task.slice.files.filter((file) => !deletedFiles.has(file));
  if (owned.length === 0) return undefined;
  const unopened = owned.filter((file) => !openedFiles.has(file));
  if (unopened.length === 0) return undefined;

  const openedAnyOwned = unopened.length < owned.length;
  const largeUnopened = unopened.filter((file) => (changedLines.get(file) ?? 0) >= SECOND_LOOK_CHANGED_LINES);
  const needsAllUnopened = !diffInlined || (findingsCount === 0 && !openedAnyOwned);
  if (!needsAllUnopened && largeUnopened.length === 0) return undefined;

  const filesToInspect = needsAllUnopened ? unopened : largeUnopened;
  return [
    "Before finishing, take a second look at the owned files you did not open with Read:",
    ...filesToInspect.map((file) => `- ${file}`),
    "",
    "Read each of these files in full, along with any callers or helpers they touch, to make sure you did not miss a bug, broken contract, or edge case.",
    task.lens.ledger
      ? "Return only additional findings and `assumedSafe` entries for the files you inspect now. Your results from the first pass are already kept. Return empty lists if nothing new turns up."
      : "Return only additional findings you uncover now. Your findings from the first pass are already kept. Return an empty list if nothing new turns up.",
  ].join("\n");
}

function mergePassFindings(first: readonly ReviewerFinding[], second: readonly ReviewerFinding[]): ReviewerFinding[] {
  if (second.length === 0) return [...first];
  const key = (finding: ReviewerFinding) =>
    `${finding.file}:${finding.lines.start}-${finding.lines.end}:${finding.challengedDecision}`;
  const seen = new Set(first.map(key));
  return [...first, ...second.filter((finding) => !seen.has(key(finding)))];
}

function mergeAssumedSafe(first: readonly AssumedSafeEntry[], second: readonly AssumedSafeEntry[]): AssumedSafeEntry[] {
  if (second.length === 0) return [...first];
  const key = (entry: AssumedSafeEntry) => `${entry.location}:${entry.claim}`;
  const seen = new Set(first.map(key));
  return [...first, ...second.filter((entry) => !seen.has(key(entry)))];
}

function taskRef(task: ReviewTask) {
  return { taskId: task.id, reviewerId: task.lens.id, ...(task.slice ? { sliceId: task.slice.id } : {}) };
}

function lensTaskRunner(prepared: PreparedReview, diff: string) {
  const diffInlined = diff.length <= MAX_INLINE_DIFF_CHARS;
  const changedLines = countChangedLinesByFile(diff);
  const deletedFiles = new Set(
    prepared.changedFiles.filter((file) => file.status === "deleted").map((file) => file.path),
  );
  return async (task: ReviewTask, session: LensSession): Promise<LensResult> => {
    const baseSession = {
      name: task.id,
      systemPrompt: session.sharedPrompt,
      prompt: lensRequest(task),
      onFirstReply: session.onFirstReply,
      followUp: task.slice
        ? (firstOutput: { findings: readonly ReviewerFinding[] }, { openedFiles }: { openedFiles: ReadonlySet<string> }) =>
            buildSecondLookPrompt({
              task,
              findingsCount: firstOutput.findings.length,
              openedFiles,
              deletedFiles,
              changedLines,
              diffInlined,
            })
        : undefined,
      effort: LENS_EFFORT,
      limits: LENS_LIMITS,
      profile: session.profile,
      readableDir: prepared.snapshot.dir,
      alsoReadable: [prepared.baseSnapshot.dir, ...prepared.dependencyDirs],
      extraTools: { servers: gitHistoryServer(prepared.repoPath, prepared.refs.currentCommit), names: GIT_TOOLS },
    };
    let combined: ReviewerFinding[];
    let assumedSafe: AssumedSafeEntry[] | undefined;
    if (task.lens.ledger) {
      const { output, followUpOutput } = await runSession({ ...baseSession, schema: LedgerReviewerOutputSchema });
      combined = mergePassFindings(output.findings, followUpOutput?.findings ?? []);
      assumedSafe = mergeAssumedSafe(output.assumedSafe ?? [], followUpOutput?.assumedSafe ?? []);
    } else {
      const { output, followUpOutput } = await runSession({ ...baseSession, schema: ReviewerOutputSchema });
      combined = mergePassFindings(output.findings, followUpOutput?.findings ?? []);
    }
    // Task ids are unique in a run, so finding ids are too, even when two slices run the same lens.
    const findings = await Promise.all(
      combined.map(async (reviewerFinding, index) => {
        const finding: Finding = { ...reviewerFinding, id: `${task.id}-${index + 1}`, reviewerId: task.lens.id };
        const locationNote = await checkLocation(prepared.snapshot.dir, finding);
        return locationNote ? { ...finding, locationNote } : finding;
      }),
    );
    return { ...taskRef(task), status: "completed", findings, ...(assumedSafe ? { assumedSafe } : {}) };
  };
}

// Runs task on every item, with at most limit calls in flight. Results keep the order of items.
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

// Runs the tasks from one queue. Requests sent before the shared prompt is cached all miss the cache, so the first
// task goes alone. The others wait for its first reply, or for it to end.
export async function runLenses(
  prepared: PreparedReview,
  plan: ReviewPlan,
  options: RunLensesOptions = {},
): Promise<{ results: LensResult[]; sharedPrompt: string }> {
  const diff = await Bun.file(join(prepared.snapshot.dir, DIFF_PATH)).text();
  const sharedPrompt = sharedV2ReviewPrompt(prepared, plan, diff);
  const tasks = buildReviewTasks(plan, {
    lenses: options.lenses,
    sliceDiffs: options.sliceDiffs,
    idPrefix: options.idPrefix,
  });
  const runTask = options.runTask ?? lensTaskRunner(prepared, diff);
  const [first] = tasks;
  const { promise: cached, resolve: markCached } = Promise.withResolvers<void>();
  if (options.skipWarmup) markCached();
  const results = await mapWithConcurrency(tasks, options.concurrency ?? DEFAULT_LENS_CONCURRENCY, async (task) => {
    const warming = !options.skipWarmup && task === first;
    options.onStart?.(task);
    if (!warming) await cached;
    let result: LensResult;
    try {
      result = await runTask(task, {
        sharedPrompt,
        profile: options.profile,
        ...(warming ? { onFirstReply: markCached } : {}),
      });
    } catch (error) {
      result = { ...taskRef(task), status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    if (warming) markCached();
    options.onEnd?.(task, result);
    return result;
  });
  return { results, sharedPrompt };
}
