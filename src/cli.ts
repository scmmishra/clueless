#!/usr/bin/env bun
import { Command } from "commander";
import { DEFAULT_PROFILE, HAIKU_MODEL, lowestEffort, type SessionProfile } from "./agent.ts";
import { compileFindings } from "./pipeline/compile.ts";
import { inferIntent } from "./pipeline/intent.ts";
import { checkPrerequisites } from "./pipeline/preflight.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeSnapshot } from "./pipeline/prepare.ts";
import { runSkillReviewers } from "./pipeline/reviewers.ts";
import { renderReport } from "./report.ts";
import type { IntentBrief } from "./schema.ts";

const INTERRUPTED_EXIT_CODE = 130;

export type ReviewOptions = {
  currentBranch: string;
  baseBranch?: string;
  debug: boolean;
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
    .option("--debug", "run every session on Haiku at the lowest effort, to test the pipeline cheaply")
    .action(async (currentBranch: string, baseBranch: string | undefined, flags: { debug?: boolean }) => {
      await onReview({ currentBranch, baseBranch, debug: flags.debug ?? false });
    });

  return program;
}

async function debugProfile(progress: (message: string) => void): Promise<SessionProfile> {
  const effort = await lowestEffort(HAIKU_MODEL);
  progress(`Debug mode: ${HAIKU_MODEL}, effort ${effort ?? "not supported"}`);
  return {
    model: HAIKU_MODEL,
    effort,
    onSessionEnd: (stats) =>
      progress(
        `${stats.name}: ${stats.turns} turns, $${stats.costUsd.toFixed(3)}, ${Math.round(stats.durationMs / 1000)}s`,
      ),
  };
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const progress = (message: string) => console.error(`> ${message}`);

  progress("Checking prerequisites");
  await checkPrerequisites();
  const profile = options.debug ? await debugProfile(progress) : DEFAULT_PROFILE;

  progress("Preparing snapshot");
  const prepared = await prepare({ repoPath: process.cwd(), ...options });
  // A signal skips the finally block below, so remove the snapshot here too.
  const onSignal = async () => {
    await removeSnapshot(prepared.snapshot);
    process.exit(INTERRUPTED_EXIT_CODE);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (prepared.changedFiles.length === 0) {
      const { currentBranch, baseBranch } = prepared.refs;
      process.stdout.write(`No reviewable committed changes between ${currentBranch} and ${baseBranch}.\n`);
      return;
    }

    progress("Inferring intent");
    let intent: IntentBrief | undefined;
    let intentError: string | undefined;
    try {
      intent = await inferIntent(prepared, profile);
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
      progress("Intent brief failed, continuing without it");
    }

    const reviewerResults = await runSkillReviewers(prepared, { intent, profile, onProgress: progress });
    progress("Compiling findings");
    const compile = await compileFindings(reviewerResults, profile);
    process.stdout.write(renderReport({ prepared, intent, intentError, reviewerResults, compile, debug: options.debug }));
    if (reviewerResults.every((result) => result.status === "failed")) {
      throw new Error("Every reviewer failed. See Limitations in the report.");
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await removeSnapshot(prepared.snapshot);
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
