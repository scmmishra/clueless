import { describe, expect, test } from "bun:test";
import { FindingSchema } from "../src/schema.ts";

const validFinding = {
  id: "f-1",
  reviewerId: "c4-reuse",
  level: "code",
  file: "src/cache.ts",
  lines: { start: 10, end: 42 },
  challengedDecision: "Adds a custom LRU cache.",
  evidence: "src/cache.ts:10-42 reimplements eviction.",
  checked: ["grep for LRU"],
  assumptions: [],
  preExisting: false,
  consequence: "Two cache implementations to maintain.",
  alternative: "Reuse the existing cache in src/util/cache.ts.",
  tradeoff: "The existing cache has no TTL support.",
};

describe("FindingSchema", () => {
  test("accepts a complete finding", () => {
    expect(FindingSchema.safeParse(validFinding).success).toBe(true);
  });

  test("rejects a missing field", () => {
    const { tradeoff: _tradeoff, ...withoutTradeoff } = validFinding;
    expect(FindingSchema.safeParse(withoutTradeoff).success).toBe(false);
  });

  test("rejects a line range that ends before it starts", () => {
    const finding = { ...validFinding, lines: { start: 42, end: 10 } };
    expect(FindingSchema.safeParse(finding).success).toBe(false);
  });
});
