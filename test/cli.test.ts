import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { SONNET_MODEL } from "../src/agent.ts";
import { createProgram, recordSafely, type Recording, type ReviewOptions } from "../src/cli.ts";
import type { ProgressView } from "../src/progress.ts";

async function parseReview(args: string[]): Promise<ReviewOptions | undefined> {
  let received: ReviewOptions | undefined;
  await createProgram(async (options) => {
    received = options;
  }).parseAsync(["review", ...args], { from: "user" });
  return received;
}

// Throws on invalid arguments instead of exiting the process.
async function parseReviewStrictly(args: string[]): Promise<void> {
  const program = createProgram(async () => {}).exitOverride().configureOutput({ writeErr: () => {} });
  program.commands.forEach((command) => command.exitOverride().configureOutput({ writeErr: () => {} }));
  await program.parseAsync(["review", ...args], { from: "user" });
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
    const options = await parseReview(["--only", "contracts, reuse"]);
    expect(options?.only?.map((reviewer) => reviewer.id)).toEqual(["reuse", "contracts"]);
  });

  test("selects whole layers in --only, mixed with reviewer ids", async () => {
    const options = await parseReview(["--only", "generalists,efficiency"]);
    expect(options?.only?.map((reviewer) => reviewer.id)).toEqual(["codebase-health", "defects", "design", "efficiency"]);
    expect((await parseReview(["--only", "approach"]))?.only?.map((reviewer) => reviewer.id)).toEqual([
      "alternatives",
      "failure-modes",
    ]);
  });

  test("rejects an unknown reviewer in --only", async () => {
    await expect(parseReviewStrictly(["--only", "contract"])).rejects.toThrow(
      "Unknown reviewer or layer contract",
    );
  });

  test("resolves --output against the working directory", async () => {
    expect((await parseReview(["-o", "review.md"]))?.output).toBe(resolve("review.md"));
  });

  test("rejects --output in a folder that does not exist", async () => {
    await expect(parseReviewStrictly(["-o", "missing-folder/review.md"])).rejects.toThrow(
      "does not exist",
    );
  });

  test("maps --model short names to model IDs and keeps full IDs", async () => {
    expect((await parseReview(["--model", "sonnet"]))?.model).toBe(SONNET_MODEL);
    expect((await parseReview(["--model", "claude-opus-5-5"]))?.model).toBe("claude-opus-5-5");
    expect((await parseReview(["--model", "gpt-test-codex"]))?.model).toBe("gpt-test-codex");
  });

  test("rejects an unknown --model", async () => {
    await expect(parseReviewStrictly(["--model", "gpt"])).rejects.toThrow("Choose from opus, sonnet, haiku");
  });

  test("accepts each effort level in --reasoning", async () => {
    for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
      expect((await parseReview(["--reasoning", level]))?.reasoning).toBe(level);
    }
  });

  test("rejects an unknown --reasoning level", async () => {
    await expect(parseReviewStrictly(["--reasoning", "extreme"])).rejects.toThrow(
      "Choose from low, medium, high, xhigh, max",
    );
  });

  test("rejects --debug with --model or --reasoning", async () => {
    await expect(parseReviewStrictly(["--debug", "--model", "sonnet"])).rejects.toThrow("cannot be used with");
    await expect(parseReviewStrictly(["--reasoning", "high", "--debug"])).rejects.toThrow("cannot be used with");
  });

  test("parses a label with its finding number, verdict and note", async () => {
    let received: unknown;
    await createProgram(async () => {}, (options) => {
      received = options;
    }).parseAsync(["label", "6b8cff33", "3", "invalid", "--note", "Not reachable."], { from: "user" });
    expect(received).toEqual({ run: "6b8cff33", finding: 3, verdict: "invalid", note: "Not reachable." });
  });

  test("parses feedback runs and options", async () => {
    let received: unknown;
    await createProgram(
      async () => {},
      () => {},
      async (options) => {
        received = options;
      },
    ).parseAsync(["feedback", "brave-otter-k7m", "calm-heron-x4p", "--dry-run"], { from: "user" });
    expect(received).toEqual({ runs: ["brave-otter-k7m", "calm-heron-x4p"], dryRun: true, yes: false });
  });

  test("rejects an unknown verdict", async () => {
    const program = createProgram(async () => {}, () => {}).exitOverride().configureOutput({ writeErr: () => {} });
    program.commands.forEach((command) => command.exitOverride().configureOutput({ writeErr: () => {} }));
    await expect(program.parseAsync(["label", "6b8cff33", "3", "wrong"], { from: "user" })).rejects.toThrow(
      "Choose from real, invalid, overstated, intentional",
    );
  });

  test("accepts the intentional verdict", async () => {
    let received: unknown;
    await createProgram(async () => {}, (options) => {
      received = options;
    }).parseAsync(["label", "6b8cff33", "2", "intentional"], { from: "user" });
    expect(received).toEqual({ run: "6b8cff33", finding: 2, verdict: "intentional" });
  });

  test("reads --pr as a pull request number", async () => {
    expect((await parseReview(["--pr", "16240"]))?.pullRequest).toBe(16240);
    await expect(parseReviewStrictly(["--pr", "abc"])).rejects.toThrow("Give the pull request's number.");
  });

  test("rejects --pr with branch arguments", async () => {
    await expect(parseReviewStrictly(["feature", "--pr", "12"])).rejects.toThrow("Pass either --pr or branches, not both.");
  });

  test("accepts --concurrency from 1 to the number of reviewers", async () => {
    expect((await parseReview(["--concurrency", "13"]))?.concurrency).toBe(13);
    await expect(parseReviewStrictly(["--concurrency", "0"])).rejects.toThrow("Give a whole number from 1 to 13.");
    await expect(parseReviewStrictly(["--concurrency", "14"])).rejects.toThrow("Give a whole number from 1 to 13.");
  });

  test("keeps session transcripts only with --keep-sessions", async () => {
    expect((await parseReview(["--keep-sessions"]))?.keepSessions).toBe(true);
    expect((await parseReview([]))?.keepSessions).toBeUndefined();
  });

  test("skips synthesis only with --no-synthesis", async () => {
    expect((await parseReview(["--no-synthesis"]))?.skipSynthesis).toBe(true);
    expect((await parseReview([]))?.skipSynthesis).toBeUndefined();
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
