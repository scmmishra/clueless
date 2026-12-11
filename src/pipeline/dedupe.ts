import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadDedupePrompt, loadWritingRules } from "../prompts.ts";
import { DedupeOutputSchema, highestLevel, type CandidateGroup, type DedupeOutput, type Finding, type ReviewPlan } from "../schema.ts";
import { describePlan } from "./context.ts";

export const DEDUPE_SESSION = "dedupe";
const DEDUPE_LIMITS: SessionLimits = { maxTurns: 5, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };

export type DedupeResult = {
  groups: CandidateGroup[];
  // Set when the dedupe session failed and findings were left ungrouped.
  error?: string;
};

export type DedupeOptions = {
  plan?: ReviewPlan;
  profile?: SessionProfile;
};

export function ungroupedCandidates(findings: readonly Finding[]): CandidateGroup[] {
  return findings.map((finding) => ({
    id: `group-${finding.id}`,
    level: finding.level,
    summary: finding.challengedDecision,
    ...(finding.cause ? { cause: finding.cause } : {}),
    sourceFindingIds: [finding.id],
    decision: finding.challengedDecision,
    evidence: [finding.evidence],
    consequence: finding.consequence,
    tradeoff: finding.tradeoff,
    remedies: [finding.alternative],
    contradictions: [],
  }));
}

// The model may invent ids, repeat a finding in two groups, or leave findings out. Every finding must reach the
// verifier, so Clueless repairs the grouping instead of trusting it.
export function reconcileCandidates(output: DedupeOutput, findings: readonly Finding[]): CandidateGroup[] {
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  const seen = new Set<string>();
  const groups = output.groups.flatMap((group) => {
    const sourceFindingIds = [...new Set(group.sourceFindingIds)].filter((id) => byId.has(id) && !seen.has(id));
    sourceFindingIds.forEach((id) => seen.add(id));
    const sources = sourceFindingIds.flatMap((id) => byId.get(id) ?? []);
    return sources.length > 0 ? [{ ...group, sourceFindingIds, level: highestLevel(sources) }] : [];
  });
  const missing = findings.filter((finding) => !seen.has(finding.id));
  // Verdicts name candidates by id, so two candidates must not share one.
  const used = new Set<string>();
  return [...groups, ...ungroupedCandidates(missing)].map((group) => {
    let id = group.id;
    for (let n = 2; used.has(id); n++) id = `${group.id}-${n}`;
    used.add(id);
    return id === group.id ? group : { ...group, id };
  });
}

export async function dedupeFindings(findings: readonly Finding[], options: DedupeOptions = {}): Promise<DedupeResult> {
  if (findings.length <= 1) return { groups: ungroupedCandidates(findings) };

  try {
    const { output } = await runSession({
      name: DEDUPE_SESSION,
      systemPrompt: `${loadDedupePrompt().trimEnd()}\n\n${loadWritingRules()}`,
      prompt: [describePlan(options.plan), "", "Findings as JSON:", JSON.stringify(findings, null, 2)].join("\n"),
      schema: DedupeOutputSchema,
      effort: "medium",
      limits: DEDUPE_LIMITS,
      profile: options.profile,
    });
    return { groups: reconcileCandidates(output, findings) };
  } catch (error) {
    return { groups: ungroupedCandidates(findings), error: error instanceof Error ? error.message : String(error) };
  }
}
