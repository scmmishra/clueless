import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  ASTRA_MODEL,
  CARBON_MODEL,
  FABLE_MODEL,
  HYDROGEN_MODEL,
  LUNA_MODEL,
  NEON_MODEL,
  OPUS_MODEL,
  SOL_MODEL,
  SONNET_MODEL,
  TERRA_MODEL,
} from "../src/agent.ts";
import { candidateLabel, createProgram, helpGuide, recordSafely, verifyOutcome, type Recording, type ReviewOptions } from "../src/cli.ts";
import type { ProgressView } from "../src/progress.ts";
import type { CandidateGroup, VerifierItem } from "../src/schema.ts";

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

  test("selects the lenses named in --only, in panel order", async () => {
    const options = await parseReview(["--only", "structure, correctness"]);
    expect(options?.only?.map((lens) => lens.id)).toEqual(["correctness", "structure"]);
  });

  test("rejects an unknown lens in --only", async () => {
    await expect(parseReviewStrictly(["--only", "contract"])).rejects.toThrow("Unknown lens contract");
  });

  test("includes low-priority findings only with --include-low", async () => {
    expect((await parseReview(["--include-low"]))?.includeLow).toBe(true);
    expect((await parseReview([]))?.includeLow).toBeUndefined();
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
    expect((await parseReview(["--model", "fable"]))?.model).toBe(FABLE_MODEL);
    expect((await parseReview(["--model", "sonnet"]))?.model).toBe(SONNET_MODEL);
    expect((await parseReview(["--model", "astra"]))?.model).toBe(ASTRA_MODEL);
    expect((await parseReview(["--model", "sol"]))?.model).toBe(SOL_MODEL);
    expect((await parseReview(["--model", "terra"]))?.model).toBe(TERRA_MODEL);
    expect((await parseReview(["--model", "luna"]))?.model).toBe(LUNA_MODEL);
    expect((await parseReview(["--model", "neon"]))?.model).toBe(NEON_MODEL);
    expect((await parseReview(["--model", "carbon"]))?.model).toBe(CARBON_MODEL);
    expect((await parseReview(["--model", "hydrogen"]))?.model).toBe(HYDROGEN_MODEL);
    expect((await parseReview(["--model", "claude-opus-5-5"]))?.model).toBe("claude-opus-5-5");
    expect((await parseReview(["--model", "gpt-5.4"]))?.model).toBe("gpt-5.4");
    expect((await parseReview(["--model", "gemini-4-neon"]))?.model).toBe("gemini-4-neon");
  });

  test("parses inline :effort on --model and --with (comma-separated and repeated)", async () => {
    const opusHigh = await parseReview(["--model", "opus:high"]);
    expect(opusHigh?.model).toBe(OPUS_MODEL);
    expect(opusHigh?.modelEffort).toBe("high");

    const neonHigh = await parseReview(["--model", "neon:high"]);
    expect(neonHigh?.model).toBe(NEON_MODEL);
    expect(neonHigh?.modelEffort).toBe("high");

    const carbonMedium = await parseReview(["--model", "carbon:medium"]);
    expect(carbonMedium?.model).toBe(CARBON_MODEL);
    expect(carbonMedium?.modelEffort).toBe("medium");

    const hydrogenXhigh = await parseReview(["--model", "hydrogen:xhigh"]);
    expect(hydrogenXhigh?.model).toBe(HYDROGEN_MODEL);
    expect(hydrogenXhigh?.modelEffort).toBe("xhigh");

    const singleWith = await parseReview(["--with", "astra:max"]);
    expect(singleWith?.withModels).toEqual([{ model: ASTRA_MODEL, provider: "codex", effort: "max" }]);

    const multiWith = await parseReview([
      "--model",
      "opus:high",
      "--with",
      "neon:high, carbon:low",
      "--with",
      "sol",
    ]);
    expect(multiWith?.model).toBe(OPUS_MODEL);
    expect(multiWith?.modelEffort).toBe("high");
    expect(multiWith?.withModels).toEqual([
      { model: NEON_MODEL, provider: "antigravity", effort: "high" },
      { model: CARBON_MODEL, provider: "antigravity", effort: "low" },
      { model: SOL_MODEL, provider: "codex" },
    ]);
  });

  test("rejects an unknown --model, empty --with items, and --only structure with --with", async () => {
    await expect(parseReviewStrictly(["--model", "gpt"])).rejects.toThrow(
      "Choose from opus, fable, sonnet, haiku, astra, sol, terra, luna, neon, carbon, hydrogen",
    );
    await expect(parseReviewStrictly(["--with", "opus,"])).rejects.toThrow("Invalid model list");
    await expect(parseReviewStrictly(["--only", "structure", "--with", "astra"])).rejects.toThrow(
      "--with requires at least one slice lens",
    );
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

  test("rejects --debug with --model, --reasoning, or --with", async () => {
    await expect(parseReviewStrictly(["--debug", "--model", "sonnet"])).rejects.toThrow("cannot be used with");
    await expect(parseReviewStrictly(["--reasoning", "high", "--debug"])).rejects.toThrow("cannot be used with");
    await expect(parseReviewStrictly(["--debug", "--with", "astra"])).rejects.toThrow("cannot be used with");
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

  test("accepts any whole --concurrency of 1 or more", async () => {
    expect((await parseReview(["--concurrency", "1"]))?.concurrency).toBe(1);
    expect((await parseReview(["--concurrency", "40"]))?.concurrency).toBe(40);
    await expect(parseReviewStrictly(["--concurrency", "0"])).rejects.toThrow("Give a whole number of 1 or more.");
    await expect(parseReviewStrictly(["--concurrency", "2.5"])).rejects.toThrow("Give a whole number of 1 or more.");
  });

  test("keeps session transcripts only with --keep-sessions", async () => {
    expect((await parseReview(["--keep-sessions"]))?.keepSessions).toBe(true);
    expect((await parseReview([]))?.keepSessions).toBeUndefined();
  });

  test("prints plain output only with --plain", async () => {
    expect((await parseReview(["--plain"]))?.plain).toBe(true);
    expect((await parseReview([]))?.plain).toBeUndefined();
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

describe("verify board rows", () => {
  const candidate = (id: string) => ({ id }) as CandidateGroup;
  const verdict = (fields: Partial<VerifierItem>): VerifierItem => ({
    candidateId: "g1-a",
    verdict: "keep",
    verificationNote: "Checked.",
    ...fields,
  });

  test("names a candidate by its id without the group number, cut to fit", () => {
    expect(candidateLabel("g3-advisory-lock-query-cache")).toBe("advisory-lock-query-cache");
    expect(candidateLabel("group-6")).toBe("group-6");
    expect(candidateLabel("g1-a-very-long-candidate-name-that-overflows")).toBe("a-very-long-candidate-na…");
  });

  test("marks one candidate with its decision and says its priority or drop reason", () => {
    const batch = { id: "verify-1", candidates: [candidate("g1-a")] };
    expect(verifyOutcome(batch, 1, [verdict({ priority: "medium" })], false)).toEqual({ passed: true, detail: "medium priority" });
    expect(verifyOutcome(batch, 0, [verdict({ verdict: "drop", dropReason: "rare_or_guarded" })], false)).toEqual({
      passed: false,
      detail: "rare or guarded",
    });
  });

  test("counts a first pass candidate with no verdict as kept, and a recheck with no verdict as nothing", () => {
    const batch = { id: "verify-1", candidates: [candidate("g1-a")] };
    expect(verifyOutcome(batch, 1, [], false)).toEqual({ count: 1, detail: "no verdict" });
    expect(verifyOutcome(batch, 1, [], true)).toEqual({ detail: "no verdict" });
  });

  test("counts what a batch of several candidates kept", () => {
    const batch = { id: "verify-1", candidates: [candidate("g1-a"), candidate("g2-b"), candidate("g3-c")] };
    expect(verifyOutcome(batch, 2, [], false)).toEqual({ count: 2, detail: "2 kept · 1 dropped" });
  });
});

describe("helpGuide", () => {
  test("lists every command except help, and tells an agent how to install the skill", () => {
    const program = createProgram();
    const guide = helpGuide(program);
    for (const command of program.commands.filter((candidate) => candidate.name() !== "help")) {
      expect(guide).toContain(`  ${command.name()} `);
    }
    expect(guide).not.toMatch(/^ {2}help /m);
    expect(guide).toContain("clueless skill install --agent <agent>, with one of claude, codex, antigravity.");
  });
});
