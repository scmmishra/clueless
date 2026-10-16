#!/usr/bin/env bun
import { Command } from "commander";
import { DEFAULT_PROFILE, HAIKU_MODEL, lowestEffort, type SessionProfile, type SessionStats } from "./agent.ts";
import { compileFindings } from "./pipeline/compile.ts";
import { inferIntent, intentFromUser } from "./pipeline/intent.ts";
import { checkPrerequisites } from "./pipeline/preflight.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeActiveSnapshotsSync, removeSnapshots } from "./pipeline/prepare.ts";
import { EXPERTS, runExperts, type ReviewerResult } from "./pipeline/reviewers.ts";
import { ProgressView } from "./progress.ts";
import { formatCost, plural } from "./format.ts";
import { formatForStdout, renderReport } from "./report.ts";
import type { IntentBrief } from "./schema.ts";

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

async function sessionProfile(debug: boolean, view: ProgressView): Promise<SessionProfile> {
  const onSessionEnd = (stats: SessionStats) => view.recordSession(stats);
  if (!debug) return { ...DEFAULT_PROFILE, onSessionEnd };
  const effort = await lowestEffort(HAIKU_MODEL);
  view.note(`Debug mode: ${HAIKU_MODEL}, effort ${effort ?? "not supported"}. Not a real review.`);
  return { model: HAIKU_MODEL, effort, onSessionEnd };
}

function reviewerDetail(result: ReviewerResult): string {
  return result.status === "completed" ? plural(result.findings.length, "finding") : result.error;
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const view = new ProgressView();
  // A signal skips finally blocks, so remove snapshots here before exiting.
  // Registered before Prepare, so an interrupt during the export also cleans up.
  const onSignal = () => {
    view.stop();
    removeActiveSnapshotsSync();
    process.exit(INTERRUPTED_EXIT_CODE);
  };
  for (const signal of EXIT_SIGNALS) process.once(signal, onSignal);
  try {
    await reviewWithProgress(options, view);
  } finally {
    for (const signal of EXIT_SIGNALS) process.off(signal, onSignal);
    view.stop();
  }
}

async function reviewWithProgress(options: ReviewOptions, view: ProgressView): Promise<void> {
  view.title("clueless review");
  await view.task("prerequisites", "Prerequisites", () => checkPrerequisites());
  const profile = await sessionProfile(options.debug, view);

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

    let intent: IntentBrief | undefined;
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

    view.beginBoard(
      "Experts",
      EXPERTS.map((expert) => ({ key: expert.id, label: expert.id })),
    );
    const reviewerResults = await runExperts(prepared, {
      intent,
      profile,
      onStart: (expert) => view.start(expert.id, expert.id),
      onEnd: (result) =>
        result.status === "completed"
          ? view.succeed(result.reviewerId, reviewerDetail(result))
          : view.fail(result.reviewerId, reviewerDetail(result)),
    });
    view.endBoard();

    view.start("compile", "Compile");
    const compile = await compileFindings(reviewerResults, profile);
    if (compile.error) view.fail("compile", `findings left ungrouped: ${compile.error}`);
    else view.succeed("compile", plural(compile.compiled.groups.length, "finding"));

    const failed = reviewerResults.filter((result) => result.status === "failed").length;
    view.finish(
      [
        plural(compile.compiled.groups.length, "finding"),
        ...(failed > 0 ? [`${plural(failed, "reviewer")} failed`] : []),
        formatCost(view.costUsd),
      ].join(" · "),
    );
    view.stop();
    const report = renderReport({
      prepared,
      intent,
      intentError,
      reviewerResults,
      compile,
      sessions: view.sessions,
      debug: options.debug,
    });
    process.stdout.write(`\n${formatForStdout(report)}`);
    if (failed === reviewerResults.length) {
      throw new Error("Every reviewer failed. See Limitations in the report.");
    }
  } finally {
    await removeSnapshots(prepared);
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
