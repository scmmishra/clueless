import type { CompileResult } from "./pipeline/compile.ts";
import { collectFindings } from "./pipeline/compile.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult } from "./pipeline/reviewers.ts";
import type { CompiledGroup, Finding, IntentBrief } from "./schema.ts";

export type ReportInput = {
  prepared: PreparedReview;
  intent?: IntentBrief;
  intentError?: string;
  reviewerResults: readonly ReviewerResult[];
  compile: CompileResult;
  debug?: boolean;
};

const DELIBERATION_STATUS = "not deliberated";
// Long lines are hard to read even on wide terminals.
const MAX_TERMINAL_COLUMNS = 100;
const DEBUG_NOTICE = "**Debug run: Haiku at the lowest effort. Not a real review.**";

export function renderReport(input: ReportInput): string {
  const { prepared, reviewerResults, compile } = input;
  const { refs } = prepared;
  const findingsById = new Map(collectFindings(reviewerResults).map((finding) => [finding.id, finding]));
  const groups = compile.compiled.groups;

  const lines = [
    "# Clueless review",
    "",
    `Reviewed ${refs.currentBranch} (${short(refs.currentCommit)}) against ${refs.baseBranch} (merge base ${short(refs.mergeBase)}).`,
    `${prepared.changedFiles.length} changed files, ${prepared.commits.length} commits.`,
    ...(input.debug ? ["", DEBUG_NOTICE] : []),
    "",
    "## Assessment",
    "",
    ...(input.intent ? [`**Intent:** ${input.intent.summary}`, ""] : []),
    groups.length === 0
      ? "No findings. This does not prove the approach is the best one."
      : `${groups.length} findings. Findings are ${DELIBERATION_STATUS}: no second model has checked them yet.`,
    "",
  ];

  if (groups.length > 0) {
    lines.push("## Findings", "");
    groups.forEach((group, index) => lines.push(...renderGroup(group, index + 1, findingsById)));
  }

  lines.push("## Limitations", "", ...listOrNone(limitations(input)), "");
  lines.push("## Reviewers", "", ...reviewerResults.map(renderReviewer), "");
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderGroup(group: CompiledGroup, number: number, findingsById: Map<string, Finding>): string[] {
  const sources = group.sourceFindingIds.flatMap((id) => findingsById.get(id) ?? []);
  const reviewers = [...new Set(sources.map((finding) => finding.reviewerId))];

  // Markdown joins consecutive lines into one paragraph, so every field gets its own block.
  const lines = [
    `### ${number}. ${group.summary}`,
    "",
    `\`${group.priority}\` · raised by ${reviewers.join(", ")} · ${DELIBERATION_STATUS}`,
    "",
  ];
  lines.push(`**Decision:** ${group.decision}`, "");
  lines.push(`**Locations:** ${locations(sources).join(", ")}`, "");
  lines.push("**Evidence:**", "", ...group.evidence.map((item) => `- ${item}`), "");
  lines.push(`**Consequence:** ${group.consequence}`, "");
  lines.push(group.remedies.length > 1 ? "**Alternatives:**" : "**Alternative:**", "");
  lines.push(...group.remedies.map((remedy) => `- ${remedy}`), "");
  lines.push(`**Tradeoff:** ${group.tradeoff}`, "");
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
  for (const result of input.reviewerResults) {
    if (result.status === "failed") items.push(`Reviewer ${result.reviewerId} failed: ${result.error}`);
  }
  if (input.intentError) items.push(`Intent brief failed, reviewers worked without it: ${input.intentError}`);
  if (input.compile.error) items.push(`Compile failed, findings are not grouped: ${input.compile.error}`);
  for (const entry of input.prepared.excludedChangedFiles) {
    items.push(`Not reviewed: ${entry.path} (${entry.reason})`);
  }
  return items;
}

function renderReviewer(result: ReviewerResult): string {
  if (result.status === "failed") return `- ${result.reviewerId}: failed`;
  const cost = result.costUsd === undefined ? "" : `, about $${result.costUsd.toFixed(2)}`;
  return `- ${result.reviewerId}: ${result.findings.length} findings${cost}`;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function listOrNone(items: readonly string[]): string[] {
  return items.length === 0 ? ["- None"] : items.map((item) => `- ${item}`);
}
