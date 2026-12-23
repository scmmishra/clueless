import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  ASTRA_MODEL,
  CARBON_MODEL,
  exactModel,
  FABLE_MODEL,
  HYDROGEN_MODEL,
  LUNA_MODEL,
  NEON_MODEL,
  OPUS_MODEL,
  SOL_MODEL,
  SONNET_MODEL,
  TERRA_MODEL,
} from "../src/agent.ts";
import { buildRunProfiles, candidateLabel, createProgram, helpGuide, recordSafely, verifyOutcome, type Recording, type ReviewOptions } from "../src/cli.ts";
import { parseModelSpecList, type ProviderId } from "../src/models.ts";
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

describe("buildRunProfiles", () => {
  const options: ReviewOptions = { currentBranch: "HEAD", debug: false };
  const row = (value: string, resolvedModel: string) => ({ value, resolvedModel, displayName: "", description: "" });
  // No fable row: a run must need only the shorthands it uses.
  const claudeModels = [row("opus", "claude-opus-9"), row("sonnet", "claude-sonnet-9"), row("haiku", "claude-haiku-9")];

  const lists = {
    claude: async () => claudeModels,
    codex: async () => ["gpt-9-sol", "gpt-9.1-astra"].map((slug) => ({ slug, visibility: "list" })),
  };
  const fails = async () => {
    throw new Error("asked for the list");
  };

  async function build(run: ReviewOptions, models: string, providers: ProviderId[], listModels: Partial<typeof lists> = {}) {
    const notes: string[] = [];
    const warnings: string[] = [];
    const view = { note: (text: string) => void notes.push(text), warn: (text: string) => void warnings.push(text) };
    const specs = parseModelSpecList(models);
    const profiles = await buildRunProfiles(run, specs, new Set(providers), view, () => {}, { ...lists, ...listModels });
    return { ...profiles, notes, warnings };
  }

  test("gives shorthands the exact version and keeps the shorthand as the tag", async () => {
    const { reviewers, fast, strong } = await build(options, "opus:high,claude-opus-5-5", ["claude"], { codex: fails });
    expect(reviewers.map(({ tag, profile }) => [tag, exactModel(profile), profile.effort])).toEqual([
      ["opus", "claude-opus-9", "high"],
      ["claude-opus-5-5", "claude-opus-5-5", "medium"],
    ]);
    expect([exactModel(fast), exactModel(strong)]).toEqual(["claude-sonnet-9", "claude-opus-9"]);
  });

  test("runs every debug session on the exact Haiku version", async () => {
    const { reviewers, fast, strong, notes } = await build({ ...options, debug: true }, "haiku", ["claude"]);
    expect([reviewers[0]!.profile, fast, strong].map(exactModel)).toEqual(Array(3).fill("claude-haiku-9"));
    expect(notes).toEqual(["Debug mode: claude-haiku-9, effort not supported. Not a real review."]);
  });

  test("uses the newest Codex versions on a Codex run, without asking Claude Code", async () => {
    const { reviewers, fast, strong, warnings } = await build(options, "astra", ["codex"], { claude: fails });
    expect(reviewers[0]!.tag).toBe("astra");
    expect([reviewers[0]!.profile, fast, strong].map(exactModel)).toEqual(["gpt-9.1-astra", "gpt-9-sol", "gpt-9.1-astra"]);
    expect(warnings).toEqual([]);
  });

  test("falls back to known Codex versions when Codex cannot list its models, and warns once for each", async () => {
    const { reviewers, fast, warnings } = await build(options, "astra", ["codex"], { codex: fails });
    expect([reviewers[0]!.profile, fast].map(exactModel)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(warnings).toEqual([
      "Could not read the model list from Codex: asked for the list",
      "Codex lists no version of astra, so this run uses gpt-6.3-astra.",
      "Codex lists no version of sol, so this run uses gpt-6.2-sol.",
    ]);
  });
});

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
    expect((await parseReview(["--model", "fable"]))?.models).toEqual([{ model: FABLE_MODEL, provider: "claude" }]);
    expect((await parseReview(["--model", "sonnet"]))?.models).toEqual([{ model: SONNET_MODEL, provider: "claude" }]);
    expect((await parseReview(["--model", "astra"]))?.models).toEqual([{ model: ASTRA_MODEL, provider: "codex" }]);
    expect((await parseReview(["--model", "sol"]))?.models).toEqual([{ model: SOL_MODEL, provider: "codex" }]);
    expect((await parseReview(["--model", "terra"]))?.models).toEqual([{ model: TERRA_MODEL, provider: "codex" }]);
    expect((await parseReview(["--model", "luna"]))?.models).toEqual([{ model: LUNA_MODEL, provider: "codex" }]);
    expect((await parseReview(["--model", "neon"]))?.models).toEqual([{ model: NEON_MODEL, provider: "antigravity" }]);
    expect((await parseReview(["--model", "carbon"]))?.models).toEqual([{ model: CARBON_MODEL, provider: "antigravity" }]);
    expect((await parseReview(["--model", "hydrogen"]))?.models).toEqual([{ model: HYDROGEN_MODEL, provider: "antigravity" }]);
    expect((await parseReview(["--model", "claude-opus-5-5"]))?.models).toEqual([
      { model: "claude-opus-5-5", provider: "claude" },
    ]);
    expect((await parseReview(["--model", "gpt-5.4"]))?.models).toEqual([{ model: "gpt-5.4", provider: "codex" }]);
    expect((await parseReview(["--model", "gemini-4-neon"]))?.models).toEqual([
      { model: "gemini-4-neon", provider: "antigravity" },
    ]);
  });

  test("parses inline :effort and multiple models on --model (comma-separated and repeated)", async () => {
    expect((await parseReview(["--model", "opus:high"]))?.models).toEqual([
      { model: OPUS_MODEL, provider: "claude", effort: "high" },
    ]);
    expect((await parseReview(["--model", "neon:high"]))?.models).toEqual([
      { model: NEON_MODEL, provider: "antigravity", effort: "high" },
    ]);
    expect((await parseReview(["--model", "carbon:medium"]))?.models).toEqual([
      { model: CARBON_MODEL, provider: "antigravity", effort: "medium" },
    ]);
    expect((await parseReview(["--model", "hydrogen:xhigh"]))?.models).toEqual([
      { model: HYDROGEN_MODEL, provider: "antigravity", effort: "xhigh" },
    ]);
    expect((await parseReview(["--model", "astra:max"]))?.models).toEqual([
      { model: ASTRA_MODEL, provider: "codex", effort: "max" },
    ]);

    const multi = await parseReview([
      "--model",
      "opus:high, neon:high, carbon:low",
      "--model",
      "sol",
    ]);
    expect(multi?.models).toEqual([
      { model: OPUS_MODEL, provider: "claude", effort: "high" },
      { model: NEON_MODEL, provider: "antigravity", effort: "high" },
      { model: CARBON_MODEL, provider: "antigravity", effort: "low" },
      { model: SOL_MODEL, provider: "codex" },
    ]);
  });

  test("accepts --only security,concurrency and allows --only structure with multiple models", async () => {
    const conditional = await parseReview(["--only", "security,concurrency"]);
    expect(conditional?.only?.map((lens) => lens.id)).toEqual(["security", "concurrency"]);

    const multiStructure = await parseReview(["--only", "structure", "--model", "opus,astra"]);
    expect(multiStructure?.only?.map((lens) => lens.id)).toEqual(["structure"]);
    expect(multiStructure?.models).toEqual([
      { model: OPUS_MODEL, provider: "claude" },
      { model: ASTRA_MODEL, provider: "codex" },
    ]);
  });

  test("rejects an unknown --model, empty --model items, and removed --with", async () => {
    await expect(parseReviewStrictly(["--model", "gpt"])).rejects.toThrow(
      "Choose from opus, fable, sonnet, haiku, astra, sol, terra, luna, neon, carbon, hydrogen, helium",
    );
    await expect(parseReviewStrictly(["--model", "opus,"])).rejects.toThrow("Invalid model list");
    await expect(parseReviewStrictly(["--with", "astra"])).rejects.toThrow("unknown option");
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
