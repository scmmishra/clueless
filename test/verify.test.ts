import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as agent from "../src/agent.ts";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import {
  applyVerdicts,
  batchCandidates,
  DEFAULT_VERIFY_BATCH_SIZE,
  shouldRecheckDrop,
  SINGLE_CANDIDATE_THRESHOLD,
  verifyCandidates,
  verifyRequest,
  verifyStats,
  type VerifyBatch,
} from "../src/pipeline/verify.ts";
import type { CandidateGroup, Finding, Level, VerifiedGroup, VerifierItem } from "../src/schema.ts";

function finding(id: string, file = "src/billing.ts", overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    reviewerId: "correctness",
    level: "code",
    file,
    lines: { start: 10, end: 12 },
    challengedDecision: `Decision ${id}.`,
    evidence: `Evidence ${id}.`,
    checked: [`Checked ${id}.`],
    assumptions: [`Assumes ${id}.`],
    preExisting: false,
    consequence: `Consequence ${id}.`,
    alternative: `Alternative ${id}.`,
    tradeoff: `Tradeoff ${id}.`,
    ...overrides,
  };
}

function candidate(id: string, sourceFindingIds: string[] = [`${id}-f`], level: Level = "code"): CandidateGroup {
  return {
    id,
    level,
    summary: `Summary ${id}.`,
    sourceFindingIds,
    decision: `Decision ${id}.`,
    evidence: [`Evidence ${id}.`],
    consequence: `Consequence ${id}.`,
    tradeoff: `Tradeoff ${id}.`,
    remedies: [`Remedy ${id}.`],
    contradictions: [],
  };
}

function keep(candidateId: string, priority: VerifierItem["priority"] = "medium", extra: Partial<VerifierItem> = {}): VerifierItem {
  return { candidateId, verdict: "keep", priority, verificationNote: `Confirmed ${candidateId}.`, ...extra };
}

function drop(candidateId: string, dropReason: VerifierItem["dropReason"] = "disproven"): VerifierItem {
  return { candidateId, verdict: "drop", dropReason, verificationNote: `Disproved ${candidateId}.` };
}

// One finding per candidate, in the given file.
function fixture(files: string[]): { candidates: CandidateGroup[]; findingsById: Map<string, Finding> } {
  const candidates = files.map((_, index) => candidate(`c${index + 1}`));
  const findingsById = new Map(candidates.map((c, index) => [`${c.id}-f`, finding(`${c.id}-f`, files[index])]));
  return { candidates, findingsById };
}

function ids(batches: VerifyBatch[]): string[][] {
  return batches.map((batch) => batch.candidates.map((c) => c.id));
}

describe("batchCandidates", () => {
  test("returns no batches for no candidates", () => {
    expect(batchCandidates([], new Map())).toEqual([]);
  });

  test("gives each candidate its own batch up to the threshold", () => {
    const { candidates, findingsById } = fixture(Array.from({ length: SINGLE_CANDIDATE_THRESHOLD }, () => "src/same.ts"));
    const batches = batchCandidates(candidates, findingsById);
    expect(batches).toHaveLength(SINGLE_CANDIDATE_THRESHOLD);
    expect(ids(batches)).toEqual(candidates.map((c) => [c.id]));
    expect(batches.map((batch) => batch.id)).toEqual(candidates.map((_, index) => `verify-${index + 1}`));
  });

  test("above the threshold, batches candidates by primary file and packs the rest", () => {
    expect(SINGLE_CANDIDATE_THRESHOLD).toBe(30);
    // c1, c3, c5, c7 share a.ts. c2, c4 share b.ts. c6 and c8..c31 each have their own file.
    const files = [
      "a.ts",
      "b.ts",
      "a.ts",
      "b.ts",
      "a.ts",
      "c.ts",
      "a.ts",
      ...Array.from({ length: SINGLE_CANDIDATE_THRESHOLD + 1 - 7 }, (_, i) => `u${i + 1}.ts`),
    ];
    const { candidates, findingsById } = fixture(files);
    const batches = batchCandidates(candidates, findingsById);
    expect(ids(batches).slice(0, 3)).toEqual([
      ["c1", "c3", "c5"],
      ["c2", "c4"],
      // The fourth a.ts candidate is left alone after the split, so it joins the singletons.
      ["c7", "c6", "c8"],
    ]);
    expect(batches.slice(0, 3).map((batch) => batch.id)).toEqual(["verify-1", "verify-2", "verify-3"]);
    expect(batches.flatMap((batch) => batch.candidates)).toHaveLength(files.length);
  });

  test("uses the first source finding's file and honours the batch size", () => {
    const files = Array.from({ length: SINGLE_CANDIDATE_THRESHOLD + 1 }, (_, index) => `f${index}.ts`);
    const { candidates, findingsById } = fixture(files);
    // c1's first source is in f5.ts, so it clusters with c6.
    candidates[0] = candidate("c1", ["c6-f", "c1-f"]);
    const batches = batchCandidates(candidates, findingsById, 2);
    expect(batches.every((batch) => batch.candidates.length <= 2)).toBe(true);
    expect(ids(batches)[0]).toEqual(["c1", "c6"]);
  });

  test("puts every candidate in exactly one batch", () => {
    const files = Array.from({ length: 40 }, (_, index) => `f${index % 7}.ts`);
    const { candidates, findingsById } = fixture(files);
    const batches = batchCandidates(candidates, findingsById);
    const seen = batches.flatMap((batch) => batch.candidates.map((c) => c.id));
    expect(seen.sort()).toEqual(candidates.map((c) => c.id).sort());
    expect(batches.every((batch) => batch.candidates.length >= 1 && batch.candidates.length <= DEFAULT_VERIFY_BATCH_SIZE)).toBe(true);
  });
});

describe("applyVerdicts", () => {
  test("a kept candidate takes the verifier's priority, note and tightened text", () => {
    const [group] = applyVerdicts(
      [candidate("c1")],
      [
        keep("c1", "high", {
          summary: "Narrower summary.",
          decision: "Narrower decision.",
          cause: "Confirmed cause.",
          evidence: ["src/billing.ts:11 skips the check."],
          consequence: "Narrower consequence.",
          tradeoff: "Narrower tradeoff.",
          remedies: ["One remedy."],
        }),
      ],
    );
    expect(group).toEqual({
      ...candidate("c1"),
      priority: "high",
      summary: "Narrower summary.",
      decision: "Narrower decision.",
      cause: "Confirmed cause.",
      evidence: ["src/billing.ts:11 skips the check."],
      consequence: "Narrower consequence.",
      tradeoff: "Narrower tradeoff.",
      remedies: ["One remedy."],
      verdict: "keep",
      verificationNote: "Confirmed c1.",
      shown: true,
    });
  });

  test("a kept candidate keeps its own text when the verifier sets none", () => {
    const [group] = applyVerdicts([candidate("c1")], [keep("c1", "medium")]);
    expect(group).toEqual({ ...candidate("c1"), priority: "medium", verdict: "keep", verificationNote: "Confirmed c1.", shown: true });
  });

  test("a kept candidate with no priority falls back to medium", () => {
    const [group] = applyVerdicts([candidate("c1")], [keep("c1", undefined)]);
    expect(group?.priority).toBe("medium");
  });

  test("hides low priority unless includeLow is set", () => {
    expect(applyVerdicts([candidate("c1")], [keep("c1", "low")])[0]?.shown).toBe(false);
    expect(applyVerdicts([candidate("c1")], [keep("c1", "low")], { includeLow: true })[0]?.shown).toBe(true);
  });

  test("a dropped candidate is hidden at low priority with its reason", () => {
    const [group] = applyVerdicts([candidate("c1")], [drop("c1", "intentional")], { includeLow: true });
    expect(group).toEqual({
      ...candidate("c1"),
      priority: "low",
      verdict: "drop",
      dropReason: "intentional",
      verificationNote: "Disproved c1.",
      shown: false,
    });
  });

  test("keeps a candidate unverified when the verifier left it out or its session failed", () => {
    const groups = applyVerdicts([candidate("c1"), candidate("c2")], [], { failedCandidateIds: new Set(["c2"]) });
    for (const group of groups) {
      expect(group).toMatchObject({ verdict: "unverified", priority: "medium", shown: true });
      expect(group.verificationNote).toContain("unverified");
    }
    expect(groups.find((group) => group.id === "c1")?.verificationNote).toContain("no verdict");
    expect(groups.find((group) => group.id === "c2")?.verificationNote).toContain("failed");
  });

  test("ignores verdicts for unknown candidates", () => {
    const groups = applyVerdicts([candidate("c1")], [drop("ghost"), keep("c1", "high")]);
    expect(groups.map((group) => [group.id, group.verdict])).toEqual([["c1", "keep"]]);
  });

  test("sorts shown groups by priority, then source count, then level, and hidden groups last", () => {
    const candidates = [
      candidate("dropped", ["x"], "problem"),
      candidate("low", ["x"], "problem"),
      candidate("medium-code", ["x"], "code"),
      candidate("medium-problem", ["x"], "problem"),
      candidate("medium-two-sources", ["x", "y"], "code"),
      candidate("high", ["x"], "code"),
    ];
    const verdicts = [
      drop("dropped"),
      keep("low", "low"),
      keep("medium-code"),
      keep("medium-problem"),
      keep("medium-two-sources"),
      keep("high", "high"),
    ];
    const groups = applyVerdicts(candidates, verdicts);
    expect(groups.map((group) => group.id)).toEqual([
      "high",
      "medium-two-sources",
      "medium-problem",
      "medium-code",
      "low",
      "dropped",
    ]);
  });
});

describe("verifyStats", () => {
  test("counts checked, kept, shown, hidden low and dropped groups by reason", () => {
    const groups = applyVerdicts(
      [candidate("a"), candidate("b"), candidate("c"), candidate("d"), candidate("e")],
      [keep("a", "high"), keep("b", "low"), drop("c", "speculative"), drop("d", "speculative"), drop("e", "disproven")],
    );
    expect(verifyStats(groups)).toEqual({
      checked: 5,
      kept: 2,
      shown: 1,
      hiddenLow: 1,
      dropped: 3,
      byReason: { speculative: 2, disproven: 1 },
      unverified: 0,
    });
    expect(verifyStats([] as VerifiedGroup[])).toEqual({
      checked: 0,
      kept: 0,
      shown: 0,
      hiddenLow: 0,
      dropped: 0,
      byReason: {},
      unverified: 0,
    });
  });

  test("counts unverified groups apart from the checked ones", () => {
    const groups = applyVerdicts([candidate("a"), candidate("b")], [keep("a", "high")], { failedCandidateIds: new Set(["b"]) });
    expect(verifyStats(groups)).toMatchObject({ checked: 1, kept: 1, shown: 1, unverified: 1 });
  });
});

describe("verifyRequest", () => {
  test("holds the verify prompt, the writing rules, and each candidate with its source findings", () => {
    const source = finding("c1-f", "src/refunds.ts", { reviewerId: "contracts", preExisting: true });
    const request = verifyRequest([candidate("c1")], new Map([[source.id, source]]));
    expect(request).toContain("# Verify");
    expect(request).toContain('"id": "c1"');
    for (const text of ['"reviewerId": "contracts"', '"file": "src/refunds.ts"', '"start": 10', "Evidence c1-f.", "Checked c1-f.", "Assumes c1-f.", '"preExisting": true']) {
      expect(request).toContain(text);
    }
  });
});

const prepared = {
  repoPath: "/repo",
  refs: { currentBranch: "feature", currentCommit: "abc", baseBranch: "main", baseCommit: "def", mergeBase: "def" },
  snapshot: { dir: "/snapshot", commit: "abc", excludedPaths: [] },
  baseSnapshot: { dir: "/base", commit: "def", excludedPaths: [] },
  changedFiles: [],
  excludedChangedFiles: [],
  commits: [],
  dependencyDirs: ["/deps"],
} as unknown as PreparedReview;

describe("verifyCandidates", () => {
  let spy: ReturnType<typeof spyOn<typeof agent, "runSession">> | undefined;
  afterEach(() => spy?.mockRestore());

  test("runs no session for no candidates", async () => {
    let calls = 0;
    const result = await verifyCandidates(prepared, [], [], {
      sharedPrompt: "shared",
      runBatch: async () => {
        calls++;
        return [];
      },
    });
    expect(result).toEqual({ groups: [], stats: verifyStats([]), errors: [] });
    expect(calls).toBe(0);
  });

  test("runs at most `concurrency` batches at once", async () => {
    const { candidates, findingsById } = fixture(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]);
    let running = 0;
    let most = 0;
    await verifyCandidates(prepared, candidates, [...findingsById.values()], {
      sharedPrompt: "shared",
      concurrency: 2,
      runBatch: async (batch) => {
        running++;
        most = Math.max(most, running);
        await Bun.sleep(10);
        running--;
        return batch.candidates.map((c) => keep(c.id));
      },
    });
    expect(most).toBe(2);
  });

  test("keeps a failed batch's candidates unverified and records the error", async () => {
    const { candidates, findingsById } = fixture(["a.ts", "b.ts", "c.ts"]);
    const ends: [string, { kept: number; verdicts: VerifierItem[]; error?: string }][] = [];
    const starts: string[] = [];
    const result = await verifyCandidates(prepared, candidates, [...findingsById.values()], {
      sharedPrompt: "shared",
      onBatchStart: (batch) => starts.push(batch.id),
      onBatchEnd: (batch, summary) => ends.push([batch.id, summary]),
      runBatch: async (batch) => {
        if (batch.id === "verify-2") throw new Error("session timed out");
        // Verdicts for candidates outside the batch are ignored.
        return [...batch.candidates.map((c) => drop(c.id)), keep("c2", "high")];
      },
    });
    expect(starts.sort()).toEqual(["verify-1", "verify-2", "verify-3"]);
    expect(Object.fromEntries(ends)).toEqual({
      "verify-1": { kept: 0, verdicts: [drop("c1")] },
      "verify-2": { kept: 1, verdicts: [], error: "session timed out" },
      "verify-3": { kept: 0, verdicts: [drop("c3")] },
    });
    expect(result.errors).toEqual(["verify-2: session timed out"]);
    const c2 = result.groups.find((group) => group.id === "c2");
    expect(c2).toMatchObject({ verdict: "unverified", priority: "medium", shown: true });
    expect(c2?.verificationNote).toContain("failed");
    expect(result.stats).toEqual({ checked: 2, kept: 0, shown: 0, hiddenLow: 0, dropped: 2, byReason: { disproven: 2 }, unverified: 1 });
  });

  test("passes includeLow through", async () => {
    const { candidates, findingsById } = fixture(["a.ts"]);
    const options = { sharedPrompt: "shared", runBatch: async () => [keep("c1", "low")] };
    expect((await verifyCandidates(prepared, candidates, [...findingsById.values()], options)).groups[0]?.shown).toBe(false);
    const withLow = await verifyCandidates(prepared, candidates, [...findingsById.values()], { ...options, includeLow: true });
    expect(withLow.groups[0]?.shown).toBe(true);
  });

  test("runs each batch as a read-only session on the shared prompt", async () => {
    const calls: agent.SessionInput<never>[] = [];
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      calls.push(input);
      return { output: { verdicts: [keep("c1", "high")] }, costUsd: 0, durationMs: 0 };
    }) as unknown as typeof agent.runSession);
    const { candidates, findingsById } = fixture(["a.ts"]);
    const profile = { model: agent.HAIKU_MODEL };
    const result = await verifyCandidates(prepared, candidates, [...findingsById.values()], { sharedPrompt: "shared", profile });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.name).toBe("verify-1");
    expect(call.systemPrompt).toBe("shared");
    expect(call.prompt).toBe(verifyRequest(candidates, findingsById));
    expect(call.effort).toBe("medium");
    expect(call.limits).toEqual({ maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 });
    expect(call.profile).toBe(profile);
    expect(call.readableDir).toBe("/snapshot");
    expect(call.alsoReadable).toEqual(["/base", "/deps"]);
    expect(call.extraTools?.names).toEqual(["mcp__git__log", "mcp__git__blame", "mcp__git__show"]);
    expect(result.groups[0]).toMatchObject({ id: "c1", verdict: "keep", priority: "high" });
  });

  test("blindly rechecks speculative, rare_or_guarded, and multi-lens drops", async () => {
    const findings = [
      finding("c1-a", "a.ts", { reviewerId: "correctness" }),
      finding("c1-b", "a.ts", { reviewerId: "contracts" }),
      finding("c2-f", "b.ts", { reviewerId: "correctness" }),
      finding("c3-f", "c.ts", { reviewerId: "correctness" }),
      finding("c4-f", "d.ts", { reviewerId: "correctness" }),
    ];
    const candidates = [
      candidate("c1", ["c1-a", "c1-b"]), // >=2 lenses, dropped as disproven -> recheck
      candidate("c2", ["c2-f"]), // 1 lens, dropped as speculative -> recheck
      candidate("c3", ["c3-f"]), // 1 lens, dropped as rare_or_guarded -> recheck
      candidate("c4", ["c4-f"]), // 1 lens, dropped as disproven -> no recheck
    ];
    const recheckQueued: string[] = [];
    const seenBatches: string[] = [];

    const result = await verifyCandidates(prepared, candidates, findings, {
      sharedPrompt: "shared",
      onRecheckQueued: (batch) => recheckQueued.push(batch.id),
      runBatch: async (batch) => {
        seenBatches.push(batch.id);
        if (!batch.id.startsWith("verify-recheck-")) {
          return batch.candidates.map((c) => {
            if (c.id === "c1") return drop("c1", "disproven");
            if (c.id === "c2") return drop("c2", "speculative");
            if (c.id === "c3") return drop("c3", "rare_or_guarded");
            return drop("c4", "disproven");
          });
        }
        // Recheck flips c1 and c2 to keep, confirms c3 drop.
        return batch.candidates.map((c) => {
          if (c.id === "c1") return keep("c1", "high");
          if (c.id === "c2") return keep("c2", "medium");
          return drop("c3", "disproven");
        });
      },
    });

    expect(recheckQueued).toEqual(["verify-recheck-1", "verify-recheck-2", "verify-recheck-3"]);
    expect(seenBatches).toEqual([
      "verify-1",
      "verify-2",
      "verify-3",
      "verify-4",
      "verify-recheck-1",
      "verify-recheck-2",
      "verify-recheck-3",
    ]);
    const byId = new Map(result.groups.map((g) => [g.id, g]));
    expect(byId.get("c1")).toMatchObject({ verdict: "keep", priority: "high", shown: true });
    expect(byId.get("c2")).toMatchObject({ verdict: "keep", priority: "medium", shown: true });
    expect(byId.get("c3")).toMatchObject({ verdict: "drop", dropReason: "disproven", shown: false });
    expect(byId.get("c4")).toMatchObject({ verdict: "drop", dropReason: "disproven", shown: false });
    expect(result.stats).toEqual({
      checked: 4,
      kept: 2,
      shown: 2,
      hiddenLow: 0,
      dropped: 2,
      byReason: { disproven: 2 },
      unverified: 0,
    });
  });

  test("keeps pass 1 drop standing when a recheck session fails", async () => {
    const { candidates, findingsById } = fixture(["a.ts"]);
    const result = await verifyCandidates(prepared, candidates, [...findingsById.values()], {
      sharedPrompt: "shared",
      runBatch: async (batch) => {
        if (batch.id.startsWith("verify-recheck-")) throw new Error("recheck timed out");
        return [drop("c1", "speculative")];
      },
    });
    expect(result.groups[0]).toMatchObject({ id: "c1", verdict: "drop", dropReason: "speculative", shown: false });
    expect(result.errors).toEqual(["verify-recheck-1: recheck timed out"]);
  });

  test("streams rechecks immediately while slower pass 1 batches are still running, respecting concurrency", async () => {
    const { candidates, findingsById } = fixture(["a.ts", "b.ts"]);
    const slowPass1Gate = Promise.withResolvers<void>();
    const recheckFinished = Promise.withResolvers<void>();
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;

    const verifyPromise = verifyCandidates(prepared, candidates, [...findingsById.values()], {
      sharedPrompt: "shared",
      concurrency: 2,
      runBatch: async (batch) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push(`start ${batch.id}`);
        try {
          if (batch.id === "verify-1") {
            events.push(`end ${batch.id}`);
            return [drop("c1", "speculative")];
          }
          if (batch.id === "verify-2") {
            await slowPass1Gate.promise;
            events.push(`end ${batch.id}`);
            return [keep("c2", "high")];
          }
          events.push(`end ${batch.id}`);
          return [keep("c1", "medium")];
        } finally {
          running--;
          if (batch.id === "verify-recheck-1") recheckFinished.resolve();
        }
      },
    });

    await recheckFinished.promise;
    expect(events.indexOf("end verify-recheck-1")).toBeGreaterThan(-1);
    expect(events.indexOf("end verify-2")).toBe(-1);
    slowPass1Gate.resolve();

    const result = await verifyPromise;
    expect(maxRunning).toBeLessThanOrEqual(2);
    expect(events.indexOf("end verify-recheck-1")).toBeLessThan(events.indexOf("end verify-2"));
    const byId = new Map(result.groups.map((g) => [g.id, g]));
    expect(byId.get("c1")).toMatchObject({ verdict: "keep", priority: "medium" });
    expect(byId.get("c2")).toMatchObject({ verdict: "keep", priority: "high" });
  });
});

describe("shouldRecheckDrop", () => {
  test("matches multi-lens drops and judgement-call drop reasons only", () => {
    const findingsById = new Map([
      ["f1", finding("f1", "a.ts", { reviewerId: "correctness" })],
      ["f2", finding("f2", "a.ts", { reviewerId: "correctness" })],
      ["f3", finding("f3", "a.ts", { reviewerId: "contracts" })],
    ]);
    const singleLensTwoFindings = candidate("c1", ["f1", "f2"]);
    const twoLenses = candidate("c2", ["f1", "f3"]);

    expect(shouldRecheckDrop(singleLensTwoFindings, drop("c1", "disproven"), findingsById)).toBe(false);
    expect(shouldRecheckDrop(singleLensTwoFindings, drop("c1", "intentional"), findingsById)).toBe(false);
    expect(shouldRecheckDrop(singleLensTwoFindings, drop("c1", "low_impact_nit"), findingsById)).toBe(false);
    expect(shouldRecheckDrop(singleLensTwoFindings, drop("c1", "speculative"), findingsById)).toBe(true);
    expect(shouldRecheckDrop(singleLensTwoFindings, drop("c1", "rare_or_guarded"), findingsById)).toBe(true);
    expect(shouldRecheckDrop(twoLenses, drop("c2", "disproven"), findingsById)).toBe(true);
    expect(shouldRecheckDrop(twoLenses, keep("c2", "high"), findingsById)).toBe(false);
  });
});
