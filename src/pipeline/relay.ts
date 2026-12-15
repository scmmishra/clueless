import { DEFAULT_PROFILE, providerForModel, runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadRelayPrompt } from "../prompts.ts";
import { ReviewerOutputSchema, type Finding, type ReviewPlan, type Slice } from "../schema.ts";
import {
  collectAssumedSafe,
  DEFAULT_LENS_CONCURRENCY,
  LENS_EFFORT,
  mapWithConcurrency,
  type LensAssumedSafeEntry,
  type LensResult,
} from "./lenses.ts";
import { checkLocation } from "./locations.ts";
import type { PreparedReview } from "./prepare.ts";
import { GIT_TOOLS, gitHistoryServer } from "./sources.ts";

export const RELAY_REVIEWER_ID = "relay" as const;

const RELAY_LIMITS: SessionLimits = { maxTurns: 60, maxBudgetUsd: 5, timeoutMs: 20 * 60_000 };
const SINGLE_SLICE_GROUP = "Slice";

export type RelayTask = { id: string; label: string; group: string; slice: Slice; diffPath?: string };

export function buildRelayTasks(
  plan: ReviewPlan,
  options: { sliceDiffs?: ReadonlyMap<string, string> } = {},
): RelayTask[] {
  if (plan.slices.length === 0) return [];
  const single = plan.slices.length === 1;
  return plan.slices.map((slice) => ({
    id: single ? RELAY_REVIEWER_ID : `slice:${slice.id}:${RELAY_REVIEWER_ID}`,
    label: RELAY_REVIEWER_ID,
    group: single ? SINGLE_SLICE_GROUP : slice.name,
    slice,
    diffPath: options.sliceDiffs?.get(slice.id),
  }));
}

export function quietFilesForSlice(
  slice: Slice,
  pass1Findings: readonly Finding[],
  deletedFiles: ReadonlySet<string>,
): string[] {
  const cited = new Set(pass1Findings.map((finding) => finding.file));
  return slice.files.filter((file) => !deletedFiles.has(file) && !cited.has(file));
}

export function pass1FindingsForSlice(slice: Slice, pass1Results: readonly LensResult[]): Finding[] {
  const sliceFiles = new Set(slice.files);
  return pass1Results.flatMap((result) => {
    if (result.status !== "completed") return [];
    if (result.sliceId !== undefined) return result.sliceId === slice.id ? result.findings : [];
    return result.findings.filter((finding) => sliceFiles.has(finding.file));
  });
}

export function pass1LedgerForSlice(slice: Slice, pass1Results: readonly LensResult[]): LensAssumedSafeEntry[] {
  return collectAssumedSafe(pass1Results).filter((entry) => entry.sliceId === slice.id);
}

export function relayRequest(
  task: RelayTask,
  context: {
    quietFiles: readonly string[];
    pass1Findings: readonly Finding[];
    assumedSafe: readonly LensAssumedSafeEntry[];
  },
): string {
  const scope = [
    `Verify the invariants and review quiet files for the slice "${task.slice.name}". ${task.slice.summary}`,
    "",
    "You own these changed files:",
    ...task.slice.files.map((path) => `- ${path}`),
    ...(task.slice.contextFiles.length > 0
      ? ["", "Read these related tests and docs as context:", ...task.slice.contextFiles.map((path) => `- ${path}`)]
      : []),
    ...(task.diffPath
      ? [
          "",
          `Read this slice's diff at ${task.diffPath} first. You may still read callers, base code and dependencies anywhere in the readable sources.`,
        ]
      : []),
  ];
  const quietSection =
    context.quietFiles.length > 0
      ? [
          "## Quiet files (0 findings in Pass 1 — read line by line)",
          ...context.quietFiles.map((path) => `- ${path}`),
        ]
      : [
          "## Quiet files",
          "None — every owned file already has at least one Pass 1 finding. Still check overlooked lines.",
        ];
  const findingsSection = [
    "## Pass 1 findings (do not duplicate, extend only if Pass 1 missed a distinct root cause or worse consequence)",
    ...(context.pass1Findings.length > 0
      ? context.pass1Findings.map(
          (finding, index) => `- [${index + 1}] ${finding.file}:${finding.lines.start}-${finding.lines.end} — ${finding.challengedDecision}`,
        )
      : ["- None."]),
  ];
  const ledgerSection = [
    "## Pass 1 assumedSafe ledger (verify each claim against the code)",
    ...(context.assumedSafe.length > 0
      ? context.assumedSafe.flatMap((entry, index) => [
          `- [A${index + 1}] (${entry.area}) ${entry.location}`,
          `  claim: ${entry.claim}`,
          `  whyAssumedSafe: ${entry.whyAssumedSafe}`,
        ])
      : ["- None."]),
  ];
  return [loadRelayPrompt().trimEnd(), "", ...scope, "", ...quietSection, "", ...findingsSection, "", ...ledgerSection].join(
    "\n",
  );
}

export type RelaySession = {
  sharedPrompt: string;
  profile?: SessionProfile;
  onFirstReply?: () => void;
};

export type RunRelayOptions = {
  sharedPrompt: string;
  sliceDiffs?: ReadonlyMap<string, string>;
  skipWarmup?: boolean;
  profile?: SessionProfile;
  concurrency?: number;
  onStart?: (task: RelayTask) => void;
  onEnd?: (task: RelayTask, result: LensResult) => void;
  runTask?: (task: RelayTask, session: RelaySession) => Promise<LensResult>;
};

export async function runRelay(
  prepared: PreparedReview,
  plan: ReviewPlan,
  pass1Results: readonly LensResult[],
  options: RunRelayOptions,
): Promise<LensResult[]> {
  const tasks = buildRelayTasks(plan, { sliceDiffs: options.sliceDiffs });
  if (tasks.length === 0) return [];

  const deletedFiles = new Set(
    prepared.changedFiles.filter((file) => file.status === "deleted").map((file) => file.path),
  );
  const model = options.profile?.model ?? DEFAULT_PROFILE.model;
  const isClaude = providerForModel(model) === "claude";
  const skipWarmup = Boolean(options.skipWarmup) || !isClaude;

  const defaultRunTask = async (task: RelayTask, session: RelaySession): Promise<LensResult> => {
    const pass1Findings = pass1FindingsForSlice(task.slice, pass1Results);
    const quietFiles = quietFilesForSlice(task.slice, pass1Findings, deletedFiles);
    const assumedSafe = pass1LedgerForSlice(task.slice, pass1Results);
    const { output } = await runSession({
      name: task.id,
      systemPrompt: session.sharedPrompt,
      prompt: relayRequest(task, { quietFiles, pass1Findings, assumedSafe }),
      onFirstReply: session.onFirstReply,
      schema: ReviewerOutputSchema,
      effort: LENS_EFFORT,
      limits: RELAY_LIMITS,
      profile: session.profile,
      readableDir: prepared.snapshot.dir,
      alsoReadable: [prepared.baseSnapshot.dir, ...prepared.dependencyDirs],
      ...(isClaude
        ? { extraTools: { servers: gitHistoryServer(prepared.repoPath, prepared.refs.currentCommit), names: GIT_TOOLS } }
        : {}),
    });
    const findings = await Promise.all(
      output.findings.map(async (reviewerFinding, index) => {
        const finding: Finding = { ...reviewerFinding, id: `${task.id}-${index + 1}`, reviewerId: RELAY_REVIEWER_ID };
        const locationNote = await checkLocation(prepared.snapshot.dir, finding);
        return locationNote ? { ...finding, locationNote } : finding;
      }),
    );
    return { taskId: task.id, reviewerId: RELAY_REVIEWER_ID, sliceId: task.slice.id, status: "completed", findings };
  };

  const runTask = options.runTask ?? defaultRunTask;
  const [first] = tasks;
  const { promise: cached, resolve: markCached } = Promise.withResolvers<void>();
  if (skipWarmup) markCached();

  return mapWithConcurrency(tasks, options.concurrency ?? DEFAULT_LENS_CONCURRENCY, async (task) => {
    const warming = !skipWarmup && task === first;
    options.onStart?.(task);
    if (!warming) await cached;
    let result: LensResult;
    try {
      result = await runTask(task, {
        sharedPrompt: options.sharedPrompt,
        profile: options.profile,
        ...(warming ? { onFirstReply: markCached } : {}),
      });
    } catch (error) {
      result = {
        taskId: task.id,
        reviewerId: RELAY_REVIEWER_ID,
        sliceId: task.slice.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (warming) markCached();
    options.onEnd?.(task, result);
    return result;
  });
}
