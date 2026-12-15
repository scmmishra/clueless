import { describe, expect, test } from "bun:test";
import {
  AssumedSafeEntrySchema,
  CandidateGroupSchema,
  DedupeOutputSchema,
  DropReasonSchema,
  FindingSchema,
  LedgerReviewerOutputSchema,
  ReviewerOutputSchema,
  ReviewPlanModelSchema,
  SliceSchema,
  VerifierItemSchema,
  VerifierOutputSchema,
} from "../src/schema.ts";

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

describe("AssumedSafeEntrySchema and reviewer output schemas", () => {
  const entry = {
    area: "concurrency",
    location: "src/cache.ts:10-20",
    claim: "Two writes cannot corrupt the index.",
    whyAssumedSafe: "Writes acquire the table lock first.",
    wouldBreakIf: "A caller writes outside the lock.",
  };

  test("accepts valid assumedSafe entries on LedgerReviewerOutputSchema and findings-only on ReviewerOutputSchema", () => {
    expect(AssumedSafeEntrySchema.safeParse(entry).success).toBe(true);
    expect(ReviewerOutputSchema.safeParse({ findings: [] }).success).toBe(true);
    expect(LedgerReviewerOutputSchema.safeParse({ findings: [], assumedSafe: [] }).success).toBe(true);
    expect(LedgerReviewerOutputSchema.safeParse({ findings: [], assumedSafe: [entry] }).success).toBe(true);
  });

  test("rejects an assumedSafe entry with a missing or empty field", () => {
    const { wouldBreakIf: _missing, ...withoutBreak } = entry;
    expect(AssumedSafeEntrySchema.safeParse(withoutBreak).success).toBe(false);
    expect(AssumedSafeEntrySchema.safeParse({ ...entry, claim: "" }).success).toBe(false);
    expect(LedgerReviewerOutputSchema.safeParse({ findings: [] }).success).toBe(false);
  });
});

describe("v2 schemas", () => {
  const slice = { id: "billing", name: "Billing", summary: "Charges cards.", files: ["src/billing.ts"], contextFiles: [] };
  const plan = {
    outcome: "Customers can pay by card.",
    requirements: [{ text: "A failed charge leaves the order unpaid.", source: "stated" }],
    authorDesign: ["Uses a new Charge model."],
    constraints: ["CLAUDE.md forbids foreign keys."],
    slices: [slice],
    nonProductionFiles: ["test/billing.test.ts"],
    crossSliceNotes: [],
  };
  const group = {
    id: "g1",
    summary: "A failed charge marks the order paid.",
    sourceFindingIds: ["f-1"],
    decision: "Marks the order paid before the charge returns.",
    evidence: ["src/billing.ts:12 sets paid first."],
    consequence: "Orders ship unpaid.",
    tradeoff: "Needs a second write.",
    remedies: ["Set paid after the charge succeeds."],
    contradictions: [],
  };

  test("SliceSchema needs at least one file", () => {
    expect(SliceSchema.safeParse(slice).success).toBe(true);
    expect(SliceSchema.safeParse({ ...slice, files: [] }).success).toBe(false);
    expect(SliceSchema.safeParse({ ...slice, id: "" }).success).toBe(false);
  });

  test("ReviewPlanModelSchema accepts a plan with no slices", () => {
    expect(ReviewPlanModelSchema.safeParse(plan).success).toBe(true);
    expect(ReviewPlanModelSchema.safeParse({ ...plan, slices: [] }).success).toBe(true);
    expect(ReviewPlanModelSchema.safeParse({ ...plan, constraints: undefined }).success).toBe(false);
    expect(ReviewPlanModelSchema.safeParse({ ...plan, requirements: [{ text: "x", source: "guessed" }] }).success).toBe(false);
  });

  test("CandidateGroupSchema has no priority and needs a source finding", () => {
    expect(CandidateGroupSchema.safeParse(group).success).toBe(true);
    expect("priority" in CandidateGroupSchema.shape).toBe(false);
    expect(CandidateGroupSchema.safeParse({ ...group, sourceFindingIds: [] }).success).toBe(false);
    expect(DedupeOutputSchema.safeParse({ groups: [group] }).success).toBe(true);
  });

  test("DropReasonSchema lists the five drop reasons", () => {
    expect(DropReasonSchema.options).toEqual(["disproven", "intentional", "rare_or_guarded", "low_impact_nit", "speculative"]);
  });

  // A missing reason or priority must not fail the batch, because that would throw away its other verdicts.
  test("VerifierItemSchema accepts a drop without a reason and a keep without a priority", () => {
    const base = { candidateId: "g1", verificationNote: "Read src/billing.ts:12." };
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "drop", dropReason: "disproven" }).success).toBe(true);
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "drop" }).success).toBe(true);
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "keep", priority: "high" }).success).toBe(true);
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "keep" }).success).toBe(true);
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "keep", priority: "medium", evidence: [] }).success).toBe(false);
    expect(VerifierItemSchema.safeParse({ ...base, verdict: "drop", dropReason: "boring" }).success).toBe(false);
    expect(VerifierOutputSchema.safeParse({ verdicts: [{ ...base, verdict: "keep", priority: "low" }] }).success).toBe(true);
  });
});
