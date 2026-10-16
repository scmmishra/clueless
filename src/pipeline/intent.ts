import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { IntentBriefSchema, type IntentBrief } from "../schema.ts";
import { describeChange } from "./context.ts";
import type { PreparedReview } from "./prepare.ts";

const INTENT_LIMITS: SessionLimits = { maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };

const SYSTEM_PROMPT = `You state what a code change is meant to achieve. You do not review it.
Read the diff, the commit messages, and any tests or documentation the change touches.
Write the outcome as the change in behaviour that a user or operator sees.
Do not name the mechanism the branch uses. Reviewers will judge the mechanism, so the outcome must leave room for other mechanisms.
List each requirement and mark its source.
A requirement is stated when the author's description, a commit message, a base-branch test, or the docs say it. Otherwise it is inferred.
Tests that existed on the base branch are stronger evidence of required behaviour than tests added on the branch.
If the branch mixes separate goals, put the main goal in outcome and list the others in otherGoals.
List any fact you assumed in assumptions.`;

export type IntentOptions = {
  // The author's own description of the change, such as a pull request description.
  userIntent?: string;
  profile?: SessionProfile;
};

function intentRequest(prepared: PreparedReview, userIntent?: string): string {
  const change = describeChange(prepared);
  if (!userIntent) return change;
  return [
    "The author describes the change as follows. Requirements from this description are stated.",
    "<author_description>",
    userIntent,
    "</author_description>",
    "",
    change,
  ].join("\n");
}

export async function inferIntent(prepared: PreparedReview, options: IntentOptions = {}): Promise<IntentBrief> {
  const { output } = await runSession({
    name: "intent",
    systemPrompt: SYSTEM_PROMPT,
    prompt: intentRequest(prepared, options.userIntent),
    schema: IntentBriefSchema,
    effort: "medium",
    limits: INTENT_LIMITS,
    profile: options.profile,
    readableDir: prepared.snapshot.dir,
  });
  return { ...output, userSupplied: Boolean(options.userIntent) };
}

// Used when the intent session fails but the author described the change.
export function intentFromUser(userIntent: string): IntentBrief {
  return { outcome: userIntent, requirements: [], otherGoals: [], assumptions: [], userSupplied: true };
}
