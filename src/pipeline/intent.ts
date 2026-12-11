import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { IntentBriefSchema, type IntentBrief, type PullRequestRef } from "../schema.ts";
import { describeChange } from "./context.ts";
import type { PreparedReview } from "./prepare.ts";
import type { PullRequest } from "./pull-request.ts";

export const INTENT_SESSION = "intent";

const INTENT_LIMITS: SessionLimits = { maxTurns: 30, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };

const SYSTEM_PROMPT = `You state what a code change is meant to achieve. You do not review it.
Read the diff, the commit messages, and any tests or documentation the change touches.
Write the outcome as the change in behaviour that a user or operator sees.
Do not name the mechanism the branch uses. Reviewers will judge the mechanism, so the outcome must leave room for other mechanisms.
List each requirement and mark its source.
A requirement says what must be true for any mechanism that reaches the outcome. Write it so a reviewer can check the branch against it.
Do not write a requirement as a claim that the branch already meets it.
A requirement is stated when the author's description, a commit message, a base-branch test, or the docs say it. Otherwise it is inferred.
The author may describe how the branch works: a method, parameter, class, query, table, or job. Put each such choice in authorDesign, not in requirements.
If a requirement only holds because of the branch's mechanism, it is a design choice. Put it in authorDesign.
Tests that existed on the base branch are stronger evidence of required behaviour than tests added on the branch.
If the branch mixes separate goals, put the main goal in outcome and list the others in otherGoals.
Decide the change's reach, so reviewers know how far beyond the diff to look.
Use fix for a local change to existing behaviour.
Use extension when the change adds to an existing system, such as a new option, endpoint, or job inside it.
Use system when the change creates a new system, adds a major feature, or reshapes how an existing system works.
Judge reach by what the change does, not by its size. A large rename is still a fix.
Give the reason for the reach in one sentence.
List any fact you assumed in assumptions.`;

// The author's own description of the change, from --intent or the branch's pull request.
export type AuthorDescription = {
  text: string;
  // Set when the text is the pull request's title and body.
  pullRequest?: PullRequest;
};

export type IntentOptions = {
  description?: AuthorDescription;
  profile?: SessionProfile;
};

export function descriptionFromPullRequest(pullRequest: PullRequest): AuthorDescription {
  return { text: [pullRequest.title, pullRequest.body.trim()].filter(Boolean).join("\n\n"), pullRequest };
}

export function pullRequestRef(description: AuthorDescription | undefined): PullRequestRef | undefined {
  const pr = description?.pullRequest;
  return pr && { number: pr.number, url: pr.url, headCommit: pr.headRefOid };
}

// Lines that put the author's description before the change. Shared by the intent and plan sessions.
export function describeAuthor(prepared: PreparedReview, description: AuthorDescription): string[] {
  const pr = description.pullRequest;
  const source = pr ? `in pull request #${pr.number}` : "as follows";
  const stale =
    pr && pr.headRefOid !== prepared.refs.currentCommit
      ? [`The pull request's head is ${pr.headRefOid}, not the reviewed commit. The description may describe an older version.`]
      : [];
  return [
    `The author describes the change ${source}. Requirements from this description are stated.`,
    ...stale,
    "<author_description>",
    description.text,
    "</author_description>",
  ];
}

function intentRequest(prepared: PreparedReview, description?: AuthorDescription): string {
  const change = describeChange(prepared);
  if (!description) return change;
  return [...describeAuthor(prepared, description), "", change].join("\n");
}

// The intent session's prompts. The same prompts on the same model give a brief that can be reused.
export function intentPrompts(prepared: PreparedReview, description?: AuthorDescription) {
  return { systemPrompt: SYSTEM_PROMPT, prompt: intentRequest(prepared, description) };
}

export async function inferIntent(prepared: PreparedReview, options: IntentOptions = {}): Promise<IntentBrief> {
  const { output } = await runSession({
    name: INTENT_SESSION,
    ...intentPrompts(prepared, options.description),
    schema: IntentBriefSchema,
    effort: "medium",
    limits: INTENT_LIMITS,
    profile: options.profile,
    readableDir: prepared.snapshot.dir,
  });
  const pullRequest = pullRequestRef(options.description);
  return { ...output, userSupplied: Boolean(options.description), ...(pullRequest ? { pullRequest } : {}) };
}

// Used when the intent session fails but the author described the change.
export function intentFromAuthor(description: AuthorDescription): IntentBrief {
  const pullRequest = pullRequestRef(description);
  return {
    outcome: description.text,
    requirements: [],
    authorDesign: [],
    otherGoals: [],
    assumptions: [],
    userSupplied: true,
    ...(pullRequest ? { pullRequest } : {}),
  };
}
