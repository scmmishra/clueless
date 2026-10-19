import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createProgram, recordSafely, type Recording, type ReviewOptions } from "../src/cli.ts";
import type { ProgressView } from "../src/progress.ts";

async function parseReview(args: string[]): Promise<ReviewOptions | undefined> {
  let received: ReviewOptions | undefined;
  await createProgram(async (options) => {
    received = options;
  }).parseAsync(["review", ...args], { from: "user" });
  return received;
}

describe("clueless review arguments", () => {
  test("passes the author's intent through", async () => {
    expect((await parseReview(["--intent", "Admins can rotate SSO certificates"]))?.intent).toBe(
      "Admins can rotate SSO certificates",
    );
  });

  test("defaults current branch to HEAD and leaves base unset", async () => {
    expect(await parseReview([])).toEqual({ currentBranch: "HEAD", baseBranch: undefined, debug: false });
  });

  test("selects the reviewers named in --only, in panel order", async () => {
    const options = await parseReview(["--only", "reuse, contracts"]);
    expect(options?.only?.map((reviewer) => reviewer.id)).toEqual(["contracts", "reuse"]);
  });

  test("rejects an unknown reviewer in --only", async () => {
    const program = createProgram(async () => {}).exitOverride().configureOutput({ writeErr: () => {} });
    program.commands.forEach((command) => command.exitOverride().configureOutput({ writeErr: () => {} }));
    await expect(program.parseAsync(["review", "--only", "contract"], { from: "user" })).rejects.toThrow(
      "Unknown reviewer contract",
    );
  });

  test("resolves --output against the working directory", async () => {
    expect((await parseReview(["-o", "review.md"]))?.output).toBe(resolve("review.md"));
  });

  test("rejects --output in a folder that does not exist", async () => {
    const program = createProgram(async () => {}).exitOverride().configureOutput({ writeErr: () => {} });
    program.commands.forEach((command) => command.exitOverride().configureOutput({ writeErr: () => {} }));
    await expect(program.parseAsync(["review", "-o", "missing-folder/review.md"], { from: "user" })).rejects.toThrow(
      "does not exist",
    );
  });

  test("accepts both branches", async () => {
    expect(await parseReview(["feature", "develop"])).toEqual({
      currentBranch: "feature",
      baseBranch: "develop",
      debug: false,
    });
  });
});

describe("recordSafely", () => {
  test("notes the first failed history call and carries on", () => {
    const notes: string[] = [];
    const view = { note: (text: string) => notes.push(text) } as unknown as ProgressView;
    const recording: Recording = {};
    const locked = () => {
      throw new Error("database is locked");
    };
    expect(recordSafely(recording, view, locked)).toBeUndefined();
    expect(recordSafely(recording, view, locked)).toBeUndefined();
    expect(recordSafely(recording, view, () => "recorded")).toBe("recorded");
    expect(notes).toEqual(["Could not record this run: database is locked"]);
  });
});
