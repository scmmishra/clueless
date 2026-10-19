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
  // Set by reviewers that may report findings resting on design quality alone.
  basis: z.enum(["grounded", "judgement"]).optional(),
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

export const CompiledFindingsSchema = z.object({
  groups: z.array(CompiledGroupSchema),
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

export const IntentBriefSchema = z.object({
  outcome: z.string().min(1),
  requirements: z.array(z.object({ text: z.string().min(1), source: z.enum(["stated", "inferred"]) })),
  authorDesign: z.array(z.string().min(1)),
  otherGoals: z.array(z.string().min(1)),
  // How far reviewers look beyond the diff. The intent step decides it, not the user.
  reach: z.object({ level: z.enum(["fix", "extension", "system"]), reason: z.string().min(1) }),
  assumptions: z.array(z.string().min(1)),
});

export type LineRange = z.infer<typeof LineRangeSchema>;
export type ReviewerFinding = z.infer<typeof ReviewerFindingSchema>;
export type Priority = z.infer<typeof PrioritySchema>;
// The pull request an intent brief's description came from.
export type PullRequestRef = { number: number; url: string; headCommit: string };
// Set by Clueless: userSupplied when the author described the change, pullRequest when that description is the PR's,
// reusedFromRun when the brief was copied from an earlier run's intent session.
// reach is missing only when the intent session failed and the brief is the author's description as is.
export type IntentBrief = Omit<z.infer<typeof IntentBriefSchema>, "reach"> & {
  reach?: z.infer<typeof IntentBriefSchema>["reach"];
  userSupplied: boolean;
  pullRequest?: PullRequestRef;
  reusedFromRun?: string;
};
export type Finding = z.infer<typeof FindingSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
export type Level = z.infer<typeof LevelSchema>;
// Clueless derives a group's level from its source findings, so Compile does not write it.
export type CompiledGroup = z.infer<typeof CompiledGroupSchema> & { level: Level };
export type CompiledFindings = { groups: CompiledGroup[] };
export type SynthesisItem = z.infer<typeof SynthesisItemSchema>;
