import { claudeExecutable, withIdleSession } from "../agent.ts";
import { BUILD_INFO } from "../build-info.ts";

export type Prerequisite = {
  name: string;
  fix: string;
  check: () => Promise<boolean>;
};

export class MissingPrerequisiteError extends Error {
  constructor(readonly prerequisite: Prerequisite) {
    super(`${prerequisite.name} is not available. ${prerequisite.fix}`);
    this.name = "MissingPrerequisiteError";
  }
}

async function gitInstalled(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["git", "--version"], { stdout: "ignore", stderr: "ignore" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

async function claudeLoggedIn(): Promise<boolean> {
  try {
    const account = await withIdleSession((session) => session.accountInfo());
    if (account.apiProvider && account.apiProvider !== "firstParty") return true;
    if (account.email || account.subscriptionType) return true;
    return [account.tokenSource, account.apiKeySource].some((source) => source && source !== "none");
  } catch {
    return false;
  }
}

export const PHASE_ONE_PREREQUISITES: readonly Prerequisite[] = [
  {
    name: "Git",
    fix: "Install Git and make sure `git` is on your PATH.",
    check: gitInstalled,
  },
  // Only the compiled binary depends on an installed Claude Code.
  ...(BUILD_INFO
    ? [
        {
          name: "Claude Code",
          fix: "Install Claude Code and make sure `claude` is on your PATH.",
          check: async () => claudeExecutable() !== undefined,
        },
      ]
    : []),
  {
    name: "Claude Code login",
    fix: "Run `claude` once and log in, or set ANTHROPIC_API_KEY.",
    check: claudeLoggedIn,
  },
];

export async function checkPrerequisites(
  prerequisites: readonly Prerequisite[] = PHASE_ONE_PREREQUISITES,
): Promise<void> {
  for (const prerequisite of prerequisites) {
    if (!(await prerequisite.check())) throw new MissingPrerequisiteError(prerequisite);
  }
}
