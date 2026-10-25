import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { git, GitError, gitSucceeds } from "../git.ts";
import { classifyPath, isBinaryFile, isLockfile, type ExclusionReason } from "./exclusions.ts";
import { findDependencyDirs } from "./sources.ts";

export const DEFAULT_CURRENT_BRANCH = "HEAD";
export const SNAPSHOT_DIR_PREFIX = "clueless-snapshot-";
// Relative to the snapshot root. Reviewers read the branch diff from here.
export const DIFF_PATH = ".clueless/changes.diff";

const PREFERRED_REMOTE = "origin";
const FALLBACK_BASE_BRANCHES = ["origin/main", "origin/master", "main", "master"];
const SYMLINK_MODE = "120000";

export type PrepareInput = {
  repoPath: string;
  currentBranch: string;
  // Undefined means the remote's default branch.
  baseBranch?: string;
  // The name to show for the reviewed branch, when currentBranch is a commit.
  currentLabel?: string;
};

export type ResolvedRefs = {
  currentBranch: string;
  currentCommit: string;
  baseBranch: string;
  baseCommit: string;
  mergeBase: string;
};

export type ExcludedPath = {
  path: string;
  reason: ExclusionReason | "symlink";
};

export type Snapshot = {
  dir: string;
  commit: string;
  excludedPaths: ExcludedPath[];
};

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";

export type ChangedFile = {
  path: string;
  status: ChangeStatus;
  previousPath?: string;
};

export type Commit = {
  sha: string;
  subject: string;
  body: string;
};

export type PreparedReview = {
  repoPath: string;
  refs: ResolvedRefs;
  snapshot: Snapshot;
  // The merge base, filtered the same way. A1 designs from it before it sees the branch.
  baseSnapshot: Snapshot;
  changedFiles: ChangedFile[];
  excludedChangedFiles: ExcludedPath[];
  commits: Commit[];
  // Installed dependency source that reviewers may read.
  dependencyDirs: string[];
};

export async function findRepoRoot(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch (error) {
    if (error instanceof GitError) {
      throw new Error("Run clueless inside a Git repository.");
    }
    throw error;
  }
}

async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  try {
    return (await git(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
  } catch (error) {
    if (error instanceof GitError) throw new Error(`Branch or commit "${ref}" does not exist.`);
    throw error;
  }
}

async function currentBranchLabel(repoPath: string, ref: string): Promise<string> {
  if (ref !== DEFAULT_CURRENT_BRANCH) return ref;
  const name = (await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  return name === "HEAD" ? "detached HEAD" : name;
}

export async function findDefaultBaseBranch(repoPath: string): Promise<string> {
  const remotes = (await git(repoPath, ["remote"])).split("\n").filter(Boolean);
  // Forks often have several remotes. origin is the conventional upstream for the checkout.
  remotes.sort((a, b) => Number(b === PREFERRED_REMOTE) - Number(a === PREFERRED_REMOTE));
  for (const remote of remotes) {
    try {
      const ref = await git(repoPath, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
      return ref.trim();
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
    }
  }
  for (const candidate of FALLBACK_BASE_BRANCHES) {
    if (await gitSucceeds(repoPath, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])) {
      return candidate;
    }
  }
  throw new Error("Could not find the default branch. Pass base-branch explicitly.");
}

export async function resolveRefs(input: PrepareInput): Promise<ResolvedRefs> {
  const baseBranch = input.baseBranch ?? (await findDefaultBaseBranch(input.repoPath));
  const currentCommit = await resolveCommit(input.repoPath, input.currentBranch);
  const baseCommit = await resolveCommit(input.repoPath, baseBranch);

  let mergeBase: string;
  try {
    mergeBase = (await git(input.repoPath, ["merge-base", baseCommit, currentCommit])).trim();
  } catch (error) {
    if (error instanceof GitError) {
      throw new Error(`${input.currentBranch} and ${baseBranch} have no common history.`);
    }
    throw error;
  }

  return {
    currentBranch: input.currentLabel ?? (await currentBranchLabel(input.repoPath, input.currentBranch)),
    currentCommit,
    baseBranch,
    baseCommit,
    mergeBase,
  };
}

type TreeEntry = { mode: string; path: string };

async function listBlobs(repoPath: string, commit: string): Promise<TreeEntry[]> {
  const output = await git(repoPath, ["ls-tree", "-r", "-z", commit]);
  return output
    .split("\0")
    .filter(Boolean)
    .flatMap((record) => {
      const [meta, path] = record.split("\t");
      const [mode, type] = (meta ?? "").split(" ");
      return type === "blob" && mode && path ? [{ mode, path }] : [];
    });
}

async function extractArchive(repoPath: string, commit: string, dir: string): Promise<void> {
  const archive = Bun.spawn(["git", "archive", "--format=tar", commit], {
    cwd: repoPath,
    stdout: "pipe",
    stderr: "pipe",
  });
  const tar = Bun.spawn(["tar", "-x", "-C", dir], { stdin: archive.stdout, stderr: "pipe" });
  const [archiveExit, tarExit] = await Promise.all([archive.exited, tar.exited]);
  if (archiveExit !== 0 || tarExit !== 0) {
    const stderr = (await new Response(archive.stderr).text()) + (await new Response(tar.stderr).text());
    throw new Error(`Could not export ${commit} into a snapshot: ${stderr.trim()}`);
  }
}

// Snapshots that exist on disk, so a signal handler can remove them before the process exits.
const activeSnapshotDirs = new Set<string>();

export function removeActiveSnapshotsSync(): void {
  for (const dir of activeSnapshotDirs) rmSync(dir, { recursive: true, force: true });
  activeSnapshotDirs.clear();
}

// Exports the commit outside the working tree, then removes files reviewers must not read.
export async function exportSnapshot(repoPath: string, commit: string): Promise<Snapshot> {
  const dir = await mkdtemp(join(tmpdir(), SNAPSHOT_DIR_PREFIX));
  activeSnapshotDirs.add(dir);
  try {
    await extractArchive(repoPath, commit, dir);
    const excludedPaths: ExcludedPath[] = [];
    for (const entry of await listBlobs(repoPath, commit)) {
      const absolutePath = join(dir, entry.path);
      const reason =
        entry.mode === SYMLINK_MODE
          ? "symlink"
          : (classifyPath(entry.path) ?? ((await isBinaryFile(absolutePath)) ? "binary" : undefined));
      if (!reason || isLockfile(entry.path)) continue;
      excludedPaths.push({ path: entry.path, reason });
      await rm(absolutePath, { force: true });
    }
    return { dir, commit, excludedPaths };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    activeSnapshotDirs.delete(dir);
    throw error;
  }
}

export async function removeSnapshot(snapshot: Snapshot): Promise<void> {
  // Guard against deleting anything that is not a snapshot directory.
  if (dirname(snapshot.dir) !== tmpdir() || !basename(snapshot.dir).startsWith(SNAPSHOT_DIR_PREFIX)) {
    return;
  }
  await rm(snapshot.dir, { recursive: true, force: true });
  activeSnapshotDirs.delete(snapshot.dir);
}

const STATUS_CODES: Record<string, ChangeStatus> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
};

export function parseNameStatus(output: string): ChangedFile[] {
  const tokens = output.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let index = 0; index < tokens.length; ) {
    const code = tokens[index++] ?? "";
    const status = STATUS_CODES[code.charAt(0)] ?? "modified";
    if (status === "renamed" || status === "copied") {
      const previousPath = tokens[index++] ?? "";
      files.push({ path: tokens[index++] ?? "", status, previousPath });
    } else {
      files.push({ path: tokens[index++] ?? "", status });
    }
  }
  return files;
}

async function listChangedFiles(repoPath: string, refs: ResolvedRefs): Promise<ChangedFile[]> {
  const output = await git(repoPath, ["diff", "--name-status", "-z", "-M", refs.mergeBase, refs.currentCommit]);
  return parseNameStatus(output);
}

async function listCommits(repoPath: string, refs: ResolvedRefs): Promise<Commit[]> {
  const output = await git(repoPath, [
    "log",
    "--format=%H%x1f%s%x1f%b%x1e",
    `${refs.mergeBase}..${refs.currentCommit}`,
  ]);
  return output
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha = "", subject = "", body = ""] = record.split("\x1f");
      return { sha, subject, body: body.trim() };
    });
}

async function writeDiff(repoPath: string, refs: ResolvedRefs, files: ChangedFile[], snapshotDir: string) {
  const paths = files.flatMap((file) => (file.previousPath ? [file.previousPath, file.path] : [file.path]));
  const diff =
    paths.length === 0
      ? ""
      : await git(repoPath, [
          "diff",
          "-M",
          "--no-color",
          "--no-ext-diff",
          refs.mergeBase,
          refs.currentCommit,
          "--",
          ...paths,
        ]);
  const diffFile = join(snapshotDir, DIFF_PATH);
  await mkdir(dirname(diffFile), { recursive: true });
  await Bun.write(diffFile, diff);
}

export async function prepare(input: PrepareInput): Promise<PreparedReview> {
  const repoPath = await findRepoRoot(input.repoPath);
  const refs = await resolveRefs({ ...input, repoPath });
  const snapshot = await exportSnapshot(repoPath, refs.currentCommit);
  let baseSnapshot: Snapshot | undefined;
  try {
    baseSnapshot = await exportSnapshot(repoPath, refs.mergeBase);
    const excludedInSnapshot = new Map(snapshot.excludedPaths.map((entry) => [entry.path, entry]));
    const changedFiles: ChangedFile[] = [];
    const excludedChangedFiles: ExcludedPath[] = [];
    for (const file of await listChangedFiles(repoPath, refs)) {
      const reason = excludedInSnapshot.get(file.path)?.reason ?? classifyPath(file.path);
      if (reason) excludedChangedFiles.push({ path: file.path, reason });
      else changedFiles.push(file);
    }
    await writeDiff(repoPath, refs, changedFiles, snapshot.dir);

    return {
      repoPath,
      refs,
      snapshot,
      baseSnapshot,
      changedFiles,
      excludedChangedFiles,
      commits: await listCommits(repoPath, refs),
      dependencyDirs: await findDependencyDirs(repoPath),
    };
  } catch (error) {
    await removeSnapshot(snapshot);
    if (baseSnapshot) await removeSnapshot(baseSnapshot);
    throw error;
  }
}

export async function removeSnapshots(prepared: PreparedReview): Promise<void> {
  await Promise.all([removeSnapshot(prepared.snapshot), removeSnapshot(prepared.baseSnapshot)]);
}
