import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/git.ts";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import { reviewWarnings } from "../src/pipeline/warnings.ts";

let folder: string;
let remote: string;
let clone: string;

async function commit(cwd: string, file: string, text: string): Promise<string> {
  await Bun.write(join(cwd, file), text);
  await git(cwd, ["add", file]);
  await git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", file]);
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

function prepared(repoPath: string, currentCommit: string, baseBranch: string): PreparedReview {
  return { repoPath, refs: { currentBranch: "feature", currentCommit, baseBranch, baseCommit: "", mergeBase: "" } } as unknown as PreparedReview;
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-warnings-test-"));
  remote = join(folder, "remote");
  clone = join(folder, "clone");
  await git(folder, ["init", "-q", "-b", "main", remote]);
  await commit(remote, "a.txt", "a");
  await git(folder, ["clone", "-q", remote, clone]);
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("reviewWarnings", () => {
  test("counts uncommitted files when the review covers the checked-out commit", async () => {
    const head = (await git(clone, ["rev-parse", "HEAD"])).trim();
    await Bun.write(join(clone, "a.txt"), "changed");
    await Bun.write(join(clone, "new.txt"), "new");
    expect(await reviewWarnings(prepared(clone, head, "main"))).toContain("2 uncommitted files are not in this review.");
    expect(await reviewWarnings(prepared(clone, "another-commit", "main"))).toEqual([]);
  });

  test("says how far the local base is behind its upstream", async () => {
    await commit(remote, "b.txt", "b");
    await commit(remote, "c.txt", "c");
    await git(clone, ["fetch", "-q"]);
    expect(await reviewWarnings(prepared(clone, "another-commit", "main"))).toEqual([
      "Your local main is 2 commits behind origin/main.",
    ]);
  });

  test("says when the base was last fetched more than a day ago", async () => {
    await git(clone, ["fetch", "-q"]);
    const threeDaysAgo = (Date.now() - 3 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(join(clone, ".git", "FETCH_HEAD"), threeDaysAgo, threeDaysAgo);
    expect(await reviewWarnings(prepared(clone, "another-commit", "origin/main"))).toEqual([
      "origin/main was last fetched 3 days ago. Run git fetch to review against the current base.",
    ]);
  });

  test("says nothing for a base with no remote", async () => {
    await git(clone, ["branch", "-q", "local-only"]);
    expect(await reviewWarnings(prepared(clone, "another-commit", "local-only"))).toEqual([]);
  });
});
