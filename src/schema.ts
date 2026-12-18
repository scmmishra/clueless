import { z } from "zod";

// Draft: the finding contract will change as reviewer prompts are written.

export const LineRangeSchema = z
  .object({
    start: z.number().int().positive(),
    end: z.number().int().positive(),
  })
  .refine((range) => range.end >= range.start, {
    message: "end must be greater than or equal to start",
  });

export const LevelSchema = z.enum(["problem", "approach", "code"]);

export const FindingSchema = z.object({
  id: z.string().min(1),
  reviewerId: z.string().min(1),
  level: LevelSchema,
  file: z.string().min(1),
  lines: LineRangeSchema,
  challengedDecision: z.string().min(1),
  cause: z.string().min(1).optional(),
  evidence: z.string().min(1),
  checked: z.array(z.string().min(1)),
  assumptions: z.array(z.string().min(1)),
  preExisting: z.boolean(),
  consequence: z.string().min(1),
  alternative: z.string().min(1),
  tradeoff: z.string().min(1),
  // Set by Clueless when the cited range does not exist in the snapshot.
  locationNote: z.string().min(1).optional(),
});

// What a reviewer session returns. Clueless assigns id, reviewerId and locationNote afterwards.
export const ReviewerFindingSchema = FindingSchema.omit({ id: true, reviewerId: true, locationNote: true });

export const ReviewerOutputSchema = z.object({
  findings: z.array(ReviewerFindingSchema),
});

export const PrioritySchema = z.enum(["high", "medium", "low"]);

export const CompiledGroupSchema = z.object({
  id: z.string().min(1),
  priority: PrioritySchema,
  summary: z.string().min(1),
  cause: z.string().min(1).optional(),
  sourceFindingIds: z.array(z.string().min(1)).min(1),
  // Merged from the source findings, so the report states each point once.
  decision: z.string().min(1),
  evidence: z.array(z.string().min(1)).min(1),
  consequence: z.string().min(1),
  tradeoff: z.string().min(1),
  remedies: z.array(z.string().min(1)),
  contradictions: z.array(z.string().min(1)),
});

// A cause or tension that connects several compiled groups. Groups are the numbers the report shows.
export const SynthesisItemSchema = z.object({
  kind: z.enum(["cause", "tension"]),
  title: z.string().min(1),
  level: z.enum(["decision", "assumption", "structure", "transition", "fit"]).optional(),
  groups: z.array(z.number().int().positive()),
  counterfactual: z.string().min(1).optional(),
  // What part of each cited group the fix leaves behind, since a group is often only partly a symptom.
  remains: z.string().min(1).optional(),
  evidence: z.string().min(1),
  direction: z.string().min(1),
  wouldBeWrongIf: z.string().min(1),
});

export const SynthesisOutputSchema = z.object({
  items: z.array(SynthesisItemSchema),
});

export const ConditionalLensSchema = z.enum(["security", "concurrency"]);
export type ConditionalLensId = z.infer<typeof ConditionalLensSchema>;

export const SecurityFocusSchema = z.enum([
  "auth-session",
  "access-control",
  "input-sinks",
  "crypto-webhooks",
  "files-paths",
  "data-leakage",
  "config-boundaries",
]);
export type SecurityFocusId = z.infer<typeof SecurityFocusSchema>;

// v2: one cohesive group of changed production files that the per-slice reviewers read together.
export const SliceSchema = z.object({
  // A slug. Clueless sanitizes it again, because it becomes a file name.
  id: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  // Tests, docs and other files that help reviewers read this slice.
  contextFiles: z.array(z.string().min(1)),
  // Specialist lenses the plan stage activates for this slice.
  extraLenses: z.array(ConditionalLensSchema).optional(),
  // Additive ASVS-mapped focus packs appended to the security lens for this slice.
  securityFocus: z.array(SecurityFocusSchema).optional(),
});

// What the plan session returns. reconcilePlan makes sure every changed file is covered.
export const ReviewPlanModelSchema = z.object({
  outcome: z.string().min(1),
  requirements: z.array(z.object({ text: z.string().min(1), source: z.enum(["stated", "inferred"]) })),
  authorDesign: z.array(z.string().min(1)),
  // Repo rules, PR limits, deliberate deferrals and stacked-PR context. Reviewers and verifiers respect them.
  constraints: z.array(z.string().min(1)),
  slices: z.array(SliceSchema),
  nonProductionFiles: z.array(z.string().min(1)),
  crossSliceNotes: z.array(z.string().min(1)),
});

// What dedupe returns. The verifier sets priority, so a candidate has none.
export const CandidateGroupSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  cause: z.string().min(1).optional(),
  sourceFindingIds: z.array(z.string().min(1)).min(1),
  decision: z.string().min(1),
  evidence: z.array(z.string().min(1)).min(1),
  consequence: z.string().min(1),
  tradeoff: z.string().min(1),
  remedies: z.array(z.string().min(1)),
  contradictions: z.array(z.string().min(1)),
});

export const DedupeOutputSchema = z.object({
  groups: z.array(CandidateGroupSchema),
});

export const DropReasonSchema = z.enum(["disproven", "intentional", "rare_or_guarded", "low_impact_nit", "speculative"]);

// The optional text fields replace the candidate's own when the verifier narrows it to what it confirmed.
// The prompt asks for dropReason on a drop and priority on a keep, but the schema does not require them. The JSON Schema
// the model sees cannot express that rule, so a check here would only fail the whole batch after the session ends.
// applyVerdicts defaults a missing priority instead.
export const VerifierItemSchema = z
  .object({
    candidateId: z.string().min(1),
    verdict: z.enum(["keep", "drop"]),
    dropReason: DropReasonSchema.optional(),
    verificationNote: z.string().min(1),
    priority: PrioritySchema.optional(),
    summary: z.string().min(1).optional(),
    decision: z.string().min(1).optional(),
    cause: z.string().min(1).optional(),
    evidence: z.array(z.string().min(1)).min(1).optional(),
    consequence: z.string().min(1).optional(),
    tradeoff: z.string().min(1).optional(),
    remedies: z.array(z.string().min(1)).optional(),
  });

export const VerifierOutputSchema = z.object({
  verdicts: z.array(VerifierItemSchema),
});

export type LineRange = z.infer<typeof LineRangeSchema>;
export type ReviewerFinding = z.infer<typeof ReviewerFindingSchema>;
export type Priority = z.infer<typeof PrioritySchema>;
// The pull request the author's description came from.
export type PullRequestRef = { number: number; url: string; headCommit: string };
export type Finding = z.infer<typeof FindingSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
export type Level = z.infer<typeof LevelSchema>;
// Clueless derives a group's level from its source findings, so no session writes it.
export type CompiledGroup = z.infer<typeof CompiledGroupSchema> & { level: Level };
export type SynthesisItem = z.infer<typeof SynthesisItemSchema>;
export type Slice = z.infer<typeof SliceSchema>;
export type ReviewPlanModel = z.infer<typeof ReviewPlanModelSchema>;
// Set by Clueless: userSupplied when the author described the change, pullRequest when that description is the PR's,
// reusedFromRun when the plan was copied from an earlier run's plan session.
export type ReviewPlan = ReviewPlanModel & { userSupplied: boolean; pullRequest?: PullRequestRef; reusedFromRun?: string };
export type DedupeOutput = z.infer<typeof DedupeOutputSchema>;
// Clueless derives a candidate's level from its source findings.
export type CandidateGroup = z.infer<typeof CandidateGroupSchema> & { level: Level };
export type DropReason = z.infer<typeof DropReasonSchema>;
export type VerifierItem = z.infer<typeof VerifierItemSchema>;
export type VerifierOutput = z.infer<typeof VerifierOutputSchema>;
// shown is false when the verifier dropped the group or the report filters its priority out.
// unverified: no verifier judged the group, because its session failed or returned no verdict for it. It is shown, since
// nothing disproved it.
export type VerifiedGroup = CompiledGroup & {
  verdict: "keep" | "drop" | "unverified";
  dropReason?: DropReason;
  verificationNote: string;
  shown: boolean;
};

// Sort keys. A lower number sorts first.
export const PRIORITY_ORDER: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
export const LEVEL_ORDER: Record<Level, number> = { problem: 0, approach: 1, code: 2 };

// A group takes the highest level among its sources.
export function highestLevel(sources: readonly Finding[]): Level {
  return sources.reduce<Level>((best, finding) => (LEVEL_ORDER[finding.level] < LEVEL_ORDER[best] ? finding.level : best), "code");
}
