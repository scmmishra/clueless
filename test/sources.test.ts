import { describe, expect, test } from "bun:test";
import { describeSources, isRepoPath } from "../src/pipeline/sources.ts";
import { isLockfile } from "../src/pipeline/exclusions.ts";

describe("isRepoPath", () => {
  test("accepts paths inside the repository", () => {
    expect(isRepoPath("app/models/user.rb")).toBe(true);
    expect(isRepoPath("app/../lib/x.rb")).toBe(true);
  });

  test("rejects absolute paths, parent paths and option-like paths", () => {
    expect(isRepoPath("/etc/passwd")).toBe(false);
    expect(isRepoPath("../other/file")).toBe(false);
    expect(isRepoPath("app/../../x")).toBe(false);
    expect(isRepoPath("--output=/tmp/x")).toBe(false);
    expect(isRepoPath("")).toBe(false);
  });
});

describe("isLockfile", () => {
  test("matches lockfiles at any depth", () => {
    expect(isLockfile("Gemfile.lock")).toBe(true);
    expect(isLockfile("frontend/package-lock.json")).toBe(true);
    expect(isLockfile("app/lock.rb")).toBe(false);
  });
});

describe("describeSources", () => {
  test("names the merge base and lists dependency folders only when there are some", () => {
    const without = describeSources({ baseDir: "/tmp/base", dependencyDirs: [], gitHistory: true });
    expect(without).toContain("/tmp/base");
    expect(without).not.toContain("Installed dependency source");
    const withDirs = describeSources({ baseDir: "/tmp/base", dependencyDirs: ["/gems/gems"], gitHistory: true });
    expect(withDirs).toContain("Installed dependency source: /gems/gems.");
  });

  test("leaves out the git history tools when the session cannot use them", () => {
    expect(describeSources({ baseDir: "/tmp/base", dependencyDirs: [], gitHistory: true })).toContain("`blame`");
    expect(describeSources({ baseDir: "/tmp/base", dependencyDirs: [], gitHistory: false })).not.toContain("`blame`");
  });
});
