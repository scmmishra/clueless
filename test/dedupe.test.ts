import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as agent from "../src/agent.ts";
import { DEDUPE_SESSION, dedupeFindings, reconcileCandidates, ungroupedCandidates } from "../src/pipeline/dedupe.ts";
import type { DedupeOutput, Finding, ReviewPlan } from "../src/schema.ts";

function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    reviewerId: "correctness",
    level: "code",
    file: "src/billing.ts",
    lines: { start: 10, end: 12 },
    challengedDecision: `Decision ${id}.`,
    evidence: `Evidence ${id}.`,
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: `Consequence ${id}.`,
    alternative: `Alternative ${id}.`,
    tradeoff: `Tradeoff ${id}.`,
    ...overrides,
  };
}

type ModelGroup = DedupeOutput["groups"][number];

function modelGroup(id: string, sourceFindingIds: string[], overrides: Partial<ModelGroup> = {}): ModelGroup {
  return {
    id,
    summary: `Summary ${id}.`,
    sourceFindingIds,
    decision: `Decision ${id}.`,
    evidence: [`Evidence ${id}.`],
    consequence: `Consequence ${id}.`,
    tradeoff: `Tradeoff ${id}.`,
    remedies: [`Remedy ${id}.`],
    contradictions: [],
    ...overrides,
  };
}

describe("ungroupedCandidates", () => {
  test("wraps each finding in its own candidate", () => {
    const groups = ungroupedCandidates([finding("a", { level: "approach", cause: "A cause." }), finding("b")]);
    expect(groups).toEqual([
      {
        id: "group-a",
        level: "approach",
        summary: "Decision a.",
        cause: "A cause.",
        sourceFindingIds: ["a"],
        decision: "Decision a.",
        evidence: ["Evidence a."],
        consequence: "Consequence a.",
        tradeoff: "Tradeoff a.",
        remedies: ["Alternative a."],
        contradictions: [],
      },
      {
        id: "group-b",
        level: "code",
        summary: "Decision b.",
        sourceFindingIds: ["b"],
        decision: "Decision b.",
        evidence: ["Evidence b."],
        consequence: "Consequence b.",
        tradeoff: "Tradeoff b.",
        remedies: ["Alternative b."],
        contradictions: [],
      },
    ]);
    expect("cause" in groups[1]!).toBe(false);
  });
});

describe("reconcileCandidates", () => {
  test("drops source ids that match no finding", () => {
    const groups = reconcileCandidates({ groups: [modelGroup("g1", ["a", "ghost"])] }, [finding("a")]);
    expect(groups.map((group) => group.sourceFindingIds)).toEqual([["a"]]);
  });

  test("puts each finding in at most one group, and the first group wins", () => {
    const groups = reconcileCandidates(
      { groups: [modelGroup("g1", ["a", "b"]), modelGroup("g2", ["b", "c"])] },
      [finding("a"), finding("b"), finding("c")],
    );
    expect(groups.map((group) => group.sourceFindingIds)).toEqual([["a", "b"], ["c"]]);
  });

  test("drops a group left with no source findings", () => {
    const groups = reconcileCandidates(
      { groups: [modelGroup("g1", ["a"]), modelGroup("g2", ["a", "ghost"])] },
      [finding("a")],
    );
    expect(groups.map((group) => group.id)).toEqual(["g1"]);
  });

  test("takes the highest level among a group's sources", () => {
    const findings = [finding("a", { level: "code" }), finding("b", { level: "approach" }), finding("c", { level: "problem" })];
    const groups = reconcileCandidates(
      { groups: [modelGroup("g1", ["a", "b"]), modelGroup("g2", ["a", "c"])] },
      findings,
    );
    // g2 loses "a" to g1, so its level comes from "c" alone.
    expect(groups.map((group) => [group.id, group.level])).toEqual([
      ["g1", "approach"],
      ["g2", "problem"],
    ]);
  });

  test("makes group ids unique", () => {
    const groups = reconcileCandidates(
      { groups: [modelGroup("g", ["a"]), modelGroup("g", ["b"]), modelGroup("g", ["c"])] },
      [finding("a"), finding("b"), finding("c")],
    );
    expect(groups.map((group) => group.id)).toEqual(["g", "g-2", "g-3"]);
  });

  test("keeps an id unique when a model group takes an ungrouped candidate's id", () => {
    const groups = reconcileCandidates({ groups: [modelGroup("group-b", ["a"])] }, [finding("a"), finding("b")]);
    expect(groups.map((group) => group.id)).toEqual(["group-b", "group-b-2"]);
    expect(groups[1]!.sourceFindingIds).toEqual(["b"]);
  });

  test("adds every finding the model left out as its own candidate", () => {
    const findings = [finding("a"), finding("b"), finding("c")];
    const groups = reconcileCandidates({ groups: [modelGroup("g1", ["b"])] }, findings);
    expect(groups.map((group) => group.id)).toEqual(["g1", "group-a", "group-c"]);
    expect(groups.flatMap((group) => group.sourceFindingIds).sort()).toEqual(["a", "b", "c"]);
  });

  test("keeps the model's merged text", () => {
    const groups = reconcileCandidates(
      { groups: [modelGroup("g1", ["a", "b"], { cause: "Shared cause.", contradictions: ["They disagree."] })] },
      [finding("a"), finding("b")],
    );
    expect(groups[0]).toMatchObject({ summary: "Summary g1.", cause: "Shared cause.", contradictions: ["They disagree."] });
  });
});

describe("dedupeFindings", () => {
  let spy: ReturnType<typeof spyOn<typeof agent, "runSession">> | undefined;
  afterEach(() => spy?.mockRestore());

  test("skips the session for one finding or none", async () => {
    spy = spyOn(agent, "runSession");
    expect(await dedupeFindings([])).toEqual({ groups: [] });
    expect(await dedupeFindings([finding("a")])).toEqual({ groups: ungroupedCandidates([finding("a")]) });
    expect(spy).not.toHaveBeenCalled();
  });

  test("runs one dedupe session with the plan and the findings, and reconciles its output", async () => {
    const calls: agent.SessionInput<never>[] = [];
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      calls.push(input);
      return { output: { groups: [modelGroup("g1", ["a", "b"])] }, costUsd: 0, durationMs: 0 };
    }) as unknown as typeof agent.runSession);
    const plan = {
      outcome: "Customers can pay by card.",
      requirements: [],
      authorDesign: [],
      constraints: ["Refunds are out of scope."],
      slices: [],
      nonProductionFiles: [],
      crossSliceNotes: [],
      userSupplied: false,
    } satisfies ReviewPlan;
    const profile = { model: agent.HAIKU_MODEL };

    const result = await dedupeFindings([finding("a"), finding("b"), finding("c")], { plan, profile });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.name).toBe(DEDUPE_SESSION);
    expect(call.systemPrompt).toContain("# Dedupe and group");
    expect(call.prompt).toContain("Refunds are out of scope.");
    expect(call.prompt).toContain("Findings as JSON:");
    expect(call.prompt).toContain('"id": "c"');
    expect(call.effort).toBe("medium");
    expect(call.limits).toEqual({ maxTurns: 5, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 });
    expect(call.profile).toBe(profile);
    expect(result.error).toBeUndefined();
    expect(result.groups.map((group) => group.sourceFindingIds)).toEqual([["a", "b"], ["c"]]);
  });

  test("leaves findings ungrouped and reports the error when the session fails", async () => {
    spy = spyOn(agent, "runSession").mockImplementation((async () => {
      throw new Error("budget exceeded");
    }) as unknown as typeof agent.runSession);
    const findings = [finding("a"), finding("b")];
    expect(await dedupeFindings(findings)).toEqual({ groups: ungroupedCandidates(findings), error: "budget exceeded" });
  });
});
