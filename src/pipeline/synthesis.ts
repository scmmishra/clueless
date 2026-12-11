import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { loadSynthesisPrompt, loadWritingRules } from "../prompts.ts";
import {
  SynthesisOutputSchema,
  type CompiledGroup,
  type Finding,
  type IntentBrief,
  type ReviewPlan,
  type SynthesisItem,
} from "../schema.ts";
import { describeIntent, describePlan } from "./context.ts";
import type { PreparedReview } from "./prepare.ts";

type Reach = NonNullable<IntentBrief["reach"]>["level"];

export const SYNTHESIS_SESSION = "synthesis";
// Following the code outward from the hotspots needs more turns on a larger change.
const SYNTHESIS_TURNS: Record<Reach, number> = { fix: 12, extension: 20, system: 30 };
// A plan has no reach, so it gets one budget between extension and system.
const PLAN_SYNTHESIS_TURNS = 25;

function synthesisLimits(input: SynthesisInput): SessionLimits {
  const maxTurns = input.plan ? PLAN_SYNTHESIS_TURNS : SYNTHESIS_TURNS[input.intent?.reach?.level ?? "extension"];
  return { maxTurns, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 };
}
// With fewer groups there is nothing to connect.
export const MIN_SYNTHESIS_GROUPS = 3;
const MAX_ITEMS = 3;

export type SynthesisResult = {
  items: SynthesisItem[];
  // Set when the session failed. The report then has no structure section.
  error?: string;
};

export type SynthesisInput = {
  prepared: PreparedReview;
  // A v2 run passes the plan. When it is set, the intent is not used.
  plan?: ReviewPlan;
  intent?: IntentBrief;
  // In report order. Group n in the prompt is groups[n - 1].
  groups: readonly CompiledGroup[];
  findings: readonly Finding[];
  profile?: SessionProfile;
};

// The files each group cites, and the files several groups cite. Built in code so the model judges real meeting points
// instead of inventing them from similar wording.
export function buildLocationIndex(groups: readonly CompiledGroup[], findings: readonly Finding[]): string {
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  const groupsByFile = new Map<string, Set<number>>();
  const perGroup = groups.map((group, index) => {
    const files = [...new Set(group.sourceFindingIds.flatMap((id) => byId.get(id)?.file ?? []))];
    for (const file of files) groupsByFile.set(file, (groupsByFile.get(file) ?? new Set()).add(index + 1));
    return `- Group ${index + 1}: ${files.join(", ") || "no file"}`;
  });
  const shared = [...groupsByFile]
    .filter(([, numbers]) => numbers.size > 1)
    .sort((a, b) => b[1].size - a[1].size)
    .map(([file, numbers]) => `- ${file}: groups ${[...numbers].join(", ")}`);
  return ["Files each group cites:", ...perGroup, "", "Files several groups cite:", ...(shared.length > 0 ? shared : ["- None"])].join(
    "\n",
  );
}

function describeGroups(groups: readonly CompiledGroup[], findings: readonly Finding[]): string {
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  return JSON.stringify(
    groups.map((group, index) => ({
      group: index + 1,
      priority: group.priority,
      level: group.level,
      summary: group.summary,
      decision: group.decision,
      ...(group.cause ? { cause: group.cause } : {}),
      consequence: group.consequence,
      remedies: group.remedies,
      sources: group.sourceFindingIds.flatMap((id) => {
        const finding = byId.get(id);
        return finding
          ? [{ reviewer: finding.reviewerId, file: finding.file, lines: finding.lines, evidence: finding.evidence }]
          : [];
      }),
    })),
    null,
    2,
  );
}

// Drops items that cite unknown groups or too few of them, and causes that do not say which groups would go, so the
// report only shows connections the groups support.
export function validItems(items: readonly SynthesisItem[], groupCount: number): SynthesisItem[] {
  return items
    .map((item) => ({ ...item, groups: [...new Set(item.groups)] }))
    .filter((item) => item.groups.every((number) => number >= 1 && number <= groupCount))
    .filter((item) => (item.kind === "tension" ? item.groups.length === 2 : item.groups.length >= 2))
    .filter((item) => item.kind === "tension" || Boolean(item.counterfactual && item.level))
    .slice(0, MAX_ITEMS);
}

export async function synthesize(input: SynthesisInput): Promise<SynthesisResult> {
  const { groups, findings } = input;
  try {
    const { output } = await runSession({
      name: SYNTHESIS_SESSION,
      systemPrompt: `${loadSynthesisPrompt().trimEnd()}\n\n${loadWritingRules()}`,
      prompt: [
        input.plan ? describePlan(input.plan) : describeIntent(input.intent),
        "",
        buildLocationIndex(groups, findings),
        "",
        "Groups as JSON:",
        describeGroups(groups, findings),
      ].join("\n"),
      schema: SynthesisOutputSchema,
      effort: "medium",
      limits: synthesisLimits(input),
      profile: input.profile,
      readableDir: input.prepared.snapshot.dir,
    });
    return { items: validItems(output.items, groups.length) };
  } catch (error) {
    return { items: [], error: error instanceof Error ? error.message : String(error) };
  }
}
