import { z } from "zod";
import { git, GitError } from "../git.ts";
import type { PreparedReview } from "./prepare.ts";

const PREFERRED_REMOTE = "origin";
const GH_TIMEOUT_MS = 20_000;
const MAX_PULL_REQUESTS = 20;
const GH_FIELDS = "number,title,body,url,state,headRefOid,updatedAt";

const PullRequestSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  state: z.string(),
  headRefOid: z.string(),
  updatedAt: z.string(),
});

export type PullRequest = z.infer<typeof PullRequestSchema>;

// The pull request found for the branch, or the reason none was used.
export type PullRequestLookup = { pullRequest: PullRequest } | { pullRequest?: undefined; reason: string };

// Turns a GitHub remote URL into the [HOST/]OWNER/REPO form that gh --repo takes.
export function repoFromRemoteUrl(url: string): string | undefined {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!match) return undefined;
  const [, host, owner, repo] = match;
  return `${host}/${owner}/${repo}`;
}

// Prefers the pull request whose head is the reviewed commit, then an open one, then the latest updated.
export function choosePullRequest(pullRequests: readonly PullRequest[], commit: string): PullRequest | undefined {
  const rank = (pr: PullRequest) => (pr.headRefOid === commit ? 0 : pr.state === "OPEN" ? 1 : 2);
  return [...pullRequests].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

// The remote the base branch comes from, so a fork's other remotes are not searched.
async function baseRemote(prepared: PreparedReview): Promise<string> {
  const remotes = (await git(prepared.repoPath, ["remote"])).split("\n").filter(Boolean);
  const fromBase = remotes.find((remote) => prepared.refs.baseBranch.startsWith(`${remote}/`));
  return fromBase ?? PREFERRED_REMOTE;
}

async function runGh(cwd: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { cwd, stdout: "pipe", stderr: "pipe", timeout: GH_TIMEOUT_MS });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr.trim() || `gh exited with code ${exitCode}`);
  return stdout;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const PullRequestTargetSchema = PullRequestSchema.extend({ headRefName: z.string(), baseRefName: z.string() });

export type PullRequestTarget = {
  pullRequest: PullRequest;
  // The commit to review, and the branch name to show for it.
  head: string;
  headName: string;
  // The base as a remote branch, current as of the fetch.
  base: string;
};

// Reads a pull request by number and fetches its head and base from origin. The review then needs no local branch, and
// its base is current. GitHub serves every pull request's head, including one from a fork, at refs/pull/<n>/head.
export async function fetchPullRequest(repoPath: string, number: number): Promise<PullRequestTarget> {
  let repo: string | undefined;
  try {
    repo = repoFromRemoteUrl(await git(repoPath, ["remote", "get-url", PREFERRED_REMOTE]));
  } catch (error) {
    if (error instanceof GitError) throw new Error(`--pr needs an ${PREFERRED_REMOTE} remote on GitHub.`);
    throw error;
  }
  if (!repo) throw new Error(`Could not read the repository from the ${PREFERRED_REMOTE} remote.`);
  const output = await runGh(repoPath, [
    "pr", "view", String(number), "--repo", repo, "--json", `${GH_FIELDS},headRefName,baseRefName`,
  ]);
  const parsed = PullRequestTargetSchema.safeParse(parseJson(output));
  if (!parsed.success) throw new Error("gh returned the pull request in an unexpected format.");
  const { headRefName, baseRefName, ...pullRequest } = parsed.data;
  await git(repoPath, ["fetch", "--quiet", "--no-tags", PREFERRED_REMOTE, `refs/pull/${number}/head`, baseRefName]);
  return { pullRequest, head: pullRequest.headRefOid, headName: headRefName, base: `${PREFERRED_REMOTE}/${baseRefName}` };
}

// Finds the branch's pull request with the GitHub CLI. Any failure means the review continues without it.
export async function findPullRequest(prepared: PreparedReview): Promise<PullRequestLookup> {
  const { currentBranch, currentCommit } = prepared.refs;
  if (currentBranch === "detached HEAD") return { reason: "the reviewed commit is not on a branch" };

  const remote = await baseRemote(prepared);
  let repo: string | undefined;
  try {
    repo = repoFromRemoteUrl(await git(prepared.repoPath, ["remote", "get-url", remote]));
  } catch (error) {
    if (error instanceof GitError) return { reason: `no ${remote} remote` };
    throw error;
  }
  if (!repo) return { reason: `could not read the repository from the ${remote} remote` };

  const head = currentBranch.startsWith(`${remote}/`) ? currentBranch.slice(remote.length + 1) : currentBranch;
  let output: string;
  try {
    output = await runGh(prepared.repoPath, [
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      head,
      "--state",
      "all",
      "--limit",
      String(MAX_PULL_REQUESTS),
      "--json",
      GH_FIELDS,
    ]);
  } catch (error) {
    return { reason: `gh failed: ${error instanceof Error ? error.message : String(error)}` };
  }

  const parsed = z.array(PullRequestSchema).safeParse(parseJson(output));
  if (!parsed.success) return { reason: "gh returned pull requests in an unexpected format" };
  const pullRequest = choosePullRequest(parsed.data, currentCommit);
  return pullRequest ? { pullRequest } : { reason: `no pull request for ${head} in ${repo}` };
}
