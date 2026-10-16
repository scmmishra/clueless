import type { CompileResult } from "./pipeline/compile.ts";
import { collectFindings } from "./pipeline/compile.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult, Track } from "./pipeline/reviewers.ts";
import { formatCost, plural } from "./format.ts";
import type { SessionCost } from "./progress.ts";
import type { CompiledGroup, Finding, IntentBrief } from "./schema.ts";

export type TrackReport = {
  track: Track;
  reviewerResults: readonly ReviewerResult[];
  compile: CompileResult;
  // Name of the track's compile session.
  compileSession: string;
};

export type ReportInput = {
  prepared: PreparedReview;
  intent?: IntentBrief;
  intentError?: string;
  tracks: readonly TrackReport[];
  sessions: readonly SessionCost[];
  debug?: boolean;
};

const DELIBERATION_STATUS = "not deliberated";
// Long lines are hard to read even on wide terminals.
const MAX_TERMINAL_COLUMNS = 100;
const DEBUG_NOTICE = "**Debug run: Haiku at the lowest effort. Not a real review.**";

export function renderReport(input: ReportInput): string {
  const { prepared } = input;
  const { refs } = prepared;
  const findingsById = new Map(
    input.tracks.flatMap((track) => collectFindings(track.reviewerResults)).map((finding) => [finding.id, finding]),
  );
  const total = input.tracks.reduce((sum, track) => sum + track.compile.compiled.groups.length, 0);

  const lines = [
    "# Clueless review",
    "",
    `Reviewed ${refs.currentBranch} (${short(refs.currentCommit)}) against ${refs.baseBranch} (merge base ${short(refs.mergeBase)}).`,
    `${plural(prepared.changedFiles.length, "changed file")}, ${plural(prepared.commits.length, "commit")}.`,
    ...(input.debug ? ["", DEBUG_NOTICE] : []),
    "",
    "## Assessment",
    "",
    ...(input.intent
      ? [`**Intent (${input.intent.userSupplied ? "from the author" : "inferred"}):** ${input.intent.outcome}`, ""]
      : []),
    ...(input.intent && input.intent.otherGoals.length > 0
      ? ["**Other goals in this branch:**", "", ...input.intent.otherGoals.map((goal) => `- ${goal}`), ""]
      : []),
    ...input.tracks.map((track) => `- ${track.track.title}: ${plural(track.compile.compiled.groups.length, "finding")}`),
    "",
    total === 0
      ? "No findings. This does not prove the approach is the best one."
      : `Findings are ${DELIBERATION_STATUS}: no second model has checked them yet.`,
    "",
  ];

  // Numbering continues across tracks, so each finding has one number in the report.
  let number = 0;
  input.tracks.forEach((track, index) => {
    lines.push(`## Track ${index + 1}: ${track.track.title}`, "");
    const groups = track.compile.compiled.groups;
    if (groups.length === 0) lines.push("No findings.", "");
    for (const group of groups) lines.push(...renderGroup(group, ++number, findingsById));
  });

  lines.push("## Limitations", "", ...listOrNone(limitations(input)), "");
  lines.push("## Sessions", "", ...renderSessions(input), "");
  return `${lines.join("\n").trimEnd()}\n`;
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
    DELIBERATION_STATUS,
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
  for (const track of input.tracks) {
    for (const result of track.reviewerResults) {
      if (result.status === "failed") items.push(`Reviewer ${result.reviewerId} failed: ${result.error}`);
    }
    if (track.compile.error) {
      items.push(`${track.track.title} compile failed, findings are not grouped: ${track.compile.error}`);
    }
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
  const trackLines = input.tracks.flatMap((track) => [
    ...track.reviewerResults.map(
      (result) =>
        `- ${result.reviewerId}: ${result.status === "failed" ? "failed" : plural(result.findings.length, "finding")}${cost(result.reviewerId)}`,
    ),
    ...(costs.has(track.compileSession)
      ? [`- ${track.compileSession}: ${track.compile.error ? "failed" : "done"}${cost(track.compileSession)}`]
      : []),
  ]);
  return [
    `- intent: ${input.intentError ? "failed" : "done"}${cost("intent")}`,
    ...trackLines,
    // Sessions that support a task, such as an expert's design turn.
    ...input.sessions
      .filter((session) => session.name.includes(":"))
      .map((session) => `- ${session.name}${cost(session.name)}`),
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
