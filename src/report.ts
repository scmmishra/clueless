import type { CompileResult } from "./pipeline/compile.ts";
import { collectFindings, COMPILE_SESSION } from "./pipeline/compile.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult } from "./pipeline/reviewers.ts";
import { SYNTHESIS_SESSION, type SynthesisResult } from "./pipeline/synthesis.ts";
import { formatCost, plural } from "./format.ts";
import type { SessionCost } from "./progress.ts";
import type { CompiledGroup, Finding, IntentBrief, SynthesisItem } from "./schema.ts";

export type ReportInput = {
  prepared: PreparedReview;
  intent?: IntentBrief;
  intentError?: string;
  reviewerResults: readonly ReviewerResult[];
  compile: CompileResult;
  // Missing when synthesis was skipped because there were too few groups.
  synthesis?: SynthesisResult;
  sessions: readonly SessionCost[];
  debug?: boolean;
  // The run's name, so a saved report says which run to label.
  runName?: string;
  // The model and effort the reviewers ran with.
  reviewerSetup?: string;
  // Set when the run was limited to these reviewers.
  only?: readonly string[];
};

// Long lines are hard to read even on wide terminals.
const MAX_TERMINAL_COLUMNS = 100;
const DEBUG_NOTICE = "**Debug run: Haiku at the lowest effort. Not a real review.**";
// People and agents both read the report, and neither knows Clueless's conventions. Shown only when there is something
// to act on.
export const READING_GUIDE = [
  "**How to read this review.** Findings are questions, not verdicts. Check each one against the code before acting on it.",
  "Start with Structure, if present: it names the larger problems behind several findings, and fixing one can remove or",
  "shrink those findings. Findings are ordered by priority. \"Raised by\" several reviewers means more confidence, not proof.",
  "Items tagged `judgement` rest on design quality alone, so treat them as suggestions to discuss.",
].join(" ");

export function renderReport(input: ReportInput): string {
  const { prepared } = input;
  const { refs } = prepared;
  const findingsById = new Map(collectFindings(input.reviewerResults).map((finding) => [finding.id, finding]));
  const groups = input.compile.compiled.groups;

  const lines = [
    "# Clueless review",
    "",
    `Reviewed ${refs.currentBranch} (${short(refs.currentCommit)}) against ${refs.baseBranch} (merge base ${short(refs.mergeBase)}).`,
    `${plural(prepared.changedFiles.length, "changed file")}, ${plural(prepared.commits.length, "commit")}.${input.runName ? ` Run ${input.runName}.` : ""}`,
    ...(input.debug ? ["", DEBUG_NOTICE] : []),
    ...(groups.length > 0 ? ["", READING_GUIDE] : []),
    "",
    "## Assessment",
    "",
    ...(input.intent
      ? [`**Intent (${intentSource(input.intent)}):** ${input.intent.outcome}`, ""]
      : []),
    ...(input.intent?.reach ? [`**Reach:** ${input.intent.reach.level}. ${input.intent.reach.reason}`, ""] : []),
    ...(input.intent && input.intent.otherGoals.length > 0
      ? ["**Other goals in this branch:**", "", ...input.intent.otherGoals.map((goal) => `- ${goal}`), ""]
      : []),
    groups.length === 0
      ? "No findings. This does not prove the approach is the best one."
      : `${plural(groups.length, "finding")}.`,
    "",
  ];

  const synthesisItems = input.synthesis?.items ?? [];
  if (synthesisItems.length > 0) {
    lines.push("## Structure", "");
    synthesisItems.forEach((item, index) => lines.push(...renderSynthesisItem(item, index + 1)));
  }

  if (groups.length > 0) {
    lines.push("## Findings", "");
    groups.forEach((group, index) => lines.push(...renderGroup(group, index + 1, findingsById)));
  }

  lines.push("## Limitations", "", ...listOrNone(limitations(input)), "");
  lines.push("## Sessions", "", ...renderSessions(input), "");
  return `${lines.join("\n").trimEnd()}\n`;
}

// Group numbers match the numbered findings below the section.
function renderSynthesisItem(item: SynthesisItem, number: number): string[] {
  const label = item.kind === "tension" ? "Tension" : `Cause (${item.level})`;
  const groups = item.groups.map((group) => `${group}`).join(", ");
  const lines = [`### S${number}. ${item.title}`, "", `${label} · findings ${groups}`, ""];
  if (item.counterfactual) lines.push(`**If this changed:** ${item.counterfactual}`, "");
  if (item.remains) lines.push(`**What remains:** ${item.remains}`, "");
  lines.push(`**Evidence:** ${item.evidence}`, "");
  lines.push(`**${item.kind === "tension" ? "Position" : "Direction"}:** ${item.direction}`, "");
  lines.push(`**Would be wrong if:** ${item.wouldBeWrongIf}`, "");
  return lines;
}

function intentSource(intent: IntentBrief): string {
  const source = intent.pullRequest
    ? `from PR #${intent.pullRequest.number}`
    : intent.userSupplied
      ? "from the author"
      : "inferred";
  return intent.reusedFromRun ? `${source}, reused from run ${intent.reusedFromRun}` : source;
}

function renderGroup(group: CompiledGroup, number: number, findingsById: Map<string, Finding>): string[] {
  const sources = group.sourceFindingIds.flatMap((id) => findingsById.get(id) ?? []);
  const reviewers = [...new Set(sources.map((finding) => finding.reviewerId))];
  const assumptions = [...new Set(sources.flatMap((finding) => finding.assumptions))];
  const tags = [
    `\`${group.level}\``,
    `\`${group.priority}\``,
    `raised by ${reviewers.join(", ")}`,
    ...(sources.some((finding) => finding.preExisting) ? ["builds on pre-existing code"] : []),
    // A group counts as judgement only when no source finding rests on something citable.
    ...(sources.length > 0 && sources.every((finding) => finding.basis === "judgement") ? ["judgement"] : []),
  ];

  // Markdown joins consecutive lines into one paragraph, so every field gets its own block.
  const lines = [
    `### ${number}. ${group.summary}`,
    "",
    tags.join(" · "),
    "",
  ];
  lines.push(`**Decision:** ${group.decision}`, "");
  if (group.cause) lines.push(`**Cause:** ${group.cause}`, "");
  lines.push(`**Locations:** ${locations(sources).join(", ")}`, "");
  lines.push("**Evidence:**", "", ...group.evidence.map((item) => `- ${item}`), "");
  lines.push(`**Consequence:** ${group.consequence}`, "");
  lines.push(group.remedies.length > 1 ? "**Alternatives:**" : "**Alternative:**", "");
  lines.push(...group.remedies.map((remedy) => `- ${remedy}`), "");
  lines.push(`**Tradeoff:** ${group.tradeoff}`, "");
  if (assumptions.length > 0) {
    lines.push("**Assumptions:**", "", ...assumptions.map((item) => `- ${item}`), "");
  }
  if (group.contradictions.length > 0) {
    lines.push("**Contradictions:**", "", ...group.contradictions.map((item) => `- ${item}`), "");
  }
  return lines;
}

function locations(sources: readonly Finding[]): string[] {
  const unique = new Map<string, string>();
  for (const finding of sources) {
    const location = `${finding.file}:${finding.lines.start}-${finding.lines.end}`;
    const note = finding.locationNote ? ` (unverified: ${finding.locationNote})` : "";
    unique.set(location, `\`${location}\`${note}`);
  }
  return [...unique.values()];
}

// Renders the markdown report as styled terminal text. Files and pipes get the markdown itself.
export function formatForStdout(markdown: string): string {
  if (!process.stdout.isTTY) return markdown;
  return Bun.markdown.ansi(markdown, {
    colors: !process.env.NO_COLOR,
    hyperlinks: true,
    columns: Math.min(process.stdout.columns || MAX_TERMINAL_COLUMNS, MAX_TERMINAL_COLUMNS),
  });
}

function limitations(input: ReportInput): string[] {
  const items: string[] = [];
  if (input.only) items.push(`Ran only ${input.only.join(", ")}. This is not a full review.`);
  for (const result of input.reviewerResults) {
    if (result.status === "failed") items.push(`Reviewer ${result.reviewerId} failed: ${result.error}`);
  }
  if (input.compile.error) items.push(`Compile failed, findings are not grouped: ${input.compile.error}`);
  if (input.synthesis?.error) items.push(`Synthesis failed, the report has no structure section: ${input.synthesis.error}`);
  const pr = input.intent?.pullRequest;
  if (pr && pr.headCommit !== input.prepared.refs.currentCommit) {
    items.push(`PR #${pr.number}'s head is ${short(pr.headCommit)}, not the reviewed commit. Its description may be out of date.`);
  }
  if (input.intentError) {
    const fallback = input.intent ? "reviewers used the author's description as is" : "reviewers worked without it";
    items.push(`Intent brief failed, ${fallback}: ${input.intentError}`);
  }
  for (const entry of input.prepared.excludedChangedFiles) {
    items.push(`Not reviewed: ${entry.path} (${entry.reason})`);
  }
  return items;
}

function renderSessions(input: ReportInput): string[] {
  const costs = new Map(input.sessions.map((session) => [session.name, session.costUsd]));
  const cost = (name: string) => {
    const usd = costs.get(name);
    return usd === undefined ? "" : ` · ${formatCost(usd)}`;
  };
  const total = input.sessions.reduce((sum, session) => sum + session.costUsd, 0);
  // Sessions named "<reviewer>:<step>" support a reviewer, such as an expert's design turn.
  const steps = (reviewerId: string) =>
    input.sessions
      .filter((session) => session.name.startsWith(`${reviewerId}:`))
      .map((session) => `- ${session.name}${cost(session.name)}`);
  return [
    ...(input.reviewerSetup ? [`Reviewers: ${input.reviewerSetup}`, ""] : []),
    `- intent: ${input.intentError ? "failed" : input.intent?.reusedFromRun ? "reused" : "done"}${cost("intent")}`,
    ...input.reviewerResults.flatMap((result) => [
      ...steps(result.reviewerId),
      `- ${result.reviewerId}: ${result.status === "failed" ? "failed" : plural(result.findings.length, "finding")}${cost(result.reviewerId)}`,
    ]),
    ...(costs.has(COMPILE_SESSION)
      ? [`- ${COMPILE_SESSION}: ${input.compile.error ? "failed" : "done"}${cost(COMPILE_SESSION)}`]
      : []),
    ...(input.synthesis
      ? [
          `- ${SYNTHESIS_SESSION}: ${input.synthesis.error ? "failed" : plural(input.synthesis.items.length, "item")}${cost(SYNTHESIS_SESSION)}`,
        ]
      : []),
    "",
    `Estimated total: ${formatCost(total)}`,
  ];
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function listOrNone(items: readonly string[]): string[] {
  return items.length === 0 ? ["- None"] : items.map((item) => `- ${item}`);
}
