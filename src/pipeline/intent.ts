import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { IntentBriefSchema, type IntentBrief } from "../schema.ts";
import { describeChange } from "./context.ts";
import type { PreparedReview } from "./prepare.ts";

const INTENT_LIMITS: SessionLimits = { maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };

const SYSTEM_PROMPT = `You infer what a code change is meant to do. You do not review it.
Read the diff, the commit messages, and any tests or documentation the change touches.
Describe the intended behaviour in plain terms, not the implementation.
Tests that existed on the base branch are stronger evidence of required behaviour than tests added on the branch.
If something is a guess, list it under assumptions.`;

export async function inferIntent(prepared: PreparedReview, profile?: SessionProfile): Promise<IntentBrief> {
  const { output } = await runSession({
    name: "intent",
    systemPrompt: SYSTEM_PROMPT,
    prompt: describeChange(prepared),
    schema: IntentBriefSchema,
    effort: "medium",
    limits: INTENT_LIMITS,
    profile,
    readableDir: prepared.snapshot.dir,
  });
  return output;
}
