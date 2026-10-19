import { basename } from "node:path";
import { git } from "./git.ts";
import type { FeedbackFinding, FeedbackSource, Verdict } from "./history.ts";
import { repoFromRemoteUrl } from "./pipeline/pull-request.ts";

// Labels are the training data for the review panel. They are shared on the Clueless repository, where every user is a
// collaborator.
export const FEEDBACK_REPO = "scmmishra/clueless";
export const FEEDBACK_LABEL = "clueless-feedback";
export const FEEDBACK_FORMAT = "clueless-feedback/1";
// GitHub rejects comments over 65,536 characters. This leaves room for the wrapper text.
export const MAX_COMMENT_LENGTH = 60_000;

export type FeedbackRun = {
  name: string;
  repo: string;
  branch: string;
  commit: string;
  mergeBase: string;
  pullRequest?: number;
  only: string[];
  clueless: string;
  model?: string;
  effort?: string;
  reach?: string;
  report?: string;
  findings: FeedbackFinding[];
};

// The pull request URL names the repository exactly. Without one, the origin remote does.
export async function feedbackRun(source: FeedbackSource): Promise<FeedbackRun> {
  const pullRequest = source.intent?.pullRequest;
  return {
    name: source.name,
    repo: (pullRequest && repoFromUrl(pullRequest.url)) ?? (await repoFromOrigin(source.repoPath)),
    branch: source.branch,
    commit: source.commit.slice(0, 10),
    mergeBase: source.mergeBase.slice(0, 10),
    ...(pullRequest ? { pullRequest: pullRequest.number } : {}),
    only: source.only,
    clueless: source.cluelessVersion,
    ...(source.model ? { model: source.model } : {}),
    ...(source.effort ? { effort: source.effort } : {}),
    ...(source.intent?.reach ? { reach: source.intent.reach.level } : {}),
    ...(source.report ? { report: source.report } : {}),
    findings: source.findings,
  };
}

function repoFromUrl(url: string): string | undefined {
  return /github\.com\/([^/]+\/[^/]+)/.exec(url)?.[1];
}

async function repoFromOrigin(repoPath: string): Promise<string> {
  try {
    const repo = repoFromRemoteUrl(await git(repoPath, ["remote", "get-url", "origin"]));
    if (repo) return repo.replace(/^github\.com\//, "");
  } catch {
    // The repository may have moved since the run. Its folder name is the best remaining guess.
  }
  return basename(repoPath);
}

// The fixed format. It is YAML, so people can read it and a script can rebuild the dataset from the issues.
export function renderRecords(runs: readonly FeedbackRun[]): string {
  return toYaml({
    format: FEEDBACK_FORMAT,
    runs: runs.map((run) => ({
      run: {
        name: run.name,
        repo: run.repo,
        commit: run.commit,
        merge_base: run.mergeBase,
        pull_request: run.pullRequest ?? null,
        only: run.only,
        clueless: run.clueless,
        model: run.model ?? null,
        effort: run.effort ?? null,
        reach: run.reach ?? null,
      },
      findings: run.findings.map((finding) => ({
        number: finding.number,
        priority: finding.priority,
        raised_by: finding.raisedBy,
        summary: finding.summary,
        locations: finding.locations,
        verdict: finding.verdict,
        ...(finding.note ? { note: finding.note } : {}),
      })),
    })),
  });
}

type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };
type YamlObject = { [key: string]: Yaml };

// Values that fit on one line: plain values, and lists of plain values. Strings are written double-quoted, which YAML
// reads the same way as JSON strings.
function isInline(value: Yaml): boolean {
  return value === null || typeof value !== "object" || (Array.isArray(value) && value.every((item) => isInline(item) && !Array.isArray(item)));
}

function yamlLines(object: YamlObject, indent: string): string[] {
  return Object.entries(object).flatMap(([key, value]) => {
    if (isInline(value)) return [`${indent}${key}: ${JSON.stringify(value)}`];
    if (Array.isArray(value)) {
      return [
        `${indent}${key}:`,
        ...value.flatMap((item) => {
          const [first = "", ...rest] = yamlLines(item as YamlObject, `${indent}    `);
          return [`${indent}  - ${first.trimStart()}`, ...rest];
        }),
      ];
    }
    // isInline covers every plain value, so this is an object.
    return [`${indent}${key}:`, ...yamlLines(value as YamlObject, `${indent}  `)];
  });
}

function toYaml(object: YamlObject): string {
  return yamlLines(object, "").join("\n");
}

function verdictCounts(findings: readonly FeedbackFinding[]): string {
  const counts = new Map<Verdict, number>();
  for (const finding of findings) counts.set(finding.verdict, (counts.get(finding.verdict) ?? 0) + 1);
  return [...counts].map(([verdict, count]) => `${count} ${verdict}`).join(" · ");
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|");
}

// One run gets the detail rendering with its full report. Several runs get the summary rendering.
// Returns the comments to post, in order. A report too long for the first comment goes in its own.
export function renderComments(runs: readonly FeedbackRun[]): string[] {
  const labels = runs.reduce((sum, run) => sum + run.findings.length, 0);
  const detail = runs.length === 1;
  const lines = [
    `### Clueless feedback · ${runs.length} ${runs.length === 1 ? "run" : "runs"} · ${labels} ${labels === 1 ? "label" : "labels"}`,
    "",
    "| Run | Repo | Branch | Only | Labels |",
    "|---|---|---|---|---|",
    ...runs.map(
      (run) =>
        `| ${run.name} | ${cell(run.repo)} | ${cell(run.branch)} | ${cell(run.only.join(", "))} | ${verdictCounts(run.findings)} |`,
    ),
    "",
    ...runs.flatMap((run) => [
      `**${run.name}**`,
      "",
      ...run.findings.map(
        (finding) =>
          `- ${finding.number} · ${finding.priority} · ${finding.verdict}: ${finding.summary}${finding.note ? ` *${finding.note}*` : ""}`,
      ),
      "",
    ]),
    "<details><summary>Records</summary>",
    "",
    "```yaml",
    renderRecords(runs),
    "```",
    "",
    "</details>",
  ];
  const main = lines.join("\n");
  const report = detail ? runs[0]?.report : undefined;
  if (!report) return [main];
  const reportBlock = (text: string) => ["<details><summary>Report</summary>", "", text, "", "</details>"].join("\n");
  const together = `${main}\n\n${reportBlock(report)}`;
  if (together.length <= MAX_COMMENT_LENGTH) return [together];
  const room = MAX_COMMENT_LENGTH - reportBlock("").length - 100;
  const trimmed =
    report.length > room ? `${report.slice(0, room)}\n\n*The report was cut to fit a GitHub comment.*` : report;
  return [main, reportBlock(trimmed)];
}

// Runs a gh command, with input on stdin, and returns its output.
export type GhRunner = (args: readonly string[], input?: string) => Promise<string>;

export const runGh: GhRunner = async (args, input) => {
  const child = Bun.spawn(["gh", ...args], { stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined && child.stdin) {
    child.stdin.write(input);
    await child.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
};

export type FeedbackIssue = { number: number; url: string };

// The user's open feedback issue. Feedback is added to it until it is closed, so each person has one open issue.
export async function findOpenIssue(gh: GhRunner = runGh): Promise<FeedbackIssue | undefined> {
  const output = await gh([
    "issue", "list", "-R", FEEDBACK_REPO, "--author", "@me", "--label", FEEDBACK_LABEL,
    "--state", "open", "--json", "number,url", "--limit", "1",
  ]);
  return (JSON.parse(output || "[]") as FeedbackIssue[])[0];
}

// Comments on the open issue, or creates one. Returns the URL of the first post.
export async function postFeedback(
  comments: readonly string[],
  issue: FeedbackIssue | undefined,
  gh: GhRunner = runGh,
): Promise<string> {
  const [first, ...rest] = comments;
  if (first === undefined) throw new Error("Nothing to post.");
  let target = issue;
  let url: string;
  if (target) {
    url = await gh(["issue", "comment", String(target.number), "-R", FEEDBACK_REPO, "--body-file", "-"], first);
  } else {
    // Creating an issue with a label the repository lacks fails, so make sure it exists.
    await gh([
      "label", "create", FEEDBACK_LABEL, "-R", FEEDBACK_REPO, "--force",
      "--color", "5319e7", "--description", "Labelled Clueless runs, shared with clueless feedback",
    ]);
    const login = await gh(["api", "user", "--jq", ".login"]);
    url = await gh(
      [
        "issue", "create", "-R", FEEDBACK_REPO, "--title", `Clueless feedback from @${login}`,
        "--label", FEEDBACK_LABEL, "--body-file", "-",
      ],
      first,
    );
    target = { number: Number(/\/issues\/(\d+)/.exec(url)?.[1]), url };
  }
  for (const comment of rest) {
    await gh(["issue", "comment", String(target.number), "-R", FEEDBACK_REPO, "--body-file", "-"], comment);
  }
  return url;
}
