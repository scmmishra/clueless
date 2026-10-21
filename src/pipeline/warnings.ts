import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { git } from "../git.ts";
import { plural } from "../format.ts";
import type { PreparedReview } from "./prepare.ts";

// Clueless never fetches. A base fetched longer ago than this may miss commits, so the review may cover other people's
// changes.
const STALE_FETCH_MS = 24 * 60 * 60 * 1000;

// Things the user should know before trusting the review. A check that fails says nothing.
export async function reviewWarnings(prepared: PreparedReview, now: number = Date.now()): Promise<string[]> {
  const checks = await Promise.all([uncommitted(prepared), staleBase(prepared, now)]);
  return checks.flat();
}

async function quietly(args: readonly string[], repoPath: string): Promise<string | undefined> {
  try {
    return (await git(repoPath, args)).trim();
  } catch {
    return undefined;
  }
}

// Only when the review covers the checked-out commit. Uncommitted work on another branch is unrelated.
async function uncommitted(prepared: PreparedReview): Promise<string[]> {
  const head = await quietly(["rev-parse", "HEAD"], prepared.repoPath);
  if (head !== prepared.refs.currentCommit) return [];
  const status = await quietly(["status", "--porcelain"], prepared.repoPath);
  const count = status ? status.split("\n").length : 0;
  return count > 0 ? [`${plural(count, "uncommitted file")} ${count === 1 ? "is" : "are"} not in this review.`] : [];
}

async function staleBase(prepared: PreparedReview, now: number): Promise<string[]> {
  const { repoPath } = prepared;
  const base = prepared.refs.baseBranch;
  const upstream = await quietly(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${base}@{upstream}`], repoPath);
  const isRemote = (await quietly(["rev-parse", "--verify", "--quiet", `refs/remotes/${base}`], repoPath)) !== undefined;
  const remoteRef = upstream ?? (isRemote ? base : undefined);
  if (!remoteRef) return [];

  const warnings: string[] = [];
  if (upstream) {
    const behind = Number(await quietly(["rev-list", "--count", `${base}..${upstream}`], repoPath));
    if (behind > 0) warnings.push(`Your local ${base} is ${plural(behind, "commit")} behind ${upstream}.`);
  }
  const fetchedAt = await lastFetch(repoPath);
  if (fetchedAt !== undefined && now - fetchedAt > STALE_FETCH_MS) {
    const days = Math.floor((now - fetchedAt) / STALE_FETCH_MS);
    warnings.push(`${remoteRef} was last fetched ${plural(days, "day")} ago. Run git fetch to review against the current base.`);
  }
  return warnings;
}

// Git touches FETCH_HEAD on every fetch.
async function lastFetch(repoPath: string): Promise<number | undefined> {
  const path = await quietly(["rev-parse", "--git-path", "FETCH_HEAD"], repoPath);
  if (!path) return undefined;
  try {
    return (await stat(isAbsolute(path) ? path : join(repoPath, path))).mtimeMs;
  } catch {
    return undefined;
  }
}
