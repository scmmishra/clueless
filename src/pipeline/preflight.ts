export type Prerequisite = {
  name: string;
  fix: string;
};

export const PHASE_ONE_PREREQUISITES: readonly Prerequisite[] = [
  {
    name: "Claude Code",
    fix: "Install Claude Code and run `claude` once to log in.",
  },
];

export class MissingPrerequisiteError extends Error {
  constructor(readonly prerequisite: Prerequisite) {
    super(`${prerequisite.name} is not available. ${prerequisite.fix}`);
    this.name = "MissingPrerequisiteError";
  }
}

// Stub: always passes. The real check throws MissingPrerequisiteError.
export async function checkPrerequisites(
  prerequisites: readonly Prerequisite[] = PHASE_ONE_PREREQUISITES,
): Promise<readonly Prerequisite[]> {
  return prerequisites;
}
