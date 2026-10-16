import type { CompiledFindings, Finding } from "../schema.ts";
import type { ReviewerResult } from "./reviewers.ts";

export function collectFindings(results: readonly ReviewerResult[]): Finding[] {
  return results.flatMap((result) => (result.status === "completed" ? result.findings : []));
}

// Stub: puts each finding in its own group. Does not start an Agent SDK session.
export async function compileFindings(results: readonly ReviewerResult[]): Promise<CompiledFindings> {
  return {
    groups: collectFindings(results).map((finding) => ({
      id: `group-${finding.id}`,
      summary: finding.challengedDecision,
      sourceFindingIds: [finding.id],
      remedies: [finding.alternative],
      contradictions: [],
    })),
  };
}
