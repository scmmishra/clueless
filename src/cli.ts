#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  DEFAULT_PROFILE,
  HAIKU_MODEL,
  lowestEffort,
  OPUS_MODEL,
  SONNET_MODEL,
  type SessionProfile,
  type SessionStats,
} from "./agent.ts";
import { confirm, isCancel, multiselect } from "@clack/prompts";
import packageJson from "../package.json" with { type: "json" };
import { BUILD_INFO } from "./build-info.ts";
import { FEEDBACK_REPO, feedbackRun, findOpenIssue, postFeedback, renderComments } from "./feedback.ts";
import { runGh } from "./gh.ts";
import { AGENTS, agentSkillStates, fetchSkill, listAgents, type AgentId, type SkillAgent } from "./skill.ts";
import {
  runSkillInstall,
  runSkillRemove,
  runSkillStatus,
  runSkillUpdate,
  updateInstalledSkills,
  type SkillUpdate,
} from "./skill-command.ts";
import { upgrade, type UpgradeResult } from "./upgrade.ts";
import { skillNudge, updateNudge, writeNudge } from "./nudge.ts";
import { checkForUpdates, recordPublished } from "./update-check.ts";
import { History, VERDICTS, type RunLog, type Verdict } from "./history.ts";
import { collectFindings, compileFindings, COMPILE_SESSION, type CompileResult } from "./pipeline/compile.ts";
import { MIN_SYNTHESIS_GROUPS, synthesize, SYNTHESIS_SESSION, type SynthesisResult } from "./pipeline/synthesis.ts";
import {
  descriptionFromPullRequest,
  inferIntent,
  intentFromAuthor,
  intentPrompts,
  type AuthorDescription,
} from "./pipeline/intent.ts";
import { checkPrerequisites, CODEX_PREREQUISITES } from "./pipeline/preflight.ts";
import { isCodexModel } from "./codex.ts";
import { reviewWarnings } from "./pipeline/warnings.ts";
import { fetchPullRequest, findPullRequest, type PullRequest } from "./pipeline/pull-request.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeActiveSnapshotsSync, removeSnapshots } from "./pipeline/prepare.ts";
import {
  LAYER_NAMES,
  REVIEWER_EFFORT,
  REVIEWER_CONCURRENCY,
  REVIEWERS,
  runReviewers,
  selectReviewers,
  type Reviewer,
  type ReviewerResult,
} from "./pipeline/reviewers.ts";
import { ProgressView } from "./progress.ts";
import { formatCost, formatModelEffort, formatTokens, plural } from "./format.ts";
import { formatForStdout, renderReport, renderReportYaml, reportFormat, type ReportInput } from "./report.ts";
import type { IntentBrief } from "./schema.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";

const INTERRUPTED_EXIT_CODE = 130;
// SIGHUP arrives when the terminal closes.
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const MODEL_NAMES: Record<string, string> = { opus: OPUS_MODEL, sonnet: SONNET_MODEL, haiku: HAIKU_MODEL };
const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
// A nudge is never worth a long wait after the upgrade is done.
const SKILL_CHECK_TIMEOUT_MS = 3000;

export type ReviewOptions = {
  currentBranch: string;
  baseBranch?: string;
  debug: boolean;
  // The author's description of the change. Inferred from the branch when absent.
  intent?: string;
  // Runs only these reviewers. Every reviewer runs when absent.
  only?: Reviewer[];
  // Runs the intent step even when an earlier run has a brief for the same prompts.
  freshIntent?: boolean;
  // Writes the report to this file instead of stdout.
  output?: string;
  // The model and effort for the reviewer sessions. Intent and compile keep their own, except that a Codex model runs
  // every session on Codex.
  model?: string;
  reasoning?: EffortLevel;
  // Reviews this pull request instead of the branch arguments. Its head and base are fetched from origin.
  pullRequest?: number;
  // How many reviewers run at once. It changes timing only, not what reviewers see.
  concurrency?: number;
  // Keeps each session's transcript in ~/.claude/projects, to see what the reviewers read.
  keepSessions?: boolean;
  // Skips the synthesis step. Many changes need no structural review.
  skipSynthesis?: boolean;
};

export type ReviewHandler = (options: ReviewOptions) => Promise<void>;

function parseReviewerIds(value: string): Reviewer[] {
  try {
    return selectReviewers(value.split(",").map((id) => id.trim()).filter(Boolean));
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

// Checked before the review starts, so a bad path does not lose the report at the end.
function parseOutputPath(value: string): string {
  const path = resolve(value);
  const folder = dirname(path);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new InvalidArgumentError(`Folder ${folder} does not exist.`);
  }
  if (existsSync(path) && statSync(path).isDirectory()) throw new InvalidArgumentError(`${path} is a folder.`);
  return path;
}

// Accepts a short name, a full Claude model ID, or a Codex model ID.
function parseModel(value: string): string {
  const model = MODEL_NAMES[value] ?? (value.startsWith("claude-") || isCodexModel(value) ? value : undefined);
  if (!model) {
    const names = Object.keys(MODEL_NAMES).join(", ");
    throw new InvalidArgumentError(
      `Choose from ${names}, a full model ID such as ${OPUS_MODEL}, or a Codex model ID that starts with gpt- or codex-.`,
    );
  }
  return model;
}

function parseEffort(value: string): EffortLevel {
  const effort = EFFORT_LEVELS.find((level) => level === value);
  if (!effort) throw new InvalidArgumentError(`Choose from ${EFFORT_LEVELS.join(", ")}.`);
  return effort;
}

export function createProgram(
  onReview: ReviewHandler = runReview,
  onLabel: (options: LabelOptions) => void = runLabel,
  onFeedback: (options: FeedbackOptions) => Promise<void> = runFeedback,
  onUpgrade: () => Promise<void> = runUpgrade,
): Command {
  const program = new Command()
    .name("clueless")
    .description("Question whether a branch takes the right approach.")
    .version(packageJson.version);

  program
    .command("review")
    .description("Review committed changes on a branch against its base.")
    .argument("[current-branch]", "branch to review", DEFAULT_CURRENT_BRANCH)
    .argument("[base-branch]", "branch to compare against (default: the remote's default branch)")
    .option("--intent <text>", "what the change is meant to do (default: the branch's pull request title and body)")
    .addOption(
      new Option("--debug", "run every session on Haiku at the lowest effort, to test the pipeline cheaply")
        // Debug fixes the model and effort for every session.
        .conflicts(["model", "reasoning"]),
    )
    .option(
      "--only <names>",
      "run only these reviewers or layers (approach, generalists, specialists), comma-separated",
      parseReviewerIds,
    )
    .option("--pr <number>", "review this pull request, fetching its head and base from origin", parsePullRequestNumber)
    .option(
      "--concurrency <n>",
      `how many reviewers run at once, 1 to ${REVIEWERS.length} (default: ${REVIEWER_CONCURRENCY})`,
      parseConcurrency,
    )
    .option("--fresh-intent", "infer the intent again instead of reusing an earlier run's brief for the same commit")
    .option(
      "--keep-sessions",
      "keep each session's transcript in ~/.claude/projects, or ~/.codex/sessions for Codex, to see what the reviewers read",
    )
    .option("--no-synthesis", "skip the synthesis step, which looks for larger problems behind several findings")
    .option("-o, --output <file>", "write the report to this file instead of stdout", parseOutputPath)
    .option(
      "--model <model>",
      "reviewer model: opus, sonnet, haiku or a full model ID (default: opus). A Codex model ID runs every session on Codex",
      parseModel,
    )
    .option(
      "--reasoning <level>",
      `reviewer effort: ${EFFORT_LEVELS.join(", ")} (default: ${REVIEWER_EFFORT})`,
      parseEffort,
    )
    .action(
      async (
        currentBranch: string,
        baseBranch: string | undefined,
        flags: {
          debug?: boolean;
          intent?: string;
          only?: Reviewer[];
          freshIntent?: boolean;
          output?: string;
          model?: string;
          reasoning?: EffortLevel;
          pr?: number;
          concurrency?: number;
          keepSessions?: boolean;
          synthesis: boolean;
        },
      ) => {
        if (flags.pr !== undefined && (currentBranch !== DEFAULT_CURRENT_BRANCH || baseBranch !== undefined)) {
          throw new Error("Pass either --pr or branches, not both.");
        }
        await onReview({
          currentBranch,
          baseBranch,
          debug: flags.debug ?? false,
          intent: flags.intent,
          only: flags.only,
          freshIntent: flags.freshIntent,
          output: flags.output,
          model: flags.model,
          reasoning: flags.reasoning,
          pullRequest: flags.pr,
          concurrency: flags.concurrency,
          keepSessions: flags.keepSessions,
          ...(flags.synthesis ? {} : { skipSynthesis: true }),
        });
      },
    );

  program
    .command("label")
    .description("Record your verdict on a finding, so runs can be compared later. With only a run, list its findings.")
    .argument("<run>", "the run name, such as brave-otter-k7m, or the start of a run id")
    .argument("[finding]", "the finding's number in the report", parseFindingNumber)
    .argument("[verdict]", `one of ${VERDICTS.join(", ")}`, parseVerdict)
    .option("--note <text>", "why, in a sentence")
    .action((run: string, finding: number | undefined, verdict: Verdict | undefined, flags: { note?: string }) =>
      onLabel({ run, finding, verdict, note: flags.note }),
    );

  program
    .command("feedback")
    .description(`Share labelled runs on ${FEEDBACK_REPO}, to improve Clueless. With no runs, pick from the unshared ones.`)
    .argument("[runs...]", "run names, or all for every run with labels not yet shared")
    .option("--dry-run", "print what would be posted, and post nothing")
    .option("-y, --yes", "post without asking, for agents after the user agreed")
    .action((runs: string[], flags: { dryRun?: boolean; yes?: boolean }) =>
      onFeedback({ runs, dryRun: flags.dryRun ?? false, yes: flags.yes ?? false }),
    );

  program
    .command("upgrade")
    .description("Install the latest release over this binary.")
    .action(() => onUpgrade());

  const skill = program
    .command("skill")
    .description("Manage the agent skill that lets a coding agent, such as Claude Code or Codex, run Clueless.");
  const agentOption = () => new Option("--agent <agent>", `act on one agent: ${AGENTS.map((agent) => agent.id).join(", ")}`).argParser(parseAgent);
  skill
    .command("install")
    .description("Install the skill published on GitHub. In a terminal, pick the agents.")
    .addOption(agentOption())
    .action((flags: { agent?: AgentId }) => runSkillInstall(flags));
  skill
    .command("update")
    .description("Replace every out-of-date copy with the skill published on GitHub.")
    .addOption(agentOption())
    .action((flags: { agent?: AgentId }) => runSkillUpdate(flags));
  skill
    .command("remove")
    .description("Remove the skill. In a terminal, pick the agents.")
    .addOption(agentOption())
    .action((flags: { agent?: AgentId }) => runSkillRemove(flags));
  skill
    .command("status")
    .description("Say, for each agent, whether the skill is installed and up to date.")
    .addOption(agentOption())
    .action((flags: { agent?: AgentId }) => runSkillStatus(flags));

  return program;
}

function parseAgent(value: string): AgentId {
  const agent = AGENTS.find((candidate) => candidate.id === value);
  if (!agent) throw new InvalidArgumentError(`Choose from ${AGENTS.map((candidate) => candidate.id).join(", ")}.`);
  return agent.id;
}

export async function runUpgrade(): Promise<void> {
  // From source, process.execPath is Bun itself.
  if (!BUILD_INFO) throw new Error("This Clueless runs from source. Pull the repository to update it.");
  const view = new ProgressView();
  view.title("clueless upgrade");
  let result: UpgradeResult;
  try {
    result = await upgrade({ current: packageJson.version, binaryPath: process.execPath }, runGh, view.task.bind(view));
  } catch (error) {
    view.stop();
    throw error;
  }
  // The skill is published separately from releases, so it can be out of date either way. Installed copies are
  // brought up to date. Agents without the skill only get a nudge. A failure here never fails the upgrade.
  const skill = await view
    .task(
      "skill",
      "Agent skill",
      async () => {
        const published = await fetchSkill(runGh, SKILL_CHECK_TIMEOUT_MS);
        return { published, ...(await updateInstalledSkills({ fetch: async () => published })) };
      },
      describeSkillUpdate,
    )
    .catch(() => undefined);
  await recordPublished({
    latest: result.status === "latest" ? result.version : result.to,
    ...(skill ? { skillSha: skill.published.sha } : {}),
  });
  view.finish(result.status === "latest" ? `${result.version} is the latest release` : `upgraded ${result.from} to ${result.to}`);
  writeNudge(skillNudge(await agentSkillStates(skill?.published.sha), true));
}

function describeSkillUpdate({ updated, current }: SkillUpdate): string {
  const names = (agents: readonly SkillAgent[]) => listAgents(agents.map((agent) => agent.id));
  const parts = [
    ...(updated.length > 0 ? [`updated for ${names(updated)}`] : []),
    ...(current.length > 0 ? [`up to date for ${names(current)}`] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : "not installed";
}

export type FeedbackOptions = { runs: string[]; dryRun: boolean; yes: boolean };

// Picks the runs to share. A named run is shared even if it has nothing new, and is then skipped with the others.
async function chooseFeedbackRuns(history: History, names: readonly string[]): Promise<string[]> {
  const unshared = history.unsharedRuns();
  if (names.length === 1 && names[0] === "all") return unshared.map((run) => run.id);
  if (names.length > 0) return [...new Set(names.map((name) => history.resolveRun(name).id))];
  if (unshared.length === 0) return [];
  if (!process.stdin.isTTY) throw new Error("Name the runs to share, or use all. The picker needs a terminal.");
  const picked = await multiselect({
    message: "Which runs should be shared?",
    options: unshared.map((run) => ({
      value: run.id,
      label: run.name,
      hint: `${run.branch} · ${plural(run.newLabels, "new label")}`,
    })),
    initialValues: unshared.map((run) => run.id),
    required: false,
  });
  return isCancel(picked) ? [] : picked;
}

export async function runFeedback(options: FeedbackOptions): Promise<void> {
  const history = History.open();
  try {
    const ids = await chooseFeedbackRuns(history, options.runs);
    const runs = (
      await Promise.all(ids.map(async (id) => ({ id, run: await feedbackRun(history.feedbackSource(id)) })))
    ).filter(({ run }) => run.findings.length > 0);
    if (runs.length === 0) {
      process.stdout.write("Nothing new to share.\n");
      return;
    }
    const comments = renderComments(runs.map(({ run }) => run));
    if (options.dryRun) {
      process.stdout.write(`${comments.join("\n\n---\n\n")}\n`);
      return;
    }
    const issue = await findOpenIssue();
    const labels = runs.reduce((sum, { run }) => sum + run.findings.length, 0);
    process.stderr.write(
      [
        `Sharing ${plural(runs.length, "run")}, ${plural(labels, "label")}, to ${FEEDBACK_REPO}:`,
        ...runs.map(({ run }) => `  ${run.name}  ${run.repo}  ${run.branch}  ${plural(run.findings.length, "label")}`),
        issue ? `It goes in a comment on your open issue #${issue.number}.` : "It opens a new feedback issue for you.",
        `It includes finding summaries and file paths from the reviewed repo${runs.length === 1 ? ", and the full report" : ""}.`,
        "",
      ].join("\n"),
    );
    if (!options.yes) {
      if (!process.stdin.isTTY) throw new Error("Run with -y to post without a terminal.");
      const answer = await confirm({ message: "Post?", initialValue: false });
      if (isCancel(answer) || !answer) {
        process.stdout.write("Nothing posted.\n");
        return;
      }
    }
    const url = await postFeedback(comments, issue);
    for (const { id, run } of runs) history.markPosted(id, run.findings.map((finding) => finding.number), url);
    process.stdout.write(`Posted: ${url}\n`);
  } finally {
    history.close();
  }
}

function parseConcurrency(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > REVIEWERS.length) {
    throw new InvalidArgumentError(`Give a whole number from 1 to ${REVIEWERS.length}.`);
  }
  return number;
}

function parsePullRequestNumber(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new InvalidArgumentError("Give the pull request's number.");
  return number;
}

function parseFindingNumber(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new InvalidArgumentError("Give the finding's number from the report.");
  return number;
}

function parseVerdict(value: string): Verdict {
  if (!(VERDICTS as readonly string[]).includes(value)) {
    throw new InvalidArgumentError(`Choose from ${VERDICTS.join(", ")}.`);
  }
  return value as Verdict;
}

export type LabelOptions = { run: string; finding?: number; verdict?: Verdict; note?: string };

export function runLabel(options: LabelOptions): void {
  if (options.finding !== undefined && !options.verdict) {
    throw new Error(`Give a verdict for finding ${options.finding}: ${VERDICTS.join(", ")}.`);
  }
  const history = History.open();
  try {
    const run = history.resolveRun(options.run);
    if (options.finding !== undefined && options.verdict) {
      history.label(run.id, options.finding, options.verdict, options.note);
    }
    process.stdout.write(`Run ${run.name} on ${run.branch}, ${run.startedAt.slice(0, 16).replace("T", " ")}\n`);
    for (const group of history.labelledGroups(run.id)) {
      const label = group.verdict ? `${group.verdict}${group.note ? `: ${group.note}` : ""}` : "unlabelled";
      process.stdout.write(`${String(group.number).padStart(3)}. [${group.priority}] ${group.summary}\n     ${label}\n`);
    }
  } finally {
    history.close();
  }
}

// A Codex model runs every session on Codex, so the review needs no Claude login.
function reviewsOnCodex(options: ReviewOptions): boolean {
  return options.model !== undefined && isCodexModel(options.model);
}

async function sessionProfile(
  options: ReviewOptions,
  view: ProgressView,
  onSessionEnd: (stats: SessionStats) => void,
): Promise<SessionProfile> {
  const keepSessions = options.keepSessions;
  const codex = reviewsOnCodex(options);
  if (keepSessions) {
    const folder = codex ? "~/.codex/sessions" : "~/.claude/projects";
    view.note(`Keeping session transcripts in ${folder}. History records each session's ID.`);
  }
  if (codex) {
    view.note("Codex sessions can read files outside the review snapshot, and get no git history tools.");
    return { model: options.model as string, keepSessions, onSessionEnd };
  }
  if (!options.debug) return { ...DEFAULT_PROFILE, keepSessions, onSessionEnd };
  const effort = await lowestEffort(HAIKU_MODEL);
  view.note(`Debug mode: ${HAIKU_MODEL}, effort ${effort ?? "not supported"}. Not a real review.`);
  return { model: HAIKU_MODEL, effort, keepSessions, onSessionEnd };
}

// --model and --reasoning change only the reviewer sessions. The effort is always set, so the report can name it.
function reviewerProfile(profile: SessionProfile, options: ReviewOptions): SessionProfile {
  const effort = options.reasoning ?? (profile.effort === undefined ? REVIEWER_EFFORT : profile.effort);
  return { ...profile, model: options.model ?? profile.model, effort };
}

function intentDetail(intent: IntentBrief): string {
  const source = intent.pullRequest
    ? `from PR #${intent.pullRequest.number}`
    : intent.userSupplied
      ? "from your description"
      : "inferred";
  return intent.reusedFromRun ? `${source} · reused from run ${intent.reusedFromRun}` : source;
}

// Reuses the brief of an earlier run with the same intent prompts, so repeated runs on one commit share an intent.
async function resolveIntent(
  prepared: PreparedReview,
  description: AuthorDescription | undefined,
  options: ReviewOptions,
  profile: SessionProfile,
  recording: Recording,
  view: ProgressView,
): Promise<IntentBrief> {
  if (!options.freshIntent) {
    const key = { ...intentPrompts(prepared, description), model: profile.model };
    const reused = recordSafely(recording, view, () => recording.history?.findIntent(key));
    if (reused) return reused;
  }
  return inferIntent(prepared, { description, profile });
}

function reviewerDetail(result: ReviewerResult): string {
  return result.status === "completed" ? plural(result.findings.length, "finding") : result.error;
}

async function reviewWithBoard(
  prepared: PreparedReview,
  reviewers: readonly Reviewer[],
  intent: IntentBrief | undefined,
  profile: SessionProfile,
  view: ProgressView,
  concurrency: number | undefined,
): Promise<ReviewerResult[]> {
  view.beginBoard(
    `Review · ${formatModelEffort(profile.model, profile.effort)}`,
    reviewers.map((reviewer) => ({ key: reviewer.id, label: reviewer.id, group: LAYER_NAMES[reviewer.layer] })),
    "finding",
  );
  const results = await runReviewers(prepared, {
    reviewers,
    intent,
    profile,
    concurrency,
    onStart: (reviewer) => view.start(reviewer.id, reviewer.id),
    onEnd: (result) =>
      result.status === "completed"
        ? view.succeed(result.reviewerId, reviewerDetail(result), result.findings.length)
        : view.fail(result.reviewerId, reviewerDetail(result)),
  });
  view.endBoard();
  return results;
}

async function compileWithProgress(
  intent: IntentBrief | undefined,
  reviewerResults: readonly ReviewerResult[],
  profile: SessionProfile,
  view: ProgressView,
): Promise<CompileResult> {
  view.start(COMPILE_SESSION, "Compile");
  const compile = await compileFindings(reviewerResults, { intent, profile });
  if (compile.error) view.fail(COMPILE_SESSION, `findings left ungrouped: ${compile.error}`);
  else view.succeed(COMPILE_SESSION, plural(compile.compiled.groups.length, "finding"));
  return compile;
}

// Skipped when there are too few groups to connect, and when compile failed: its fallback gives every finding its own
// group, so reviewers that raised the same issue would look like a shared cause. A failed session leaves the report
// without a structure section.
async function synthesizeWithProgress(
  prepared: PreparedReview,
  intent: IntentBrief | undefined,
  compile: CompileResult,
  reviewerResults: readonly ReviewerResult[],
  profile: SessionProfile,
  view: ProgressView,
): Promise<SynthesisResult | undefined> {
  const groups = compile.compiled.groups;
  if (compile.error || groups.length < MIN_SYNTHESIS_GROUPS) return undefined;
  view.start(SYNTHESIS_SESSION, "Synthesis");
  const synthesis = await synthesize({ prepared, intent, groups, findings: collectFindings(reviewerResults), profile });
  if (synthesis.error) view.fail(SYNTHESIS_SESSION, synthesis.error);
  else view.succeed(SYNTHESIS_SESSION, synthesis.items.length > 0 ? plural(synthesis.items.length, "item") : "nothing connects");
  return synthesis;
}

// --intent wins. Without it, the branch's pull request is the author's description.
async function authorDescription(
  prepared: PreparedReview,
  options: ReviewOptions,
  view: ProgressView,
  // Already read for --pr, so it is not looked up again.
  pullRequest?: PullRequest,
): Promise<AuthorDescription | undefined> {
  if (options.intent) return { text: options.intent };
  if (pullRequest) return descriptionFromPullRequest(pullRequest);
  view.start("pull-request", "Pull request");
  const lookup = await findPullRequest(prepared);
  if (!lookup.pullRequest) {
    view.succeed("pull-request", `none used: ${lookup.reason}`);
    return undefined;
  }
  const pr = lookup.pullRequest;
  const stale = pr.headRefOid === prepared.refs.currentCommit ? [] : ["head differs from the reviewed commit"];
  view.succeed("pull-request", [`#${pr.number} ${pr.state.toLowerCase()}`, ...stale].join(" · "));
  return descriptionFromPullRequest(pr);
}

// The run being recorded, so the signal handler can mark it interrupted.
export type Recording = { history?: History; run?: RunLog; failed?: boolean };

function openHistory(view: ProgressView): History | undefined {
  try {
    return History.open();
  } catch (error) {
    view.note(`Not recording this run: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

// History is a record, so a failed history call never fails the review. The first failure in a run is noted.
function historyFailed(recording: Recording, view: ProgressView, error: unknown): void {
  if (recording.failed) return;
  recording.failed = true;
  view.note(`Could not record this run: ${error instanceof Error ? error.message : String(error)}`);
}

export function recordSafely<T>(recording: Recording, view: ProgressView, call: () => T): T | undefined {
  try {
    return call();
  } catch (error) {
    historyFailed(recording, view, error);
    return undefined;
  }
}

export async function runReview(options: ReviewOptions): Promise<void> {
  const updates = checkForUpdates();
  const view = new ProgressView();
  const recording: Recording = {};
  // A signal skips finally blocks, so remove snapshots here before exiting.
  // Registered before Prepare, so an interrupt during the export also cleans up.
  const onSignal = () => {
    view.stop();
    removeActiveSnapshotsSync();
    recordSafely(recording, view, () => recording.run?.finish({ status: "interrupted", costUsd: view.costUsd }));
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
  writeNudge(updateNudge(await updates));
}

async function reviewWithProgress(options: ReviewOptions, view: ProgressView, recording: Recording): Promise<void> {
  view.title("clueless review");
  const prerequisites = reviewsOnCodex(options) ? CODEX_PREREQUISITES : undefined;
  await view.task("prerequisites", "Prerequisites", () => checkPrerequisites(prerequisites));
  recording.history = openHistory(view);
  const profile = await sessionProfile(options, view, (stats) => {
    view.recordSession(stats);
    recordSafely(recording, view, () => recording.run?.recordSession(stats));
  });

  const target =
    options.pullRequest === undefined
      ? undefined
      : await view.task(
          "pull-request",
          "Pull request",
          () => fetchPullRequest(process.cwd(), options.pullRequest as number),
          (result) => `#${result.pullRequest.number} ${result.headName} into ${result.base}`,
        );
  const refs = target ? { currentBranch: target.head, baseBranch: target.base, currentLabel: target.headName } : {};
  const prepared = await view.task(
    "prepare",
    "Snapshot",
    () => prepare({ repoPath: process.cwd(), ...options, ...refs }),
    (result) =>
      `${result.refs.currentBranch} vs ${result.refs.baseBranch} · ${plural(result.changedFiles.length, "file")}`,
  );
  for (const warning of await reviewWarnings(prepared)) view.note(warning);
  try {
    if (prepared.changedFiles.length === 0) {
      const { currentBranch, baseBranch } = prepared.refs;
      view.finish("nothing to review");
      process.stdout.write(`No reviewable committed changes between ${currentBranch} and ${baseBranch}.\n`);
      return;
    }
    try {
      recording.run = await recording.history?.startRun({
        prepared,
        model: profile.model,
        debug: options.debug,
        userIntent: options.intent,
        only: options.only?.map((reviewer) => reviewer.id),
      });
    } catch (error) {
      historyFailed(recording, view, error);
    }
    await reviewAndReport(prepared, options, profile, view, recording, target?.pullRequest);
  } finally {
    await removeSnapshots(prepared);
  }
}

async function reviewAndReport(
  prepared: PreparedReview,
  options: ReviewOptions,
  profile: SessionProfile,
  view: ProgressView,
  recording: Recording,
  pullRequest?: PullRequest,
): Promise<void> {
  const { run } = recording;
  let intent: IntentBrief | undefined;
  let report: string | undefined;
  try {
    let intentError: string | undefined;
    const description = await authorDescription(prepared, options, view, pullRequest);
    view.start("intent", "Intent");
    try {
      intent = await resolveIntent(prepared, description, options, profile, recording, view);
      view.succeed("intent", intentDetail(intent));
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
      if (description) intent = intentFromAuthor(description);
      view.fail("intent", `${description ? "using the description as is" : "continuing without it"}: ${intentError}`);
    }

    const reviewers = reviewerProfile(profile, options);
    const reviewerResults = await reviewWithBoard(
      prepared,
      options.only ?? REVIEWERS,
      intent,
      reviewers,
      view,
      options.concurrency,
    );
    const compile = await compileWithProgress(intent, reviewerResults, profile, view);
    recordSafely(recording, view, () => run?.recordFindings({ reviewerResults, compile }));
    const synthesis = options.skipSynthesis
      ? undefined
      : await synthesizeWithProgress(prepared, intent, compile, reviewerResults, profile, view);

    const failed = reviewerResults.filter((result) => result.status === "failed").length;
    view.finish(
      [
        plural(compile.compiled.groups.length, "finding"),
        ...(failed > 0 ? [`${plural(failed, "reviewer")} failed`] : []),
        formatTokens(view.tokens),
        ...(view.costUsd === undefined ? [] : [formatCost(view.costUsd)]),
        ...(run ? [`run ${run.name}`] : []),
      ].join(" · "),
    );
    view.stop();
    const reportInput: ReportInput = {
      prepared,
      intent,
      intentError,
      reviewerResults,
      compile,
      synthesis,
      sessions: view.sessions,
      debug: options.debug,
      runName: run?.name,
      reviewerSetup: formatModelEffort(reviewers.model, reviewers.effort),
      only: options.only?.map((reviewer) => reviewer.id),
    };
    report = renderReport(reportInput);
    if (options.output) {
      // History keeps the Markdown. The file gets the format its extension asks for.
      await Bun.write(options.output, reportFormat(options.output) === "yaml" ? renderReportYaml(reportInput) : report);
      process.stderr.write(`Report written to ${options.output}\n`);
    } else {
      process.stdout.write(`\n${formatForStdout(report)}`);
    }
    if (failed === reviewerResults.length) {
      throw new Error("Every reviewer failed. See Limitations in the report.");
    }
    recordSafely(recording, view, () =>
      run?.finish({ status: "completed", intent, synthesis, costUsd: view.costUsd, report }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordSafely(recording, view, () =>
      run?.finish({ status: "failed", error: message, intent, costUsd: view.costUsd, report }),
    );
    throw error;
  }
}

// Shown when clueless runs with no arguments. clueless help lists every option.
export const QUICK_START = `Clueless reviews a committed branch: its approach, its defects and its design.

  clueless review <branch> -o review.md   review a branch against the default branch
  clueless review --pr 123 -o review.md   review a pull request
  clueless label <run>                    record your verdict on each finding
  clueless feedback                       share your labels to improve Clueless
  clueless skill install                  let Claude Code or Codex run Clueless

Run clueless help <command> to see its options.
`;

if (import.meta.main) {
  try {
    if (process.argv.length <= 2) process.stdout.write(QUICK_START);
    else await createProgram().parseAsync(process.argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
