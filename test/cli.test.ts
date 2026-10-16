import { describe, expect, test } from "bun:test";
import { createProgram, type ReviewOptions } from "../src/cli.ts";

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

  test("accepts both branches", async () => {
    expect(await parseReview(["feature", "develop"])).toEqual({
      currentBranch: "feature",
      baseBranch: "develop",
      debug: false,
    });
  });
});
