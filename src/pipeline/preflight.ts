import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export type Prerequisite = {
  name: string;
  fix: string;
  check: () => Promise<boolean>;
};

const AUTH_CHECK_TIMEOUT_MS = 30_000;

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

// An input stream that never yields keeps the session open without sending a prompt.
async function* noMessages(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
}

async function claudeLoggedIn(): Promise<boolean> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), AUTH_CHECK_TIMEOUT_MS);
  const session = query({
    prompt: noMessages(abortController.signal),
    options: { settingSources: [], strictMcpConfig: true, persistSession: false, abortController },
  });
  try {
    const account = await session.accountInfo();
    if (account.apiProvider && account.apiProvider !== "firstParty") return true;
    if (account.email || account.subscriptionType) return true;
    return [account.tokenSource, account.apiKeySource].some((source) => source && source !== "none");
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    session.close();
  }
}

export const PHASE_ONE_PREREQUISITES: readonly Prerequisite[] = [
  {
    name: "Git",
    fix: "Install Git and make sure `git` is on your PATH.",
    check: gitInstalled,
  },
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
