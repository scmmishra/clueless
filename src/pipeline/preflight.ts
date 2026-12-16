import { PROVIDER_PREFERENCE, type ProviderId } from "../models.ts";
import { getProvider } from "../providers/index.ts";
import type { Prerequisite } from "../session.ts";

export type { Prerequisite } from "../session.ts";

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

const GIT_PREREQUISITE: Prerequisite = {
  name: "Git",
  fix: "Install Git and make sure `git` is on your PATH.",
  check: gitInstalled,
};

export function prerequisitesFor(providers: ReadonlySet<ProviderId>): Prerequisite[] {
  const ordered = [
    ...PROVIDER_PREFERENCE.filter((id) => providers.has(id)),
    ...[...providers].filter((id) => !PROVIDER_PREFERENCE.includes(id)),
  ];
  return [GIT_PREREQUISITE, ...ordered.flatMap((id) => getProvider(id).prerequisites())];
}

export const PHASE_ONE_PREREQUISITES: readonly Prerequisite[] = prerequisitesFor(new Set(["claude"]));

export async function checkPrerequisites(
  prerequisites: readonly Prerequisite[] = PHASE_ONE_PREREQUISITES,
): Promise<void> {
  const results = await Promise.all(
    prerequisites.map(async (prerequisite) => ({ prerequisite, ok: await prerequisite.check() })),
  );
  for (const { prerequisite, ok } of results) {
    if (!ok) throw new MissingPrerequisiteError(prerequisite);
  }
}
