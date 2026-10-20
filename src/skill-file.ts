import { readFileSync } from "node:fs";
import { join } from "node:path";

// Runs as a Bun macro, so the skill is inlined at build time and each binary carries the skill that matches it.
export function readSkillFile(): string {
  return readFileSync(join(import.meta.dir, "..", "skills", "clueless", "SKILL.md"), "utf8");
}
