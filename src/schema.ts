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

export const FindingSchema = z.object({
  id: z.string().min(1),
  reviewerId: z.string().min(1),
  file: z.string().min(1),
  lines: LineRangeSchema,
  challengedDecision: z.string().min(1),
  evidence: z.string().min(1),
  consequence: z.string().min(1),
  alternative: z.string().min(1),
  tradeoff: z.string().min(1),
});

export const ReviewerOutputSchema = z.object({
  findings: z.array(FindingSchema),
});

export const CompiledGroupSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  sourceFindingIds: z.array(z.string().min(1)).min(1),
  remedies: z.array(z.string().min(1)),
  contradictions: z.array(z.string().min(1)),
});

export const CompiledFindingsSchema = z.object({
  groups: z.array(CompiledGroupSchema),
});

export type LineRange = z.infer<typeof LineRangeSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
export type CompiledGroup = z.infer<typeof CompiledGroupSchema>;
export type CompiledFindings = z.infer<typeof CompiledFindingsSchema>;
