import { describe, expect, test } from "bun:test";
import { reconcile } from "../src/pipeline/compile.ts";
import type { Finding } from "../src/schema.ts";

function finding(id: string): Finding {
  return {
    id,
    reviewerId: "design",
    level: "code",
    file: "src/cache.ts",
    lines: { start: 1, end: 2 },
    challengedDecision: "Adds a custom cache.",
    evidence: "src/cache.ts:1-2 reimplements eviction.",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "Two caches to maintain.",
    alternative: "Reuse the existing cache.",
    tradeoff: "No TTL support.",
  };
}

function group(id: string, sourceFindingIds: string[], intentional?: number) {
  return {
    id,
    priority: "medium" as const,
    summary: `Group ${id}.`,
    sourceFindingIds,
    decision: "A decision.",
    evidence: ["Evidence."],
    consequence: "A cost.",
    tradeoff: "A tradeoff.",
    remedies: ["A remedy."],
    contradictions: [],
    ...(intentional === undefined ? {} : { intentional }),
  };
}

const earlier = { runName: "brave-otter-k7m", summary: "Adds a second cache.", decision: "Adds a custom cache." };

describe("reconcile", () => {
  test("sets aside a group that matches an earlier intentional decision", () => {
    const result = reconcile({ groups: [group("G1", ["a"], 1), group("G2", ["b"])] }, [finding("a"), finding("b")], [earlier]);
    expect(result.compiled.groups.map((kept) => kept.id)).toEqual(["G2"]);
    expect(result.setAside).toHaveLength(1);
    expect(result.setAside?.[0]?.earlier).toEqual(earlier);
    expect(result.setAside?.[0]?.group).not.toHaveProperty("intentional");
  });

  test("keeps a group whose match number names no earlier decision", () => {
    const result = reconcile({ groups: [group("G1", ["a"], 2)] }, [finding("a")], [earlier]);
    expect(result.compiled.groups.map((kept) => kept.id)).toEqual(["G1"]);
    expect(result.compiled.groups[0]).not.toHaveProperty("intentional");
    expect(result.setAside).toBeUndefined();
  });

  test("gives a finding the model left out its own group", () => {
    const result = reconcile({ groups: [group("G1", ["a"])] }, [finding("a"), finding("b")]);
    expect(result.compiled.groups.map((kept) => kept.sourceFindingIds)).toEqual([["a"], ["b"]]);
  });
});
