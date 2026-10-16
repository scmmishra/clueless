import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { CompiledFindingsSchema, type CompiledFindings, type Finding } from "../schema.ts";
import type { ReviewerResult } from "./reviewers.ts";

const COMPILE_LIMITS: SessionLimits = { maxTurns: 5, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

const SYSTEM_PROMPT = `You compile findings from several independent code reviewers.
Group findings that challenge the same decision. Keep every source finding id in exactly one group.
Do not merge findings that only look similar but challenge different decisions.
Keep distinct remedies separate. Record contradictions between reviewers instead of resolving them.
Repetition is not evidence of correctness. Several reviewers agreeing does not make a finding stronger.
Set priority by the size of the consequence for the codebase, not by how many reviewers raised it.
Write each summary as one plain sentence of at most 20 words that names the challenged decision.
For each group, merge the source findings into one decision, one consequence and one tradeoff.
Write evidence as a list with one bullet per distinct fact. Drop facts that repeat another bullet.
Keep file and line references inside evidence when they support the point.`;

export type CompileResult = {
  compiled: CompiledFindings;
  // Set when the compile session failed and findings were left ungrouped.
  error?: string;
};

export function collectFindings(results: readonly ReviewerResult[]): Finding[] {
  return results.flatMap((result) => (result.status === "completed" ? result.findings : []));
}

function ungrouped(findings: readonly Finding[]): CompiledFindings {
  return {
    groups: findings.map((finding) => ({
      id: `group-${finding.id}`,
      priority: "medium",
      summary: finding.challengedDecision,
      sourceFindingIds: [finding.id],
      decision: finding.challengedDecision,
      evidence: [finding.evidence],
      consequence: finding.consequence,
      tradeoff: finding.tradeoff,
      remedies: [finding.alternative],
      contradictions: [],
    })),
  };
}

// Drops unknown ids and puts any finding the model left out into its own group.
function reconcile(compiled: CompiledFindings, findings: readonly Finding[]): CompiledFindings {
  const known = new Set(findings.map((finding) => finding.id));
  const seen = new Set<string>();
  const groups = compiled.groups.flatMap((group) => {
    const sourceFindingIds = group.sourceFindingIds.filter((id) => known.has(id) && !seen.has(id));
    sourceFindingIds.forEach((id) => seen.add(id));
    return sourceFindingIds.length > 0 ? [{ ...group, sourceFindingIds }] : [];
  });
  const missing = findings.filter((finding) => !seen.has(finding.id));
  return {
    groups: [...groups, ...ungrouped(missing).groups].sort(
      (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority],
    ),
  };
}

export async function compileFindings(
  results: readonly ReviewerResult[],
  profile?: SessionProfile,
): Promise<CompileResult> {
  const findings = collectFindings(results);
  if (findings.length <= 1) return { compiled: ungrouped(findings) };

  try {
    const { output } = await runSession({
      name: "compile",
      systemPrompt: SYSTEM_PROMPT,
      prompt: `Findings as JSON:\n${JSON.stringify(findings, null, 2)}`,
      schema: CompiledFindingsSchema,
      effort: "high",
      limits: COMPILE_LIMITS,
      profile,
    });
    return { compiled: reconcile(output, findings) };
  } catch (error) {
    return {
      compiled: ungrouped(findings),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
