#!/usr/bin/env bun
import { Command } from "commander";
import { DEFAULT_PROFILE, HAIKU_MODEL, lowestEffort, type SessionProfile, type SessionStats } from "./agent.ts";
import { History, type RunLog } from "./history.ts";
import { compileFindings } from "./pipeline/compile.ts";
import { inferIntent, intentFromUser } from "./pipeline/intent.ts";
import { checkPrerequisites } from "./pipeline/preflight.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeActiveSnapshotsSync, removeSnapshots } from "./pipeline/prepare.ts";
import { runTrack, TRACKS, type ReviewerResult, type Track } from "./pipeline/reviewers.ts";
import { ProgressView } from "./progress.ts";
import { formatCost, plural } from "./format.ts";
import { formatForStdout, renderReport, type TrackReport } from "./report.ts";
import type { IntentBrief } from "./schema.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";

const INTERRUPTED_EXIT_CODE = 130;
// SIGHUP arrives when the terminal closes.
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type ReviewOptions = {
  currentBranch: string;
  baseBranch?: string;
  debug: boolean;
  // The author's description of the change. Inferred from the branch when absent.
  intent?: string;
};

export type ReviewHandler = (options: ReviewOptions) => Promise<void>;

export function createProgram(onReview: ReviewHandler = runReview): Command {
  const program = new Command()
    .name("clueless")
    .description("Question whether a branch takes the right approach.");

  program
    .command("review")
    .description("Review committed changes on a branch against its base.")
    .argument("[current-branch]", "branch to review", DEFAULT_CURRENT_BRANCH)
    .argument("[base-branch]", "branch to compare against (default: the remote's default branch)")
    .option("--intent <text>", "what the change is meant to do, such as a pull request description")
    .option("--debug", "run every session on Haiku at the lowest effort, to test the pipeline cheaply")
    .action(
      async (currentBranch: string, baseBranch: string | undefined, flags: { debug?: boolean; intent?: string }) => {
        await onReview({ currentBranch, baseBranch, debug: flags.debug ?? false, intent: flags.intent });
      },
    );

  return program;
}

async function sessionProfile(
  debug: boolean,
  view: ProgressView,
  onSessionEnd: (stats: SessionStats) => void,
): Promise<SessionProfile> {
  if (!debug) return { ...DEFAULT_PROFILE, onSessionEnd };
  const effort = await lowestEffort(HAIKU_MODEL);
  view.note(`Debug mode: ${HAIKU_MODEL}, effort ${effort ?? "not supported"}. Not a real review.`);
  return { model: HAIKU_MODEL, effort, onSessionEnd };
}

function reviewerDetail(result: ReviewerResult): string {
  return result.status === "completed" ? plural(result.findings.length, "finding") : result.error;
}

async function runTrackWithProgress(
  track: Track,
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  profile: SessionProfile,
  view: ProgressView,
): Promise<TrackReport> {
  view.beginBoard(
    track.title,
    track.reviewers.map((reviewer) => ({ key: reviewer.id, label: reviewer.id })),
  );
  const reviewerResults = await runTrack(track, prepared, {
    intent,
    profile,
    onStart: (reviewer) => view.start(reviewer.id, reviewer.id),
    onEnd: (result) =>
      result.status === "completed"
        ? view.succeed(result.reviewerId, reviewerDetail(result))
        : view.fail(result.reviewerId, reviewerDetail(result)),
  });
  view.endBoard();

  const compileSession = `${track.id}-compile`;
  view.start(compileSession, `${track.title} compile`);
  const compile = await compileFindings(reviewerResults, { name: compileSession, profile });
  if (compile.error) view.fail(compileSession, `findings left ungrouped: ${compile.error}`);
  else view.succeed(compileSession, plural(compile.compiled.groups.length, "finding"));
  return { track, reviewerResults, compile, compileSession };
}

// The run being recorded, so the signal handler can mark it interrupted.
type Recording = { history?: History; run?: RunLog };

function openHistory(view: ProgressView): History | undefined {
  try {
    return History.open();
  } catch (error) {
    view.note(`Not recording this run: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const view = new ProgressView();
  const recording: Recording = {};
  // A signal skips finally blocks, so remove snapshots here before exiting.
  // Registered before Prepare, so an interrupt during the export also cleans up.
  const onSignal = () => {
    view.stop();
    removeActiveSnapshotsSync();
    recording.run?.finish({ status: "interrupted", costUsd: view.costUsd });
    process.exit(INTERRUPTED_EXIT_CODE);
  };
  for (const signal of EXIT_SIGNALS) process.once(signal, onSignal);
  try {
    await reviewWithProgress(options, view, recording);
  } finally {
    for (const signal of EXIT_SIGNALS) process.off(signal, onSignal);
    view.stop();
    recording.history?.close();
  }
}

async function reviewWithProgress(options: ReviewOptions, view: ProgressView, recording: Recording): Promise<void> {
  view.title("clueless review");
  await view.task("prerequisites", "Prerequisites", () => checkPrerequisites());
  recording.history = openHistory(view);
  const profile = await sessionProfile(options.debug, view, (stats) => {
    view.recordSession(stats);
    recording.run?.recordSession(stats);
  });

  const prepared = await view.task(
    "prepare",
    "Snapshot",
    () => prepare({ repoPath: process.cwd(), ...options }),
    (result) =>
      `${result.refs.currentBranch} vs ${result.refs.baseBranch} · ${plural(result.changedFiles.length, "file")}`,
  );
  try {
    if (prepared.changedFiles.length === 0) {
      const { currentBranch, baseBranch } = prepared.refs;
      view.finish("nothing to review");
      process.stdout.write(`No reviewable committed changes between ${currentBranch} and ${baseBranch}.\n`);
      return;
    }
    recording.run = await recording.history?.startRun({
      prepared,
      model: profile.model,
      debug: options.debug,
      userIntent: options.intent,
    });
    await reviewAndReport(prepared, options, profile, view, recording.run);
  } finally {
    await removeSnapshots(prepared);
  }
}

async function reviewAndReport(
  prepared: PreparedReview,
  options: ReviewOptions,
  profile: SessionProfile,
  view: ProgressView,
  run: RunLog | undefined,
): Promise<void> {
  let intent: IntentBrief | undefined;
  let report: string | undefined;
  try {
    let intentError: string | undefined;
    view.start("intent", "Intent");
    try {
      intent = await inferIntent(prepared, { userIntent: options.intent, profile });
      view.succeed("intent", intent.userSupplied ? "from your description" : "inferred");
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
      if (options.intent) intent = intentFromUser(options.intent);
      view.fail("intent", `${options.intent ? "using your description as is" : "continuing without it"}: ${intentError}`);
    }

    const tracks: TrackReport[] = [];
    for (const track of TRACKS) {
      const trackReport = await runTrackWithProgress(track, prepared, intent, profile, view);
      run?.recordTrack({ trackId: track.id, ...trackReport });
      tracks.push(trackReport);
    }

    const findings = tracks.reduce((sum, track) => sum + track.compile.compiled.groups.length, 0);
    const results = tracks.flatMap((track) => track.reviewerResults);
    const failed = results.filter((result) => result.status === "failed").length;
    view.finish(
      [
        plural(findings, "finding"),
        ...(failed > 0 ? [`${plural(failed, "reviewer")} failed`] : []),
        formatCost(view.costUsd),
      ].join(" · "),
    );
    view.stop();
    report = renderReport({
      prepared,
      intent,
      intentError,
      tracks,
      sessions: view.sessions,
      debug: options.debug,
    });
    process.stdout.write(`\n${formatForStdout(report)}`);
    if (failed === results.length) {
      throw new Error("Every reviewer failed. See Limitations in the report.");
    }
    run?.finish({ status: "completed", intent, costUsd: view.costUsd, report });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run?.finish({ status: "failed", error: message, intent, costUsd: view.costUsd, report });
    throw error;
  }
}

if (import.meta.main) {
  try {
    await createProgram().parseAsync(process.argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
