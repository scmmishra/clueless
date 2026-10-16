import type { IntentBrief } from "../schema.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";

// Describes the change for any session that reads the snapshot.
export function describeChange(prepared: PreparedReview): string {
  const { refs } = prepared;
  const files = prepared.changedFiles.map((file) =>
    file.previousPath ? `- ${file.status}: ${file.previousPath} -> ${file.path}` : `- ${file.status}: ${file.path}`,
  );
  const commits = prepared.commits.map((commit) =>
    commit.body ? `- ${commit.subject}\n  ${commit.body.replaceAll("\n", "\n  ")}` : `- ${commit.subject}`,
  );

  return [
    `Branch under review: ${refs.currentBranch} at ${refs.currentCommit}.`,
    `Base: ${refs.baseBranch}. Merge base: ${refs.mergeBase}.`,
    "Your working directory is a read-only snapshot of the branch tip.",
    `The full diff against the merge base is in ${DIFF_PATH}. Read it first.`,
    "Some files were removed from the snapshot: dependencies, generated files, binaries, and likely secrets.",
    "",
    "Changed files:",
    ...files,
    "",
    "Commits on the branch:",
    ...(commits.length > 0 ? commits : ["- None"]),
  ].join("\n");
}

export function describeIntent(intent: IntentBrief | undefined): string {
  if (!intent) return "No intent brief is available. Infer the intent from the diff and commits.";
  return [
    "Inferred intent of the change. It was derived from the branch, so treat it as a hypothesis:",
    intent.summary,
    "",
    "Intended behaviour:",
    ...intent.intendedBehaviour.map((item) => `- ${item}`),
    "",
    "Assumptions:",
    ...intent.assumptions.map((item) => `- ${item}`),
  ].join("\n");
}
