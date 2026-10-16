import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CURRENT_BRANCH = "HEAD";
export const SNAPSHOT_DIR_PREFIX = "clueless-snapshot-";
export const STUB_COMMIT = "0000000000000000000000000000000000000000";

export type PrepareInput = {
  repoPath: string;
  currentBranch: string;
  // Undefined means the remote's default branch.
  baseBranch?: string;
};

export type ResolvedRefs = {
  currentBranch: string;
  currentCommit: string;
  baseBranch: string;
  baseCommit: string;
  mergeBase: string;
};

export type Snapshot = {
  dir: string;
  commit: string;
  excludedPaths: string[];
};

export type PreparedReview = {
  repoPath: string;
  refs: ResolvedRefs;
  snapshot: Snapshot;
  changedFiles: string[];
  assumptions: string[];
};

// Stub: returns placeholder refs. Does not call git.
export async function resolveRefs(input: PrepareInput): Promise<ResolvedRefs> {
  return {
    currentBranch: input.currentBranch,
    currentCommit: STUB_COMMIT,
    baseBranch: input.baseBranch ?? "origin/HEAD",
    baseCommit: STUB_COMMIT,
    mergeBase: STUB_COMMIT,
  };
}

// Stub: returns a snapshot path without exporting any files.
export async function exportSnapshot(_repoPath: string, commit: string): Promise<Snapshot> {
  return {
    dir: join(tmpdir(), `${SNAPSHOT_DIR_PREFIX}stub`),
    commit,
    excludedPaths: [],
  };
}

export async function removeSnapshot(_snapshot: Snapshot): Promise<void> {}

export async function prepare(input: PrepareInput): Promise<PreparedReview> {
  const refs = await resolveRefs(input);
  const snapshot = await exportSnapshot(input.repoPath, refs.currentCommit);
  return {
    repoPath: input.repoPath,
    refs,
    snapshot,
    changedFiles: [],
    assumptions: ["Stub: Prepare is not implemented."],
  };
}
