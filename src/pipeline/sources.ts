import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { createSdkMcpServer, tool, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { git, GitError, gitSucceeds } from "../git.ts";

// What reviewers can read besides the branch snapshot: the merge base, installed dependency source, and the history of
// the reviewed commit. All of it stays on this machine.

const GIT_SERVER = "git";
export const GIT_TOOLS = ["log", "blame", "show"].map((name) => `mcp__${GIT_SERVER}__${name}`);

// Tool output past this is cut, so one call cannot fill a reviewer's context.
const MAX_TOOL_OUTPUT_CHARS = 20_000;
const MAX_LOG_ENTRIES = 30;
const MAX_BLAME_LINES = 300;
const GEM_ENV_TIMEOUT_MS = 10_000;

// Folders that hold the dependency source installed for this repo. Gems come from the gem paths of the Ruby the repo
// selects, and JavaScript packages from the repo's node_modules. They are the installed versions, which can differ
// from the lockfile at the reviewed commit.
export async function findDependencyDirs(repoPath: string): Promise<string[]> {
  const dirs = [...(await gemDirs(repoPath)), join(repoPath, "node_modules"), join(repoPath, "vendor", "bundle")];
  return [...new Set(dirs)].filter((dir) => existsSync(dir) && statSync(dir).isDirectory());
}

async function gemDirs(repoPath: string): Promise<string[]> {
  if (!existsSync(join(repoPath, "Gemfile")) || !Bun.which("gem")) return [];
  try {
    // Runs from the repo, so a version manager picks the repo's Ruby. It reads the gem paths and runs no project code.
    const proc = Bun.spawn(["gem", "env", "gempath"], { cwd: repoPath, stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), GEM_ENV_TIMEOUT_MS);
    const [output, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    if (exitCode !== 0) return [];
    return output
      .trim()
      .split(":")
      .filter(Boolean)
      .map((path) => join(path, "gems"));
  } catch {
    return [];
  }
}

export type SourcesInput = {
  baseDir: string;
  dependencyDirs: readonly string[];
  // Codex sessions cannot use the in-process git history tools.
  gitHistory: boolean;
};

// Tells reviewers where the extra sources are. Lockfiles are in the snapshot itself.
export function describeSources(input: SourcesInput): string {
  return [
    "## Other sources",
    "",
    "Besides the snapshot, you can read these. All are read-only.",
    "",
    `- The merge base, the code before the change, at ${input.baseDir}. Read it to see what a changed or deleted file did before.`,
    ...(input.gitHistory
      ? [
          "- The history of the reviewed commit, through three tools. `log` lists the commits that touched a path, `blame` shows which commit last changed each line in a range, and `show` prints one commit. Commits after the reviewed commit are not available.",
        ]
      : []),
    "- Lockfiles, such as Gemfile.lock and package.json locks, are in the snapshot. They give the dependency versions the branch uses.",
    ...(input.dependencyDirs.length > 0
      ? [
          `- Installed dependency source: ${input.dependencyDirs.join(", ")}. Gems sit in folders named <gem>-<version>. These are the versions installed on this machine. Check the lockfile for the version the branch uses, and read that version's folder when it exists.`,
        ]
      : []),
  ].join("\n");
}

// Reads history only up to the reviewed commit, so a reviewer cannot see later work, such as a fix for the branch.
export function gitHistoryServer(repoPath: string, commit: string): Record<string, McpServerConfig> {
  const server = createSdkMcpServer({
    name: GIT_SERVER,
    alwaysLoad: true,
    tools: [
      tool(
        "log",
        "List the commits that touched a path, newest first, up to the reviewed commit. Shows each commit's short hash, date, author, subject and body.",
        { path: z.string().describe("Path relative to the repository root"), limit: z.number().int().min(1).max(MAX_LOG_ENTRIES).optional() },
        async ({ path, limit }) =>
          run(repoPath, path, [
            "log",
            `-n${limit ?? 10}`,
            "--date=short",
            "--format=%h %ad %an%n  %s%n%w(0,2,2)%b",
            commit,
            "--",
            path,
          ]),
      ),
      tool(
        "blame",
        "Show which commit last changed each line in a range of a file, at the reviewed commit.",
        {
          path: z.string().describe("Path relative to the repository root"),
          startLine: z.number().int().min(1),
          endLine: z.number().int().min(1),
        },
        async ({ path, startLine, endLine }) => {
          if (endLine < startLine) return text("endLine must be greater than or equal to startLine.");
          const end = Math.min(endLine, startLine + MAX_BLAME_LINES - 1);
          return run(repoPath, path, ["blame", "--date=short", "-L", `${startLine},${end}`, commit, "--", path]);
        },
      ),
      tool(
        "show",
        "Print one commit: its message, the files it changed, and its diff. The commit must be the reviewed commit or one before it.",
        { commit: z.string().describe("A commit hash from log or blame") },
        async ({ commit: target }) => {
          if (!/^[0-9a-f]{4,40}$/i.test(target)) return text("Give a commit hash.");
          if (!(await gitSucceeds(repoPath, ["merge-base", "--is-ancestor", target, commit]))) {
            return text("That commit is not in the reviewed commit's history.");
          }
          return run(repoPath, undefined, ["show", "--date=short", "--stat", "--patch", "--format=%H %ad %an%n%n%B", target]);
        },
      ),
    ],
  });
  return { [GIT_SERVER]: server };
}

async function run(repoPath: string, path: string | undefined, args: string[]) {
  if (path !== undefined && !isRepoPath(path)) return text("Give a path relative to the repository root.");
  try {
    const output = await git(repoPath, args);
    if (!output.trim()) return text("No results.");
    return text(output.length > MAX_TOOL_OUTPUT_CHARS ? `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[cut]` : output);
  } catch (error) {
    return text(error instanceof GitError ? error.stderr.trim() || "git failed." : String(error));
  }
}

// A relative path that stays inside the repository and cannot be read as a git option.
export function isRepoPath(path: string): boolean {
  const clean = normalize(path);
  return path.length > 0 && !isAbsolute(path) && !path.startsWith("-") && clean !== ".." && !clean.startsWith("../");
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}
