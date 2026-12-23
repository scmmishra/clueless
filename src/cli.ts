#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EffortLevel, ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  exactClaudeModel,
  exactModel,
  HAIKU_MODEL,
  listClaudeModels,
  lowestEffort,
  OPUS_MODEL,
  type SessionProfile,
  type SessionStats,
} from "./agent.ts";
import { exactCodexModel, listCodexModels, type CodexModel } from "./providers/codex.ts";
import {
  EFFORT_LEVELS,
  MODEL_NAMES,
  parseModelSpecList,
  providerForModel,
  providerMetadata,
  selectOrchestrationProvider,
  shortModelLabel,
  type ModelSpec,
  type ProviderId,
} from "./models.ts";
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
import { DEDUPE_SESSION, dedupeFindings, type DedupeResult } from "./pipeline/dedupe.ts";
import { MIN_SYNTHESIS_GROUPS, synthesize, SYNTHESIS_SESSION, type SynthesisResult } from "./pipeline/synthesis.ts";
import {
  buildReviewerSpecs,
  buildReviewTasks,
  collectLensFindings,
  DEFAULT_LENS_CONCURRENCY,
  LENS_EFFORT,
  LENSES,
  RETRY_TASK_PREFIX,
  runLenses,
  selectLenses,
  shouldRetryEmptyReview,
  type Lens,
  type LensResult,
  type ReviewerSpec,
} from "./pipeline/lenses.ts";
import {
  descriptionFromPullRequest,
  loadRepoGuidance,
  PLAN_SESSION,
  planFromAuthor,
  planPrompts,
  planReview,
  writeSliceDiffs,
  type AuthorDescription,
} from "./pipeline/plan.ts";
import { verifyCandidates, batchCandidates, type VerifyBatch, type VerifyResult } from "./pipeline/verify.ts";
import { checkPrerequisites, prerequisitesFor } from "./pipeline/preflight.ts";
import { reviewWarnings } from "./pipeline/warnings.ts";
import { fetchPullRequest, findPullRequest, type PullRequest } from "./pipeline/pull-request.ts";
import { DEFAULT_CURRENT_BRANCH, prepare, removeActiveSnapshotsSync, removeSnapshots } from "./pipeline/prepare.ts";
import { ProgressView, type Outcome } from "./progress.ts";
import { formatCost, formatModelEffort, formatModelSpec, formatTokens, nounFor, plural } from "./format.ts";
import { formatForStdout, renderReport, renderReportYaml, reportFormat, type ReportInput } from "./report.ts";
import type { Finding, ReviewPlan, VerifiedGroup, VerifierItem } from "./schema.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";

const INTERRUPTED_EXIT_CODE = 130;
// SIGHUP arrives when the terminal closes.
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
// A nudge is never worth a long wait after the upgrade is done.
const SKILL_CHECK_TIMEOUT_MS = 3000;

export type ReviewOptions = {
  currentBranch: string;
  baseBranch?: string;
  debug: boolean;
  // The author's description of the change. Inferred from the branch when absent.
  intent?: string;
  // Runs only these lenses. Every lens runs when absent.
  only?: Lens[];
  // Shows kept low-priority findings, which the report hides by default.
  includeLow?: boolean;
  // Runs the plan step even when an earlier run has a plan for the same prompts.
  freshIntent?: boolean;
  // Writes the report to this file instead of stdout.
  output?: string;
  // Reviewer model(s) that run the full lens panel. Defaults to opus.
  // Plan, dedupe, verify, and synthesis use fixed per-family orchestration models.
  models?: ModelSpec[];
  reasoning?: EffortLevel;
  // Reviews this pull request instead of the branch arguments. Its head and base are fetched from origin.
  pullRequest?: number;
  // How many lens or verifier sessions run at once. It changes timing only, not what they see.
  concurrency?: number;
  // Keeps each session's transcript in ~/.claude/projects, to see what the reviewers read.
  keepSessions?: boolean;
  // Skips the synthesis step. Many changes need no structural review.
  skipSynthesis?: boolean;
  // Prints progress once per step, with no animation or colour, and the report as plain Markdown.
  plain?: boolean;
};

export type ReviewHandler = (options: ReviewOptions) => Promise<void>;

function parseLensIds(value: string): Lens[] {
  try {
    return selectLenses(value.split(",").map((id) => id.trim()).filter(Boolean));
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

function collectModels(value: string, previous?: ModelSpec[]): ModelSpec[] {
  try {
    return [...(previous ?? []), ...parseModelSpecList(value)];
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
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
    .description("Review a committed branch for bugs, broken contracts, and grounded structural issues.")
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
      "--only <lenses>",
      `run only these lenses (${LENSES.map((lens) => lens.id).join(", ")}), comma-separated`,
      parseLensIds,
    )
    .option("--include-low", "include verified low-priority findings in the report")
    .option("--pr <number>", "review this pull request, fetching its head and base from origin", parsePullRequestNumber)
    .option(
      "--concurrency <n>",
      `how many review or verify sessions run at once (default: ${DEFAULT_LENS_CONCURRENCY})`,
      parseConcurrency,
    )
    .option("--fresh-intent", "plan the review again instead of reusing an earlier run's plan for the same commit")
    .option("--keep-sessions", "keep each session's transcript in ~/.claude/projects, to see what the reviewers read")
    .option("--no-synthesis", "skip the synthesis step, which looks for larger problems behind several findings")
    .option("--plain", "print each step once, with no animation or colour, for agents and logs")
    .option("-o, --output <file>", "write the report to this file instead of stdout", parseOutputPath)
    .option(
      "--model <models>",
      `reviewer model(s), comma-separated or repeated: ${Object.keys(MODEL_NAMES).join(", ")} or full model IDs, with optional :effort (default: opus). Claude Code and Codex decide which versions their short names stand for`,
      collectModels,
    )
    .option(
      "--reasoning <level>",
      `reviewer effort for --model when :effort is omitted: ${EFFORT_LEVELS.join(", ")} (default: ${LENS_EFFORT})`,
      parseEffort,
    )
    .action(
      async (
        currentBranch: string,
        baseBranch: string | undefined,
        flags: {
          debug?: boolean;
          intent?: string;
          only?: Lens[];
          includeLow?: boolean;
          freshIntent?: boolean;
          output?: string;
          model?: ModelSpec[];
          reasoning?: EffortLevel;
          pr?: number;
          concurrency?: number;
          keepSessions?: boolean;
          synthesis: boolean;
          plain?: boolean;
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
          includeLow: flags.includeLow,
          freshIntent: flags.freshIntent,
          output: flags.output,
          ...(flags.model && flags.model.length > 0 ? { models: flags.model } : {}),
          reasoning: flags.reasoning,
          pullRequest: flags.pr,
          concurrency: flags.concurrency,
          keepSessions: flags.keepSessions,
          ...(flags.synthesis ? {} : { skipSynthesis: true }),
          ...(flags.plain ? { plain: true } : {}),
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
    .description("Manage the agent skill that lets a coding agent, such as Claude Code, Codex or Antigravity, run Clueless.");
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

  // Replaces commander's help command, which lists the commands without saying how a review runs.
  program.helpCommand(false);
  program
    .command("help")
    .description("Explain how Clueless works and list its commands. With a command, show its options.")
    .argument("[command]", "command to show the options of")
    .action((name: string | undefined) => {
      if (name === undefined) {
        process.stdout.write(helpGuide(program));
        return;
      }
      const command = program.commands.find((candidate) => candidate.name() === name);
      if (!command) throw new Error(`Unknown command ${name}. Run clueless help to list the commands.`);
      command.outputHelp();
    });

  return program;
}

const HELP_INTRO = `Clueless reviews the committed changes on a branch for bugs, broken contracts and grounded structural issues.

How a review works:
  1. Plan: reads the intent from --intent or the pull request, and groups the changed files into slices.
  2. Review: runs correctness and contracts on each slice (plus security and concurrency when triggered), and structure across the branch.
  3. Verify: merges duplicate findings, then checks each one against the code and drops what does not hold.
  4. Report: writes Markdown, or YAML when the -o file ends in .yaml or .yml.

Before you run:
  - Clueless reviews committed code only. Commit your changes first.
  - A review takes several minutes and uses many tokens.
  - Progress goes to stderr. The report goes to stdout, or to the file given with -o.
  - Each run gets a name, such as brave-otter-k7m. label and feedback take that name.

Examples:
  clueless review <branch> -o review.md                                review a branch against the default branch
  clueless review --pr 123 -o review.md                                review a pull request
  clueless review --pr 123 --model opus:high,astra:high -o review.md   review with multiple model families
  clueless label <run>                                                 record your verdict on each finding
`;

// For a coding agent that reads this before it has the skill.
const AGENT_GUIDE = `For coding agents:
  - Install the skill first: clueless skill install --agent <agent>, with one of ${AGENTS.map((agent) => agent.id).join(", ")}.
    Without --agent and without a terminal, it installs for every agent found on this machine.
  - The skill says how to run a review, check each finding against the code, and label it.
  - Until it is installed: ask the user before each review and state the expected time and tokens.
    Run the review in the background with -o, then read the cited code before you present a finding.
  - Always pass --plain. It prints each step once, with no animation, so a pseudo-terminal does not fill with redraws.
`;

// The guide for clueless help and for clueless with no arguments. The command list comes from the program, so it
// stays in step with the commands.
export function helpGuide(program: Command): string {
  const commands = program.commands.filter((command) => command.name() !== "help");
  const width = Math.max(...commands.map((command) => command.name().length));
  const list = commands.map((command) => `  ${command.name().padEnd(width)}  ${command.description()}`).join("\n");
  return `${HELP_INTRO}\n${AGENT_GUIDE}\nCommands:\n${list}\n\nRun clueless help <command> to see its options.\n`;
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

// No upper bound: a branch with many slices has many review tasks.
function parseConcurrency(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new InvalidArgumentError("Give a whole number of 1 or more.");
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

type RunProfiles = {
  reviewers: ReviewerSpec[];
  fast: SessionProfile;
  strong: SessionProfile;
};

type ModelLists = {
  claude: () => Promise<ModelInfo[]>;
  codex: () => Promise<CodexModel[]>;
};

// Asks Claude Code and Codex once per run what their shorthands stand for, so every session and the report name one
// exact version.
export async function buildRunProfiles(
  options: ReviewOptions,
  requestedModels: readonly ModelSpec[],
  neededProviders: ReadonlySet<ProviderId>,
  view: Pick<ProgressView, "note" | "warn">,
  onSessionEnd: (stats: SessionStats) => void,
  listModels: ModelLists = { claude: listClaudeModels, codex: listCodexModels },
): Promise<RunProfiles> {
  const keepSessions = options.keepSessions;
  const claudeModels = neededProviders.has("claude") ? await listModels.claude() : [];
  const codexModels = neededProviders.has("codex") ? await codexModelsOrNone(listModels.codex, view) : [];
  const exactModels = new Map<string, string | undefined>();
  const exactModelFor = (model: string): string | undefined => {
    if (!exactModels.has(model)) {
      const exact = exactClaudeModel(claudeModels, model) ?? exactCodexModel(codexModels, model, (text) => view.warn(text));
      exactModels.set(model, exact);
    }
    return exactModels.get(model);
  };
  const profileFor = (model: string, effort: EffortLevel | null): SessionProfile => ({
    model,
    exactModel: exactModelFor(model),
    effort,
    keepSessions,
    onSessionEnd,
  });
  if (keepSessions) view.note("Keeping session transcripts in ~/.claude/projects. History records each session's ID.");
  if (options.debug) {
    const effort = lowestEffort(claudeModels, HAIKU_MODEL);
    const debugProfile = profileFor(HAIKU_MODEL, effort);
    view.note(`Debug mode: ${exactModel(debugProfile)}, effort ${effort ?? "not supported"}. Not a real review.`);
    return {
      reviewers: buildReviewerSpecs([debugProfile]),
      fast: debugProfile,
      strong: debugProfile,
    };
  }
  const reviewerProfiles = requestedModels.map((spec) =>
    profileFor(spec.model, spec.effort ?? options.reasoning ?? LENS_EFFORT),
  );
  const orchestrationProvider = selectOrchestrationProvider(neededProviders);
  const { fast, strong } = providerMetadata(orchestrationProvider).orchestration;
  return {
    reviewers: buildReviewerSpecs(reviewerProfiles),
    fast: profileFor(fast.model, fast.effort),
    strong: profileFor(strong.model, strong.effort),
  };
}

// Codex lists its models through a debug command, which may change. A failure falls back to known versions.
async function codexModelsOrNone(list: ModelLists["codex"], view: Pick<ProgressView, "warn">): Promise<CodexModel[]> {
  try {
    return await list();
  } catch (error) {
    view.warn(`Could not read the model list from Codex: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

function planDetail(plan: ReviewPlan): string {
  const source = plan.pullRequest
    ? `from PR #${plan.pullRequest.number}`
    : plan.userSupplied
      ? "from your description"
      : "inferred";
  return [source, ...(plan.reusedFromRun ? [`reused from run ${plan.reusedFromRun}`] : [])].join(" · ");
}

// Reuses the plan of an earlier run with the same plan prompts, so repeated runs on one commit share a plan.
async function resolvePlan(
  prepared: PreparedReview,
  description: AuthorDescription | undefined,
  options: ReviewOptions,
  profile: SessionProfile,
  recording: Recording,
  view: ProgressView,
): Promise<ReviewPlan> {
  const repoGuidance = await loadRepoGuidance(prepared.snapshot.dir);
  if (!options.freshIntent) {
    const key = { ...planPrompts(prepared, { description, repoGuidance }), model: exactModel(profile) };
    const reused = recordSafely(recording, view, () => recording.history?.findPlan(key));
    if (reused) return reused;
  }
  return planReview(prepared, { description, repoGuidance, profile });
}

async function reviewWithBoard(
  prepared: PreparedReview,
  plan: ReviewPlan,
  lenses: readonly Lens[],
  sliceDiffs: ReadonlyMap<string, string>,
  reviewers: readonly ReviewerSpec[],
  view: ProgressView,
  concurrency: number | undefined,
  options: { label?: string; idPrefix?: string; skipWarmup?: boolean; forceConditional?: boolean } = {},
): Promise<{ results: LensResult[]; sharedPrompt: string }> {
  const { label = "Review", idPrefix, skipWarmup, forceConditional } = options;
  // The board is a table with one row per reviewer and one column per active lens.
  const rowByTag = new Map(reviewers.map((reviewer) => [reviewer.tag, formatModelSpec(reviewer.tag, reviewer.profile.effort)]));
  const tasks = buildReviewTasks(plan, { lenses, forceConditional, sliceDiffs, idPrefix, reviewers });
  const activeColumns = lenses.map((lens) => lens.id).filter((id) => tasks.some((task) => task.lens.id === id));
  view.beginBoard(
    label,
    tasks.map((task) => ({
      key: task.id,
      label: task.label,
      group: task.group,
      row: task.reviewerTag === undefined ? undefined : rowByTag.get(task.reviewerTag),
      column: task.lens.id,
    })),
    (count) => nounFor(count, "finding"),
    { columns: activeColumns },
  );
  const review = await runLenses(prepared, plan, {
    lenses,
    forceConditional,
    sliceDiffs,
    idPrefix,
    skipWarmup,
    reviewers,
    concurrency,
    onStart: (task) => view.start(task.id, task.label),
    onEnd: (task, result) =>
      result.status === "completed" ? view.succeed(task.id, { count: result.findings.length }) : view.fail(task.id, result.error),
  });
  view.endBoard();
  return review;
}

async function dedupeWithProgress(
  findings: readonly Finding[],
  plan: ReviewPlan,
  profile: SessionProfile,
  view: ProgressView,
): Promise<DedupeResult> {
  // With one finding or none there is nothing to merge, and no session runs.
  if (findings.length <= 1) return dedupeFindings(findings, { plan, profile });
  view.start(DEDUPE_SESSION, "Dedupe");
  const dedupe = await dedupeFindings(findings, { plan, profile });
  if (dedupe.error) view.fail(DEDUPE_SESSION, `findings left ungrouped: ${dedupe.error}`);
  else {
    view.succeed(DEDUPE_SESSION, {
      count: dedupe.groups.length,
      model: profileLabel(profile),
      unit: nounFor(dedupe.groups.length, "candidate"),
      detail: `from ${plural(findings.length, "finding")}`,
    });
  }
  return dedupe;
}

async function verifyWithBoard(
  prepared: PreparedReview,
  dedupe: DedupeResult,
  findings: readonly Finding[],
  sharedPrompt: string,
  profile: SessionProfile,
  view: ProgressView,
  options: ReviewOptions,
): Promise<VerifyResult> {
  const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
  const batches = batchCandidates(dedupe.groups, findingsById);
  // A recheck covers one candidate, and shows under the first pass batch that judged it.
  const firstBatchOf = new Map(batches.flatMap((batch) => batch.candidates.map((candidate) => [candidate.id, batch.id] as const)));
  const rechecks = new Set<string>();
  view.beginBoard(
    "Verify",
    batches.map((batch) => ({ key: batch.id, label: batchLabel(batch) })),
    () => "kept",
    { model: profileLabel(profile) },
  );
  const verify = await verifyCandidates(prepared, dedupe.groups, findings, {
    sharedPrompt,
    profile,
    concurrency: options.concurrency,
    includeLow: options.includeLow,
    onRecheckQueued: (batch) => {
      rechecks.add(batch.id);
      const parent = batch.candidates[0] && firstBatchOf.get(batch.candidates[0].id);
      view.addBoardTask({ key: batch.id, label: "↳ recheck", ...(parent ? { parent } : {}) });
    },
    onBatchStart: (batch) => view.start(batch.id, batchLabel(batch)),
    onBatchEnd: (batch, { kept, verdicts, error }) =>
      error ? view.fail(batch.id, error) : view.succeed(batch.id, verifyOutcome(batch, kept, verdicts, rechecks.has(batch.id))),
  });
  const { kept, dropped, unverified } = verify.stats;
  view.endBoard({
    count: kept,
    unit: "kept",
    detail: [`${dropped} dropped`, ...(unverified > 0 ? [`${unverified} unverified`] : [])].join(" · "),
  });
  return verify;
}

const CANDIDATE_LABEL_LENGTH = 25;

// A candidate's id without its g1- style number, cut to fit its column.
export function candidateLabel(id: string): string {
  const name = id.replace(/^g\d+-/, "") || id;
  return name.length > CANDIDATE_LABEL_LENGTH ? `${name.slice(0, CANDIDATE_LABEL_LENGTH - 1)}…` : name;
}

function batchLabel(batch: VerifyBatch): string {
  const [only] = batch.candidates;
  return batch.candidates.length === 1 && only ? candidateLabel(only.id) : plural(batch.candidates.length, "candidate");
}

// One candidate gets a tick or a cross and its priority or drop reason. A batch of several counts what it kept. A
// recheck counts nothing itself, because its decision replaces the first pass decision.
export function verifyOutcome(batch: VerifyBatch, kept: number, verdicts: readonly VerifierItem[], recheck: boolean): Outcome {
  if (batch.candidates.length > 1) return { count: kept, detail: `${kept} kept · ${batch.candidates.length - kept} dropped` };
  const [verdict] = verdicts;
  if (!verdict) return recheck ? { detail: "no verdict" } : { count: kept, detail: "no verdict" };
  return { passed: verdict.verdict === "keep", detail: verdictText(verdict) };
}

// Priority for a kept candidate, the drop reason for a dropped one. The tick or cross says which.
function verdictText(verdict: VerifierItem): string {
  if (verdict.verdict === "keep") return verdict.priority ? `${verdict.priority} priority` : "kept";
  return verdict.dropReason ? verdict.dropReason.replaceAll("_", " ") : "dropped";
}

function profileLabel(profile: SessionProfile): string {
  return formatModelSpec(shortModelLabel(profile.model), profile.effort);
}

// Skipped when there are too few shown groups to connect. Also skipped when dedupe failed: its fallback gives every
// finding its own group, so lenses that raised the same issue would look like a shared cause. A failed session leaves
// the report without a structure section.
async function synthesizeWithProgress(
  prepared: PreparedReview,
  plan: ReviewPlan,
  dedupe: DedupeResult,
  groups: readonly VerifiedGroup[],
  findings: readonly Finding[],
  profile: SessionProfile,
  view: ProgressView,
): Promise<SynthesisResult | undefined> {
  if (dedupe.error || groups.length < MIN_SYNTHESIS_GROUPS) return undefined;
  view.start(SYNTHESIS_SESSION, "Synthesis");
  const synthesis = await synthesize({ prepared, plan, groups, findings, profile });
  if (synthesis.error) view.fail(SYNTHESIS_SESSION, synthesis.error);
  else {
    const items = synthesis.items.length;
    const model = profileLabel(profile);
    view.succeed(SYNTHESIS_SESSION, items > 0 ? { count: items, model, unit: nounFor(items, "item") } : { model, detail: "nothing connects" });
  }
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
    view.succeed("pull-request", { detail: `none used: ${lookup.reason}` });
    return undefined;
  }
  const pr = lookup.pullRequest;
  const stale = pr.headRefOid === prepared.refs.currentCommit ? [] : ["head differs from the reviewed commit"];
  view.succeed("pull-request", { detail: [`#${pr.number} ${pr.state.toLowerCase()}`, ...stale].join(" · ") });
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
  const view = new ProgressView({ plain: options.plain });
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
  writeNudge(updateNudge(await updates), { plain: options.plain });
}

async function reviewWithProgress(options: ReviewOptions, view: ProgressView, recording: Recording): Promise<void> {
  view.title("clueless review");
  const requestedModels: ModelSpec[] = options.debug
    ? [{ model: HAIKU_MODEL, provider: "claude" }]
    : options.models && options.models.length > 0
      ? options.models
      : [{ model: OPUS_MODEL, provider: providerForModel(OPUS_MODEL) }];
  const neededProviders = new Set<ProviderId>(requestedModels.map((spec) => spec.provider));
  await view.task("prerequisites", "Prerequisites", () => checkPrerequisites(prerequisitesFor(neededProviders)));
  recording.history = openHistory(view);
  const profiles = await buildRunProfiles(options, requestedModels, neededProviders, view, (stats) => {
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
    (result) => ({
      count: result.changedFiles.length,
      unit: nounFor(result.changedFiles.length, "file"),
      // The pull request row already names the branches.
      ...(target ? {} : { detail: `${result.refs.currentBranch} vs ${result.refs.baseBranch}` }),
    }),
  );
  for (const warning of await reviewWarnings(prepared)) view.warn(warning);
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
        model: exactModel(profiles.reviewers[0]!.profile),
        debug: options.debug,
        userIntent: options.intent,
        only: options.only?.map((lens) => lens.id),
      });
    } catch (error) {
      historyFailed(recording, view, error);
    }
    await reviewAndReport(prepared, options, profiles, view, recording, target?.pullRequest);
  } finally {
    await removeSnapshots(prepared);
  }
}

async function reviewAndReport(
  prepared: PreparedReview,
  options: ReviewOptions,
  profiles: RunProfiles,
  view: ProgressView,
  recording: Recording,
  pullRequest?: PullRequest,
): Promise<void> {
  const { run } = recording;
  let plan: ReviewPlan | undefined;
  let report: string | undefined;
  try {
    let planError: string | undefined;
    const description = await authorDescription(prepared, options, view, pullRequest);
    view.start(PLAN_SESSION, "Plan");
    try {
      plan = await resolvePlan(prepared, description, options, profiles.fast, recording, view);
      view.succeed(PLAN_SESSION, {
        count: plan.slices.length,
        // A reused plan ran no session.
        ...(plan.reusedFromRun ? {} : { model: profileLabel(profiles.fast) }),
        unit: nounFor(plan.slices.length, "slice"),
        detail: planDetail(plan),
      });
    } catch (error) {
      planError = error instanceof Error ? error.message : String(error);
      plan = planFromAuthor(prepared, description);
      view.fail(PLAN_SESSION, `${description ? "using the description as is" : "continuing without it"}: ${planError}`);
    }
    const sliceDiffs = await writeSliceDiffs(prepared, plan.slices);

    const activeLenses = options.only ?? LENSES;
    const forceConditional = Boolean(options.only);
    const firstPass = await reviewWithBoard(
      prepared,
      plan,
      activeLenses,
      sliceDiffs,
      profiles.reviewers,
      view,
      options.concurrency,
      { forceConditional },
    );
    let lensResults = firstPass.results;
    const { sharedPrompt } = firstPass;
    if (shouldRetryEmptyReview(lensResults)) {
      const retryPass = await reviewWithBoard(
        prepared,
        plan,
        activeLenses,
        sliceDiffs,
        profiles.reviewers,
        view,
        options.concurrency,
        {
          label: "Review (retry)",
          idPrefix: RETRY_TASK_PREFIX,
          skipWarmup: true,
          forceConditional,
        },
      );
      lensResults = [...lensResults, ...retryPass.results];
    }
    const findings = collectLensFindings(lensResults);
    const dedupe = await dedupeWithProgress(findings, plan, profiles.fast, view);
    const verify =
      dedupe.groups.length > 0
        ? await verifyWithBoard(prepared, dedupe, findings, sharedPrompt, profiles.strong, view, options)
        : await verifyCandidates(prepared, [], findings, { sharedPrompt });
    recordSafely(recording, view, () => run?.recordVerifiedFindings({ findings, groups: verify.groups }));
    const shownGroups = verify.groups.filter((group) => group.shown);
    const synthesis = options.skipSynthesis
      ? undefined
      : await synthesizeWithProgress(prepared, plan, dedupe, shownGroups, findings, profiles.strong, view);

    const failed = lensResults.filter((result) => result.status === "failed").length;
    const reportInput: ReportInput = {
      prepared,
      plan,
      planError,
      lensResults,
      dedupe,
      verify,
      synthesis,
      sessions: view.sessions,
      debug: options.debug,
      runName: run?.name,
      reviewerSetup: profiles.reviewers
        .map((reviewer) => formatModelEffort(exactModel(reviewer.profile), reviewer.profile.effort))
        .join(" + "),
      only: options.only?.map((lens) => lens.id),
    };
    report = renderReport(reportInput);
    // History keeps the Markdown. The file gets the format its extension asks for.
    if (options.output) {
      await Bun.write(options.output, reportFormat(options.output) === "yaml" ? renderReportYaml(reportInput) : report);
    }
    const { hiddenLow } = verify.stats;
    view.stage("Report", {
      count: shownGroups.length,
      unit: nounFor(shownGroups.length, "finding"),
      detail: [
        ...(hiddenLow > 0 ? [`${hiddenLow} low hidden · --include-low shows them`] : []),
        ...(options.output ? [`written to ${options.output}`] : []),
      ].join(" · "),
    });
    view.finish(
      [
        ...(failed > 0 ? [`${plural(failed, "review task")} failed`] : []),
        formatTokens(view.tokens),
        ...(view.priced ? [formatCost(view.costUsd)] : []),
        ...(run ? [`run ${run.name}`] : []),
      ].join(" · "),
    );
    if (!options.output) process.stdout.write(`\n${formatForStdout(report, { plain: options.plain })}`);
    if (lensResults.length > 0 && failed === lensResults.length) {
      throw new Error("Every review task failed. See Limitations in the report.");
    }
    recordSafely(recording, view, () => run?.finish({ status: "completed", plan, synthesis, costUsd: view.costUsd, report }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordSafely(recording, view, () =>
      run?.finish({ status: "failed", error: message, plan, costUsd: view.costUsd, report }),
    );
    throw error;
  }
}

if (import.meta.main) {
  try {
    const program = createProgram();
    if (process.argv.length <= 2) process.stdout.write(helpGuide(program));
    else await program.parseAsync(process.argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
