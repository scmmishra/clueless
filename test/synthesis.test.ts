import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as agent from "../src/agent.ts";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import { buildLocationIndex, SYNTHESIS_SESSION, synthesize, validItems } from "../src/pipeline/synthesis.ts";
import { loadSynthesisPrompt } from "../src/prompts.ts";
import type { CompiledGroup, Finding, IntentBrief, ReviewPlan, SynthesisItem } from "../src/schema.ts";

function finding(id: string, file: string): Finding {
  return {
    id,
    reviewerId: "design",
    level: "code",
    file,
    lines: { start: 1, end: 2 },
    challengedDecision: "A decision.",
    evidence: "Some evidence.",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "A cost.",
    alternative: "Another way.",
    tradeoff: "A tradeoff.",
  };
}

function group(id: string, sourceFindingIds: string[]): CompiledGroup {
  return {
    id,
    level: "code",
    priority: "medium",
    summary: "A summary.",
    sourceFindingIds,
    decision: "A decision.",
    evidence: ["Some evidence."],
    consequence: "A cost.",
    tradeoff: "A tradeoff.",
    remedies: ["Another way."],
    contradictions: [],
  };
}

function item(kind: SynthesisItem["kind"], groups: number[]): SynthesisItem {
  const cause = kind === "cause" ? { level: "structure" as const, counterfactual: "Groups would go." } : {};
  return { kind, title: "A cause.", groups, evidence: "Code.", direction: "Change it.", wouldBeWrongIf: "It is not.", ...cause };
}

describe("synthesis", () => {
  test("the location index lists each group's files and the files several groups cite", () => {
    const findings = [finding("a", "app/run.rb"), finding("b", "app/run.rb"), finding("c", "app/job.rb")];
    const index = buildLocationIndex([group("G1", ["a"]), group("G2", ["b", "c"]), group("G3", ["c"])], findings);
    expect(index).toContain("- Group 2: app/run.rb, app/job.rb");
    expect(index).toContain("- app/run.rb: groups 1, 2");
    expect(index).toContain("- app/job.rb: groups 2, 3");
  });

  test("keeps causes with two or more known groups and tensions with exactly two", () => {
    const items = [
      item("cause", [1, 2]),
      item("cause", [3]),
      item("cause", [1, 9]),
      item("tension", [1, 2, 3]),
      item("cause", [2, 2]),
      item("tension", [2, 3]),
    ];
    expect(validItems(items, 3).map((kept) => [kept.kind, kept.groups])).toEqual([
      ["cause", [1, 2]],
      ["tension", [2, 3]],
    ]);
  });

  test("drops a cause that does not say which groups would go", () => {
    const { counterfactual, ...withoutCounterfactual } = item("cause", [1, 2]);
    expect(counterfactual).toBeDefined();
    expect(validItems([withoutCounterfactual], 2)).toEqual([]);
  });

  test("reports at most three items", () => {
    expect(validItems([1, 2, 3, 4].map(() => item("cause", [1, 2])), 2)).toHaveLength(3);
  });

  test("the synthesis prompt is bundled", () => {
    expect(loadSynthesisPrompt()).toContain("# Synthesis");
  });
});

describe("synthesize", () => {
  let spy: ReturnType<typeof spyOn<typeof agent, "runSession">> | undefined;
  afterEach(() => spy?.mockRestore());

  const prepared = { snapshot: { dir: "/snapshot" } } as unknown as PreparedReview;
  const findings = [finding("a", "app/run.rb"), finding("b", "app/run.rb"), finding("c", "app/job.rb")];
  const groups = [group("G1", ["a"]), group("G2", ["b"]), group("G3", ["c"])];

  function captureSessions() {
    const calls: agent.SessionInput<never>[] = [];
    spy = spyOn(agent, "runSession").mockImplementation((async (input: agent.SessionInput<never>) => {
      calls.push(input);
      return { output: { items: [item("cause", [1, 2])] }, costUsd: 0, durationMs: 0 };
    }) as unknown as typeof agent.runSession);
    return calls;
  }

  test("describes the plan when it has one, without an intent brief", async () => {
    const calls = captureSessions();
    const plan = {
      outcome: "Jobs retry after a timeout.",
      requirements: [],
      authorDesign: [],
      constraints: ["Retries stay under five."],
      slices: [],
      nonProductionFiles: [],
      crossSliceNotes: [],
      userSupplied: false,
    } satisfies ReviewPlan;

    const result = await synthesize({ prepared, plan, groups, findings });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.name).toBe(SYNTHESIS_SESSION);
    expect(call.prompt).toContain("Review plan, inferred from the branch.");
    expect(call.prompt).toContain("Retries stay under five.");
    expect(call.prompt).not.toContain("intent brief");
    expect(call.limits).toEqual({ maxTurns: 25, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 });
    expect(result).toEqual({ items: [item("cause", [1, 2])] });
  });

  test("describes the intent brief and scales turns by its reach when there is no plan", async () => {
    const calls = captureSessions();
    const intent: IntentBrief = {
      outcome: "Jobs retry after a timeout.",
      requirements: [],
      authorDesign: [],
      otherGoals: [],
      assumptions: [],
      reach: { level: "system", reason: "Touches the scheduler." },
      userSupplied: false,
    };

    await synthesize({ prepared, intent, groups, findings });

    expect(calls[0]!.prompt).toContain("Intent brief, inferred from the branch.");
    expect(calls[0]!.limits).toEqual({ maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 });
  });
});
