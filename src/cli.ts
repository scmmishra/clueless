#!/usr/bin/env bun
import { Command } from "commander";
import { compileFindings } from "./pipeline/compile.ts";
import { inferIntent } from "./pipeline/intent.ts";
import { checkPrerequisites } from "./pipeline/preflight.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeSnapshot } from "./pipeline/prepare.ts";
import { runSkillReviewers } from "./pipeline/reviewers.ts";
import { renderReport } from "./report.ts";
import type { IntentBrief } from "./schema.ts";

export type ReviewOptions = {
  currentBranch: string;
  baseBranch?: string;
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
    .action(async (currentBranch: string, baseBranch: string | undefined) => {
      await onReview({ currentBranch, baseBranch });
    });

  return program;
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const progress = (message: string) => console.error(`> ${message}`);

  progress("Checking prerequisites");
  await checkPrerequisites();

  progress("Preparing snapshot");
  const prepared = await prepare({ repoPath: process.cwd(), ...options });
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
      intent = await inferIntent(prepared);
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
      progress("Intent brief failed, continuing without it");
    }

    const reviewerResults = await runSkillReviewers(prepared, { intent, onProgress: progress });
    progress("Compiling findings");
    const compile = await compileFindings(reviewerResults);
    process.stdout.write(renderReport({ prepared, intent, intentError, reviewerResults, compile }));
    if (reviewerResults.every((result) => result.status === "failed")) {
      throw new Error("Every reviewer failed. See Limitations in the report.");
    }
  } finally {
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
