import { describe, expect, test } from "bun:test";
import { buildLocationIndex, validItems } from "../src/pipeline/synthesis.ts";
import { loadSynthesisPrompt } from "../src/prompts.ts";
import type { CompiledGroup, Finding, SynthesisItem } from "../src/schema.ts";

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
