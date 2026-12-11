import type { IntentBrief, ReviewPlan } from "../schema.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";

// Describes the change for any session that reads the snapshot.
// Above this, the diff stays in its file and reviewers read the parts they need. It is about 50k tokens.
export const MAX_INLINE_DIFF_CHARS = 200_000;

// With diff, the diff is included in full unless it is too large.
export function describeChange(prepared: PreparedReview, diff?: string): string {
  const inline = diff !== undefined && diff.length <= MAX_INLINE_DIFF_CHARS;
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
    inline
      ? `The full diff against the merge base is at the end of this section. It is also in ${DIFF_PATH}.`
      : `The full diff against the merge base is in ${DIFF_PATH}. Read it first.`,
    "Some files were removed from the snapshot: dependencies, generated files, binaries, and likely secrets.",
    "",
    "Changed files:",
    ...files,
    "",
    "Commits on the branch:",
    ...(commits.length > 0 ? commits : ["- None"]),
    ...(inline ? ["", "<diff>", diff.trimEnd(), "</diff>"] : []),
  ].join("\n");
}

export function describeIntent(intent: IntentBrief | undefined): string {
  if (!intent) return "No intent brief is available. Infer the intent from the diff and commits.";
  const list = (title: string, items: readonly string[]) => (items.length > 0 ? ["", title, ...items.map((item) => `- ${item}`)] : []);
  return [
    intent.userSupplied
      ? "Intent brief, based on the author's description of the change:"
      : "Intent brief, inferred from the branch. Treat it as a hypothesis:",
    `Outcome: ${intent.outcome}`,
    ...(intent.reach ? [`Reach: ${intent.reach.level}. ${intent.reach.reason}`] : []),
    ...list("Requirements:", intent.requirements.map((requirement) => `[${requirement.source}] ${requirement.text}`)),
    ...list("The author's design. These are choices to review, not requirements:", intent.authorDesign),
    ...list("Other goals in this branch:", intent.otherGoals),
    ...list("Assumptions:", intent.assumptions),
  ].join("\n");
}

export function describePlan(plan: ReviewPlan | undefined): string {
  if (!plan) return "No review plan is available. Infer the intent from the diff and commits.";
  const list = (title: string, items: readonly string[]) => (items.length > 0 ? ["", title, ...items.map((item) => `- ${item}`)] : []);
  const slices = plan.slices.map((slice) => {
    const count = slice.files.length === 1 ? "1 file" : `${slice.files.length} files`;
    return `${slice.id}: ${slice.name}. ${slice.summary} (${count})`;
  });
  return [
    plan.userSupplied
      ? "Review plan, based on the author's description of the change:"
      : "Review plan, inferred from the branch. Treat it as a hypothesis:",
    `Outcome: ${plan.outcome}`,
    ...list("Requirements:", plan.requirements.map((requirement) => `[${requirement.source}] ${requirement.text}`)),
    ...list("The author's design. These are choices to review, not requirements:", plan.authorDesign),
    ...list("Constraints. These make a choice deliberate:", plan.constraints),
    ...list("Slices:", slices),
    ...list("Cross-slice notes:", plan.crossSliceNotes),
  ].join("\n");
}
