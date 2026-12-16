import { DEFAULT_PROFILE, providerForModel, runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { providerMetadata } from "../models.ts";
import { loadVerifyPrompt, loadWritingRules } from "../prompts.ts";
import {
  LEVEL_ORDER,
  PRIORITY_ORDER,
  VerifierOutputSchema,
  type CandidateGroup,
  type DropReason,
  type Finding,
  type VerifiedGroup,
  type VerifierItem,
} from "../schema.ts";
import type { PreparedReview } from "./prepare.ts";
import { GIT_TOOLS, gitHistoryServer } from "./sources.ts";

export const VERIFY_SESSION_PREFIX = "verify";
export const VERIFY_RECHECK_PREFIX = "verify-recheck";
// Drop reasons that rely on judgement rather than hard disproof, so a blind second verifier rechecks them.
export const RECHECK_DROP_REASONS: ReadonlySet<DropReason> = new Set(["speculative", "rare_or_guarded"]);
// Up to this many candidates, each gets its own verifier, so one hard candidate cannot crowd out another.
export const SINGLE_CANDIDATE_THRESHOLD = 30;
export const DEFAULT_VERIFY_BATCH_SIZE = 3;
export const DEFAULT_VERIFY_CONCURRENCY = 10;
const VERIFY_LIMITS: SessionLimits = { maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 15 * 60_000 };

export type VerifyBatch = { id: string; candidates: CandidateGroup[] };

// checked, kept, shown, hiddenLow and dropped count only groups a verifier judged. unverified counts the rest.
export type VerifyStats = {
  checked: number;
  kept: number;
  shown: number;
  // Kept, but hidden because the report leaves low priority out.
  hiddenLow: number;
  dropped: number;
  byReason: Partial<Record<DropReason, number>>;
  unverified: number;
};

export type VerifyResult = { groups: VerifiedGroup[]; stats: VerifyStats; errors: string[] };

export type VerifyOptions = {
  // The reviewers' system prompt. Verifiers reuse it so the API serves it from the cache.
  sharedPrompt: string;
  profile?: SessionProfile;
  // Defaults to DEFAULT_VERIFY_CONCURRENCY.
  concurrency?: number;
  // Shows kept low-priority groups. They are hidden by default.
  includeLow?: boolean;
  onBatchStart?: (batch: VerifyBatch) => void;
  // kept counts candidates without a drop verdict, so a failed batch keeps all of its candidates.
  onBatchEnd?: (batch: VerifyBatch, summary: { kept: number; verdicts: VerifierItem[]; error?: string }) => void;
  // Called immediately when a pass 1 drop queues a blind recheck batch.
  onRecheckQueued?: (batch: VerifyBatch) => void;
  // Replaces the verifier session. Tests use it.
  runBatch?: (batch: VerifyBatch) => Promise<VerifierItem[]>;
};

// Rechecks a dropped candidate in a fresh blind verifier if >=2 lenses independently raised it or pass 1 dropped it on
// a judgement call (speculative / rare_or_guarded).
export function shouldRecheckDrop(
  candidate: CandidateGroup,
  verdict: VerifierItem,
  findingsById: ReadonlyMap<string, Finding>,
): boolean {
  if (verdict.verdict !== "drop") return false;
  if (verdict.dropReason && RECHECK_DROP_REASONS.has(verdict.dropReason)) return true;
  const lenses = new Set(
    candidate.sourceFindingIds.flatMap((id) => {
      const finding = findingsById.get(id);
      return finding ? [finding.reviewerId] : [];
    }),
  );
  return lenses.size >= 2;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

// Candidates in the same file share one verifier, because it reads the same code for each. A candidate with no
// neighbour in its file shares a verifier with other such candidates.
export function batchCandidates(
  candidates: readonly CandidateGroup[],
  findingsById: ReadonlyMap<string, Finding>,
  maxBatchSize = DEFAULT_VERIFY_BATCH_SIZE,
  prefix = VERIFY_SESSION_PREFIX,
): VerifyBatch[] {
  let groups: CandidateGroup[][];
  if (candidates.length <= SINGLE_CANDIDATE_THRESHOLD) {
    groups = candidates.map((candidate) => [candidate]);
  } else {
    const byFile = new Map<string, CandidateGroup[]>();
    const alone: CandidateGroup[] = [];
    for (const candidate of candidates) {
      const file = findingsById.get(candidate.sourceFindingIds[0] ?? "")?.file;
      if (file === undefined) alone.push(candidate);
      else byFile.set(file, [...(byFile.get(file) ?? []), candidate]);
    }
    groups = [];
    for (const piece of [...byFile.values()].flatMap((cluster) => chunk(cluster, maxBatchSize))) {
      if (piece.length > 1) groups.push(piece);
      else alone.push(...piece);
    }
    groups.push(...chunk(alone, maxBatchSize));
  }
  return groups.map((group, index) => ({ id: `${prefix}-${index + 1}`, candidates: group }));
}

function compareShown(a: VerifiedGroup, b: VerifiedGroup): number {
  return (
    Number(b.shown) - Number(a.shown) ||
    // Among hidden groups, kept low-priority groups come before dropped ones.
    Number(a.verdict === "drop") - Number(b.verdict === "drop") ||
    PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
    // More reviewers raising it breaks a tie.
    b.sourceFindingIds.length - a.sourceFindingIds.length ||
    LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]
  );
}

// A candidate the verifier did not judge stays in the report, since nothing disproved it.
export function applyVerdicts(
  candidates: readonly CandidateGroup[],
  verdicts: readonly VerifierItem[],
  options: { includeLow?: boolean; failedCandidateIds?: ReadonlySet<string> } = {},
): VerifiedGroup[] {
  const byId = new Map<string, VerifierItem>();
  for (const verdict of verdicts) if (!byId.has(verdict.candidateId)) byId.set(verdict.candidateId, verdict);

  const groups = candidates.map((candidate): VerifiedGroup => {
    const verdict = byId.get(candidate.id);
    if (!verdict) {
      return {
        ...candidate,
        priority: "medium",
        verdict: "unverified",
        verificationNote: options.failedCandidateIds?.has(candidate.id)
          ? "Kept unverified because its verification session failed."
          : "Kept unverified because the verifier returned no verdict for it.",
        shown: true,
      };
    }
    if (verdict.verdict === "drop") {
      return {
        ...candidate,
        priority: "low",
        verdict: "drop",
        ...(verdict.dropReason ? { dropReason: verdict.dropReason } : {}),
        verificationNote: verdict.verificationNote,
        shown: false,
      };
    }
    const priority = verdict.priority ?? "medium";
    const { summary, decision, cause, evidence, consequence, tradeoff, remedies } = verdict;
    const tightened = Object.fromEntries(
      Object.entries({ summary, decision, cause, evidence, consequence, tradeoff, remedies }).filter(([, value]) => value !== undefined),
    );
    return {
      ...candidate,
      ...tightened,
      priority,
      verdict: "keep",
      verificationNote: verdict.verificationNote,
      shown: priority !== "low" || Boolean(options.includeLow),
    };
  });
  return groups.sort(compareShown);
}

export function verifyStats(groups: readonly VerifiedGroup[]): VerifyStats {
  const byReason: Partial<Record<DropReason, number>> = {};
  for (const group of groups) {
    if (group.verdict === "drop" && group.dropReason) byReason[group.dropReason] = (byReason[group.dropReason] ?? 0) + 1;
  }
  const kept = groups.filter((group) => group.verdict === "keep");
  const dropped = groups.filter((group) => group.verdict === "drop").length;
  return {
    checked: kept.length + dropped,
    kept: kept.length,
    shown: kept.filter((group) => group.shown).length,
    hiddenLow: kept.filter((group) => !group.shown).length,
    dropped,
    byReason,
    unverified: groups.filter((group) => group.verdict === "unverified").length,
  };
}

// The verifier checks a candidate against the code, so it gets each source finding's location and what its reviewer
// checked and assumed.
export function verifyRequest(candidates: readonly CandidateGroup[], findingsById: ReadonlyMap<string, Finding>): string {
  const payload = candidates.map((candidate) => ({
    ...candidate,
    sources: candidate.sourceFindingIds.flatMap((id) => {
      const finding = findingsById.get(id);
      if (!finding) return [];
      const { reviewerId, file, lines, evidence, checked, assumptions, preExisting } = finding;
      return [{ id, reviewerId, file, lines, evidence, checked, assumptions, preExisting }];
    }),
  }));
  return [
    loadVerifyPrompt().trimEnd(),
    "",
    loadWritingRules().trimEnd(),
    "",
    "Return one verdict for each candidate. Set candidateId to the candidate's id.",
    "",
    "Candidates as JSON:",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

export async function verifyCandidates(
  prepared: PreparedReview,
  candidates: readonly CandidateGroup[],
  findings: readonly Finding[],
  options: VerifyOptions,
): Promise<VerifyResult> {
  if (candidates.length === 0) return { groups: [], stats: verifyStats([]), errors: [] };

  const limit = options.concurrency ?? DEFAULT_VERIFY_CONCURRENCY;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`concurrency must be a positive integer, got ${limit}`);
  }

  const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
  const model = (options.profile ?? DEFAULT_PROFILE).model;
  const supportsMcpTools = providerMetadata(providerForModel(model)).supportsMcpTools;
  const runBatch =
    options.runBatch ??
    (async (batch: VerifyBatch) => {
      const { output } = await runSession({
        name: batch.id,
        systemPrompt: options.sharedPrompt,
        prompt: verifyRequest(batch.candidates, findingsById),
        schema: VerifierOutputSchema,
        effort: "medium",
        limits: VERIFY_LIMITS,
        profile: options.profile,
        readableDir: prepared.snapshot.dir,
        alsoReadable: [prepared.baseSnapshot.dir, ...prepared.dependencyDirs],
        ...(supportsMcpTools
          ? { extraTools: { servers: gitHistoryServer(prepared.repoPath, prepared.refs.currentCommit), names: GIT_TOOLS } }
          : {}),
      });
      return output.verdicts;
    });

  const queue: { batch: VerifyBatch; isRecheck: boolean }[] = batchCandidates(candidates, findingsById).map((batch) => ({
    batch,
    isRecheck: false,
  }));
  const finalVerdicts = new Map<string, VerifierItem>();
  const failedCandidateIds = new Set<string>();
  const errors: string[] = [];
  let nextRecheckIndex = 1;

  await new Promise<void>((resolveAll) => {
    let active = 0;

    const launch = async (item: { batch: VerifyBatch; isRecheck: boolean }) => {
      const { batch, isRecheck } = item;
      options.onBatchStart?.(batch);
      const ids = new Set(batch.candidates.map((candidate) => candidate.id));
      try {
        // A verdict counts only for a candidate in its own batch, and the first verdict for a candidate wins.
        const own = new Map<string, VerifierItem>();
        for (const verdict of await runBatch(batch)) {
          if (ids.has(verdict.candidateId) && !own.has(verdict.candidateId)) own.set(verdict.candidateId, verdict);
        }
        const verdicts = [...own.values()];
        const dropped = verdicts.filter((verdict) => verdict.verdict === "drop").length;
        options.onBatchEnd?.(batch, { kept: ids.size - dropped, verdicts });

        if (!isRecheck) {
          for (const verdict of verdicts) {
            if (!finalVerdicts.has(verdict.candidateId)) finalVerdicts.set(verdict.candidateId, verdict);
          }
          for (const candidate of batch.candidates) {
            const verdict = own.get(candidate.id);
            if (verdict !== undefined && shouldRecheckDrop(candidate, verdict, findingsById)) {
              const recheckBatch: VerifyBatch = {
                id: `${VERIFY_RECHECK_PREFIX}-${nextRecheckIndex++}`,
                candidates: [candidate],
              };
              options.onRecheckQueued?.(recheckBatch);
              queue.push({ batch: recheckBatch, isRecheck: true });
            }
          }
        } else {
          // A candidate stays dropped only if both verifiers drop it. If the recheck omits it, pass 1's drop stands.
          for (const verdict of verdicts) {
            finalVerdicts.set(verdict.candidateId, verdict);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.onBatchEnd?.(batch, { kept: ids.size, verdicts: [], error: message });
        errors.push(`${batch.id}: ${message}`);
        if (!isRecheck) {
          for (const candidate of batch.candidates) failedCandidateIds.add(candidate.id);
        }
      }
      active--;
      pump();
      if (active === 0 && queue.length === 0) resolveAll();
    };

    const pump = () => {
      while (active < limit && queue.length > 0) {
        const item = queue.shift() as { batch: VerifyBatch; isRecheck: boolean };
        active++;
        void launch(item);
      }
    };

    pump();
  });

  const groups = applyVerdicts(candidates, [...finalVerdicts.values()], { includeLow: options.includeLow, failedCandidateIds });
  return { groups, stats: verifyStats(groups), errors };
}
