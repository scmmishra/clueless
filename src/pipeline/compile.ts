import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadWritingRules } from "../prompts.ts";
import {
  CompiledFindingsSchema,
  type CompiledFindings,
  type Finding,
  type IntentBrief,
  type Level,
} from "../schema.ts";
import type { z } from "zod";
import { describeIntent } from "./context.ts";
import type { ReviewerResult } from "./reviewers.ts";

export const COMPILE_SESSION = "compile";
const COMPILE_LIMITS: SessionLimits = { maxTurns: 5, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const;
const LEVEL_ORDER: Record<Level, number> = { problem: 0, approach: 1, code: 2 };

const SYSTEM_PROMPT = `You compile findings from several independent code reviewers.
Group findings that challenge the same decision. Keep every source finding id in exactly one group.
Do not merge findings that only look similar but challenge different decisions.
Keep distinct remedies separate. Record contradictions between reviewers instead of resolving them.
Several reviewers raising the same decision is a confidence signal, not proof.
You also get the intent brief. Use it to judge how much a consequence matters to what the change is meant to do.
A finding about work the author says was left out on purpose is low. Keep it at medium when the consequence is lost data or lost money.
Set priority by who feels the consequence, how widely, and how often its trigger occurs.
High means users or production feel it broadly. Examples are delays for other features or other accounts, wrong data reaching users, a stated requirement that fails, and lost money.
Medium means a contained problem. Examples are an error report for an expected event, an internal inconsistency, a link or field that nothing reads yet, and design that makes a likely later change costly.
Low means a small cost to readers or maintainers.
A clear error path is not high on that basis alone.
Judge how often from the trigger the findings describe.
A trigger is common when normal use reaches it. Production load is normal use, so a risk that needs load to show is not rare.
A trigger is rare when it needs unusual timing, an unusual setting, or an action few users take.
Lower a group by one level when its trigger is rare. Do not lower it below medium when the consequence is lost data or lost money.
Findings about design or maintenance cost have no trigger. Judge them by how much harder they make a likely later change.
A design finding with no clear cost to a later change is usually low.
When unsure between two levels, compare how many users or accounts the consequence reaches.
When two groups have a similar consequence, give the one more reviewers raised the higher priority.
A group whose findings all have basis judgement gets a lower priority than a grounded group with a similar consequence.
Write each summary as one plain sentence of at most 20 words that names the challenged decision.
For each group, merge the source findings into one decision, one consequence and one tradeoff.
Write evidence as a list with one bullet per distinct fact. Drop facts that repeat another bullet.
Keep file and line references inside evidence when they support the point.
Findings that name the same cause usually challenge the same decision. Group them and write the shared cause in cause.
Exception: if one finding names a consequence different in kind from the others on the same decision, keep it in its own group.`;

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
      level: finding.level,
      priority: "medium",
      summary: finding.challengedDecision,
      ...(finding.cause ? { cause: finding.cause } : {}),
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

// A group takes the highest level among its sources.
function highestLevel(sources: readonly Finding[]): Level {
  return sources.reduce<Level>((best, finding) => (LEVEL_ORDER[finding.level] < LEVEL_ORDER[best] ? finding.level : best), "code");
}

// Drops unknown ids, puts any finding the model left out into its own group, and sorts by priority then level.
// Priority comes first so a high-priority defect at code level is not listed below medium approach findings.
function reconcile(compiled: z.infer<typeof CompiledFindingsSchema>, findings: readonly Finding[]): CompiledFindings {
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  const seen = new Set<string>();
  const groups = compiled.groups.flatMap((group) => {
    const sourceFindingIds = group.sourceFindingIds.filter((id) => byId.has(id) && !seen.has(id));
    sourceFindingIds.forEach((id) => seen.add(id));
    const sources = sourceFindingIds.flatMap((id) => byId.get(id) ?? []);
    return sources.length > 0 ? [{ ...group, sourceFindingIds, level: highestLevel(sources) }] : [];
  });
  const missing = findings.filter((finding) => !seen.has(finding.id));
  return {
    groups: [...groups, ...ungrouped(missing).groups].sort(
      (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level],
    ),
  };
}

export type CompileOptions = {
  intent?: IntentBrief;
  profile?: SessionProfile;
};

export async function compileFindings(
  results: readonly ReviewerResult[],
  options: CompileOptions = {},
): Promise<CompileResult> {
  const findings = collectFindings(results);
  if (findings.length <= 1) return { compiled: ungrouped(findings) };

  try {
    const { output } = await runSession({
      name: COMPILE_SESSION,
      systemPrompt: `${SYSTEM_PROMPT}\n\n${loadWritingRules()}`,
      prompt: [describeIntent(options.intent), "", "Findings as JSON:", JSON.stringify(findings, null, 2)].join("\n"),
      schema: CompiledFindingsSchema,
      effort: "medium",
      limits: COMPILE_LIMITS,
      profile: options.profile,
    });
    return { compiled: reconcile(output, findings) };
  } catch (error) {
    return {
      compiled: ungrouped(findings),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
