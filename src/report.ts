import { DEDUPE_SESSION, type DedupeResult } from "./pipeline/dedupe.ts";
import { collectLensFindings, type LensResult } from "./pipeline/lenses.ts";
import { PLAN_SESSION } from "./pipeline/plan.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import { SYNTHESIS_SESSION, type SynthesisResult } from "./pipeline/synthesis.ts";
import { VERIFY_RECHECK_PREFIX, VERIFY_SESSION_PREFIX, type VerifyResult, type VerifyStats } from "./pipeline/verify.ts";
import { formatCost, plural } from "./format.ts";
import type { SessionCost } from "./progress.ts";
import { DropReasonSchema, type Finding, type ReviewPlan, type SynthesisItem, type VerifiedGroup } from "./schema.ts";

export type ReportInput = {
  prepared: PreparedReview;
  // The author's description stands in when the plan session failed.
  plan?: ReviewPlan;
  planError?: string;
  lensResults: readonly LensResult[];
  dedupe: DedupeResult;
  verify: VerifyResult;
  // Missing when synthesis was skipped because there were too few groups.
  synthesis?: SynthesisResult;
  sessions: readonly SessionCost[];
  debug?: boolean;
  // The run's name, so a saved report says which run to label.
  runName?: string;
  // The model and effort the reviewers ran with.
  reviewerSetup?: string;
  // Set when the run was limited to these lenses.
  only?: readonly string[];
};

// Long lines are hard to read even on wide terminals.
const MAX_TERMINAL_COLUMNS = 100;
const DEBUG_NOTICE = "**Debug run: Haiku at the lowest effort. Not a real review.**";
// People and agents both read the report, and neither knows Clueless's conventions. Shown only when there is something
// to act on.
// When a verifier failed, the guide does not claim that every finding was checked.
export function readingGuide(stats: Pick<VerifyStats, "unverified">): string {
  return [
    "**How to read this review.**",
    stats.unverified > 0
      ? "A verifier checked each finding against the code, except the ones kept unverified."
      : "A verifier checked each finding against the code.",
    "Findings are ordered by priority.",
    "Start with Structure, if present: it names the larger problems behind several findings, and fixing one can remove or",
    "shrink those findings. A verifier can still be wrong, so check each finding against the code before acting on it.",
  ].join(" ");
}

export function renderReport(input: ReportInput): string {
  const { prepared } = input;
  const { refs } = prepared;
  const findingsById = new Map(collectLensFindings(input.lensResults).map((finding) => [finding.id, finding]));
  const groups = shownGroups(input);
  const { plan } = input;
  const { stats } = input.verify;
  const unverifiedNotice =
    stats.unverified > 0
      ? stats.checked === 0
        ? `**Warning: verification failed for all ${plural(stats.unverified, "candidate")}. Findings below are raw, unverified candidates — see Limitations.**`
        : `**Warning: ${plural(stats.unverified, "candidate")} could not be verified — see Limitations.**`
      : undefined;

  const lines = [
    "# Clueless review",
    "",
    `Reviewed ${refs.currentBranch} (${short(refs.currentCommit)}) against ${refs.baseBranch} (merge base ${short(refs.mergeBase)}).`,
    `${plural(prepared.changedFiles.length, "changed file")}, ${plural(prepared.commits.length, "commit")}.${input.runName ? ` Run ${input.runName}.` : ""}`,
    ...(input.debug ? ["", DEBUG_NOTICE] : []),
    ...(unverifiedNotice ? ["", unverifiedNotice] : []),
    ...(groups.length > 0 ? ["", readingGuide(stats)] : []),
    "",
    "## Assessment",
    "",
    ...(plan ? [`**Intent (${planSource(plan)}):** ${plan.outcome}`, ""] : []),
    ...(plan && plan.slices.length > 1 ? [`**Slices:** ${plan.slices.map((slice) => slice.name).join(", ")}.`, ""] : []),
    assessmentLine(groups, input),
    "",
    ...(stats.checked + stats.unverified > 0 ? [verificationSummary(stats), ""] : []),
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

export type ReportFormat = "markdown" | "yaml";

// -o review.yml writes YAML. Any other file gets Markdown.
export function reportFormat(path: string): ReportFormat {
  return /\.ya?ml$/i.test(path) ? "yaml" : "markdown";
}

// The same data as the Markdown report, for people who prefer it and for tools. Optional fields are left out when
// empty, so every key present has something to say.
export function renderReportYaml(input: ReportInput): string {
  const { prepared } = input;
  const { refs } = prepared;
  const findingsById = new Map(collectLensFindings(input.lensResults).map((finding) => [finding.id, finding]));
  const groups = shownGroups(input);
  const items = input.synthesis?.items ?? [];
  const { plan } = input;
  const { stats } = input.verify;
  const failedTasks = failedLensTasks(input);
  const hasIncomplete = failedTasks > 0 || stats.unverified > 0;
  const report = {
    ...(input.runName ? { run: input.runName } : {}),
    branch: refs.currentBranch,
    commit: short(refs.currentCommit),
    base: refs.baseBranch,
    merge_base: short(refs.mergeBase),
    changed_files: prepared.changedFiles.length,
    commits: prepared.commits.length,
    ...(input.debug ? { debug: DEBUG_NOTICE.replaceAll("**", "") } : {}),
    ...(hasIncomplete
      ? {
          incomplete: {
            ...(failedTasks > 0 ? { failed_tasks: failedTasks, total_tasks: input.lensResults.length } : {}),
            ...(stats.unverified > 0 ? { unverified_candidates: stats.unverified } : {}),
          },
        }
      : {}),
    ...(groups.length > 0 ? { how_to_read: readingGuide(stats).replaceAll("**", "") } : {}),
    ...(plan ? { intent: { source: planSource(plan), outcome: plan.outcome } } : {}),
    ...(plan && plan.slices.length > 1 ? { slices: plan.slices.map((slice) => slice.name) } : {}),
    ...(stats.checked + stats.unverified > 0
      ? {
          verification: {
            checked: stats.checked,
            shown: stats.shown,
            hidden_low: stats.hiddenLow,
            dropped: stats.dropped,
            ...(stats.dropped > 0 ? { dropped_by_reason: dropReasonCounts(stats) } : {}),
            ...(stats.unverified > 0 ? { unverified: stats.unverified } : {}),
          },
        }
      : {}),
    ...(items.length > 0 ? { structure: items.map((item, index) => synthesisItemData(item, index + 1)) } : {}),
    findings: groups.map((group, index) => groupData(group, index + 1, findingsById)),
    limitations: limitations(input),
    sessions: {
      ...(input.reviewerSetup ? { reviewers: input.reviewerSetup } : {}),
      list: sessionRows(input).map(({ name, result, costUsd }) => ({
        name,
        ...(result ? { result } : {}),
        ...(costUsd === undefined ? {} : { cost_usd: roundCost(costUsd) }),
      })),
      total_cost_usd: roundCost(totalCost(input)),
    },
  };
  return Bun.YAML.stringify(report, null, 2);
}

function failedLensTasks(input: ReportInput): number {
  return input.lensResults.filter((result) => result.status === "failed").length;
}

function assessmentLine(groups: readonly VerifiedGroup[], input: ReportInput): string {
  const base = groups.length === 0 ? "No findings" : plural(groups.length, "finding");
  const failed = failedLensTasks(input);
  const { unverified } = input.verify.stats;
  const reasons = [
    ...(failed > 0 ? [`${failed} of ${plural(input.lensResults.length, "review task")} failed`] : []),
    ...(unverified > 0 ? [`${plural(unverified, "candidate")} unverified`] : []),
  ];
  if (reasons.length === 0) return `${base}.`;
  return `${base} (incomplete review: ${reasons.join("; ")} — see Limitations).`;
}

function roundCost(usd: number): number {
  return Math.round(usd * 100) / 100;
}

function synthesisItemData(item: SynthesisItem, number: number) {
  return {
    id: `S${number}`,
    kind: item.kind,
    ...(item.level ? { level: item.level } : {}),
    title: item.title,
    findings: item.groups,
    ...(item.counterfactual ? { if_this_changed: item.counterfactual } : {}),
    ...(item.remains ? { remains: item.remains } : {}),
    evidence: item.evidence,
    ...(item.kind === "tension" ? { position: item.direction } : { direction: item.direction }),
    would_be_wrong_if: item.wouldBeWrongIf,
  };
}

// Only the groups the verifier kept and the priority filter let through. The report numbers them from 1.
function shownGroups(input: ReportInput): VerifiedGroup[] {
  return input.verify.groups.filter((group) => group.shown);
}

// Drop reasons in schema order, so every report lists them the same way.
function dropReasonCounts(stats: VerifyStats): Record<string, number> {
  return Object.fromEntries(DropReasonSchema.options.flatMap((reason) => {
    const count = stats.byReason[reason];
    return count ? [[reason, count]] : [];
  }));
}

function verificationSummary(stats: VerifyStats): string {
  const reasons = Object.entries(dropReasonCounts(stats)).map(([reason, count]) => `${count} ${reason}`);
  const parts = [
    `${stats.shown} shown`,
    ...(stats.hiddenLow > 0 ? [`${stats.hiddenLow} low hidden`] : []),
    ...(stats.dropped > 0 ? [`${stats.dropped} dropped${reasons.length > 0 ? ` (${reasons.join(", ")})` : ""}`] : []),
  ];
  const unverified = stats.unverified > 0 ? `${plural(stats.unverified, "candidate")} kept unverified.` : "";
  if (stats.checked === 0) return unverified;
  return [`Verified ${plural(stats.checked, "candidate")}: ${parts.join(", ")}.`, unverified].filter(Boolean).join(" ");
}

function groupData(group: VerifiedGroup, number: number, findingsById: Map<string, Finding>) {
  const facts = groupFacts(group, findingsById);
  return {
    number,
    summary: group.summary,
    level: group.level,
    priority: group.priority,
    raised_by: facts.reviewers,
    pre_existing: facts.preExisting,
    decision: group.decision,
    ...(group.cause ? { cause: group.cause } : {}),
    locations: facts.locations.map(({ location, note }) => (note ? `${location} (unverified: ${note})` : location)),
    evidence: group.evidence,
    consequence: group.consequence,
    alternatives: group.remedies,
    tradeoff: group.tradeoff,
    [group.verdict === "unverified" ? "not_verified" : "verified"]: group.verificationNote,
    ...(facts.assumptions.length > 0 ? { assumptions: facts.assumptions } : {}),
    ...(group.contradictions.length > 0 ? { contradictions: group.contradictions } : {}),
  };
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

function planSource(plan: ReviewPlan): string {
  const source = plan.pullRequest
    ? `from PR #${plan.pullRequest.number}`
    : plan.userSupplied
      ? "from the author"
      : "inferred";
  return plan.reusedFromRun ? `${source}, reused from run ${plan.reusedFromRun}` : source;
}

// What a group's source findings add to it. Both report formats show these.
type GroupFacts = {
  reviewers: string[];
  assumptions: string[];
  preExisting: boolean;
  locations: { location: string; note?: string }[];
};

function groupFacts(group: VerifiedGroup, findingsById: Map<string, Finding>): GroupFacts {
  const sources = group.sourceFindingIds.flatMap((id) => findingsById.get(id) ?? []);
  const locations = new Map<string, { location: string; note?: string }>();
  for (const finding of sources) {
    const location = `${finding.file}:${finding.lines.start}-${finding.lines.end}`;
    locations.set(location, { location, ...(finding.locationNote ? { note: finding.locationNote } : {}) });
  }
  return {
    reviewers: [...new Set(sources.map((finding) => finding.reviewerId))],
    assumptions: [...new Set(sources.flatMap((finding) => finding.assumptions))],
    preExisting: sources.some((finding) => finding.preExisting),
    locations: [...locations.values()],
  };
}

function renderGroup(group: VerifiedGroup, number: number, findingsById: Map<string, Finding>): string[] {
  const { reviewers, assumptions, preExisting, locations } = groupFacts(group, findingsById);
  const tags = [
    `\`${group.level}\``,
    `\`${group.priority}\``,
    `raised by ${reviewers.join(", ")}`,
    ...(preExisting ? ["builds on pre-existing code"] : []),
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
  const cited = locations.map(({ location, note }) => `\`${location}\`${note ? ` (unverified: ${note})` : ""}`);
  lines.push(`**Locations:** ${cited.join(", ")}`, "");
  lines.push("**Evidence:**", "", ...group.evidence.map((item) => `- ${item}`), "");
  lines.push(`**Consequence:** ${group.consequence}`, "");
  lines.push(group.remedies.length > 1 ? "**Alternatives:**" : "**Alternative:**", "");
  lines.push(...group.remedies.map((remedy) => `- ${remedy}`), "");
  lines.push(`**Tradeoff:** ${group.tradeoff}`, "");
  lines.push(`**${group.verdict === "unverified" ? "Not verified" : "Verified"}:** ${group.verificationNote}`, "");
  if (assumptions.length > 0) {
    lines.push("**Assumptions:**", "", ...assumptions.map((item) => `- ${item}`), "");
  }
  if (group.contradictions.length > 0) {
    lines.push("**Contradictions:**", "", ...group.contradictions.map((item) => `- ${item}`), "");
  }
  return lines;
}

// Renders the markdown report as styled terminal text. Files and pipes get the markdown itself.
// plain keeps the Markdown as it is, for an agent that reads the report from a pseudo-terminal.
export function formatForStdout(markdown: string, options: { plain?: boolean } = {}): string {
  if (!process.stdout.isTTY || options.plain) return markdown;
  return Bun.markdown.ansi(markdown, {
    colors: !process.env.NO_COLOR,
    hyperlinks: true,
    columns: Math.min(process.stdout.columns || MAX_TERMINAL_COLUMNS, MAX_TERMINAL_COLUMNS),
  });
}

function limitations(input: ReportInput): string[] {
  const items: string[] = [];
  if (input.only) items.push(`Ran only ${input.only.join(", ")}. This is not a full review.`);
  for (const result of input.lensResults) {
    if (result.status === "failed") items.push(`Lens task ${result.taskId} failed: ${result.error}`);
  }
  if (input.dedupe.error) items.push(`Dedupe failed, each finding was verified on its own: ${input.dedupe.error}`);
  for (const error of input.verify.errors) {
    items.push(
      error.startsWith(`${VERIFY_RECHECK_PREFIX}-`)
        ? `A verifier recheck failed, pass 1 verdicts stand: ${error}`
        : `A verifier failed, its candidates are kept unverified: ${error}`,
    );
  }
  if (input.synthesis?.error) items.push(`Synthesis failed, the report has no structure section: ${input.synthesis.error}`);
  const pr = input.plan?.pullRequest;
  if (pr && pr.headCommit !== input.prepared.refs.currentCommit) {
    items.push(`PR #${pr.number}'s head is ${short(pr.headCommit)}, not the reviewed commit. Its description may be out of date.`);
  }
  if (input.planError) {
    const fallback = input.plan?.userSupplied ? "reviewers used the author's description as is" : "reviewers worked without an intent";
    items.push(`Plan failed, ${fallback}, in one slice: ${input.planError}`);
  }
  for (const entry of input.prepared.excludedChangedFiles) {
    items.push(`Not reviewed: ${entry.path} (${entry.reason})`);
  }
  const { hiddenLow } = input.verify.stats;
  if (hiddenLow > 0) items.push(`${plural(hiddenLow, "low-priority finding")} hidden. Pass --include-low to show them.`);
  return items;
}

function compareVerifySession(a: string, b: string): number {
  const parse = (name: string): [number, number] => {
    if (name.startsWith(`${VERIFY_RECHECK_PREFIX}-`)) {
      const index = Number(name.slice(VERIFY_RECHECK_PREFIX.length + 1));
      return [1, Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER];
    }
    const index = Number(name.slice(VERIFY_SESSION_PREFIX.length + 1));
    return [0, Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER];
  };
  const [groupA, indexA] = parse(a);
  const [groupB, indexB] = parse(b);
  return groupA - groupB || indexA - indexB || a.localeCompare(b);
}

// One row per session, in pipeline order.
type SessionRow = { name: string; result?: string; costUsd?: number };

function sessionRows(input: ReportInput): SessionRow[] {
  const costs = new Map(input.sessions.map((session) => [session.name, session.costUsd]));
  const row = (name: string, result?: string): SessionRow => {
    const costUsd = costs.get(name);
    return { name, ...(result ? { result } : {}), ...(costUsd === undefined ? {} : { costUsd }) };
  };
  // Verify errors read "<session>: <message>". A session that failed before any reply has no cost, so it is added.
  const failedVerifiers = new Set(input.verify.errors.map((error) => error.split(":")[0] ?? error));
  const verifiers = [
    ...new Set([
      ...input.sessions.map((session) => session.name).filter((name) => name.startsWith(`${VERIFY_SESSION_PREFIX}-`)),
      ...failedVerifiers,
    ]),
  ].sort(compareVerifySession);
  const planRan = input.plan !== undefined || input.planError !== undefined;
  return [
    ...(planRan ? [row(PLAN_SESSION, input.planError ? "failed" : input.plan?.reusedFromRun ? "reused" : "done")] : []),
    ...input.lensResults.map((result) =>
      row(result.taskId, result.status === "failed" ? "failed" : plural(result.findings.length, "finding")),
    ),
    ...(costs.has(DEDUPE_SESSION)
      ? [row(DEDUPE_SESSION, input.dedupe.error ? "failed" : plural(input.dedupe.groups.length, "candidate"))]
      : []),
    ...verifiers.map((name) => row(name, failedVerifiers.has(name) ? "failed" : "done")),
    ...(input.synthesis
      ? [row(SYNTHESIS_SESSION, input.synthesis.error ? "failed" : plural(input.synthesis.items.length, "item"))]
      : []),
  ];
}

function totalCost(input: ReportInput): number {
  return input.sessions.reduce((sum, session) => sum + session.costUsd, 0);
}

function renderSessions(input: ReportInput): string[] {
  return [
    ...(input.reviewerSetup ? [`Reviewers: ${input.reviewerSetup}`, ""] : []),
    ...sessionRows(input).map(
      ({ name, result, costUsd }) =>
        `- ${name}${result ? `: ${result}` : ""}${costUsd === undefined ? "" : ` · ${formatCost(costUsd)}`}`,
    ),
    "",
    `Estimated total: ${formatCost(totalCost(input))}`,
  ];
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function listOrNone(items: readonly string[]): string[] {
  return items.length === 0 ? ["- None"] : items.map((item) => `- ${item}`);
}
