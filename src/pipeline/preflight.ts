import { claudeExecutable, withIdleSession } from "../agent.ts";
import { BUILD_INFO } from "../build-info.ts";
import { codexExecutable, codexLoggedIn } from "../codex.ts";
import type { ModelProvider } from "../models.ts";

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

export function prerequisitesFor(providers: ReadonlySet<ModelProvider>): Prerequisite[] {
  const list: Prerequisite[] = [
    {
      name: "Git",
      fix: "Install Git and make sure `git` is on your PATH.",
      check: gitInstalled,
    },
  ];
  if (providers.has("claude")) {
    // Only the compiled binary depends on an installed Claude Code.
    if (BUILD_INFO) {
      list.push({
        name: "Claude Code",
        fix: "Install Claude Code and make sure `claude` is on your PATH.",
        check: async () => claudeExecutable() !== undefined,
      });
    }
    list.push({
      name: "Claude Code login",
      fix: "Run `claude` once and log in, or set ANTHROPIC_API_KEY.",
      check: claudeLoggedIn,
    });
  }
  if (providers.has("codex")) {
    list.push(
      {
        name: "Codex CLI",
        fix: "Install Codex CLI and make sure `codex` is on your PATH.",
        check: async () => codexExecutable() !== undefined,
      },
      {
        name: "Codex login",
        fix: "Run `codex login`, or set OPENAI_API_KEY.",
        check: codexLoggedIn,
      },
    );
  }
  return list;
}

export const PHASE_ONE_PREREQUISITES: readonly Prerequisite[] = prerequisitesFor(new Set(["claude"]));

export async function checkPrerequisites(
  prerequisites: readonly Prerequisite[] = PHASE_ONE_PREREQUISITES,
): Promise<void> {
  for (const prerequisite of prerequisites) {
    if (!(await prerequisite.check())) throw new MissingPrerequisiteError(prerequisite);
  }
}
