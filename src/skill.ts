import { existsSync, readdirSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { readSkillFile } from "./skill-file.ts" with { type: "macro" };

export const SKILL_PATH = join(homedir(), ".claude", "skills", "clueless", "SKILL.md");

// The installed copy ends with this line, so a later Clueless knows which version wrote it.
const STAMP = /\n<!-- clueless (\S+) -->\n?$/;

export type SkillTarget = {
  path: string;
  // The skill this binary carries.
  text: string;
  version: string;
};

export const SKILL_TARGET: SkillTarget = { path: SKILL_PATH, text: readSkillFile(), version: packageJson.version };

// outdated: the installed skill differs from this binary's and was written by an older Clueless, or by the old install
// command, which left no stamp. A skill the user edited after this version installed it is not outdated.
export type SkillState =
  | { status: "missing" }
  | { status: "current"; version?: string }
  | { status: "outdated"; version?: string };

export async function skillState(target: SkillTarget = SKILL_TARGET): Promise<SkillState> {
  if (!existsSync(target.path)) return { status: "missing" };
  const installed = await Bun.file(target.path).text();
  const version = STAMP.exec(installed)?.[1];
  const same = sameText(installed, target);
  const older = version === undefined || Bun.semver.order(version, target.version) < 0;
  return { status: !same && older ? "outdated" : "current", ...(version ? { version } : {}) };
}

// One sentence per state, shared by the skill status command and the nudges, so they describe a state the same way.
export function describeSkill(state: SkillState): string {
  switch (state.status) {
    case "missing":
      return "The agent skill is not installed. Run clueless skill install to add it.";
    case "outdated":
      return "The agent skill is out of date. Run clueless skill update.";
    case "current":
      return "The agent skill is up to date.";
  }
}

// Compares the installed skill with this binary's, without the stamp.
function sameText(installed: string, target: SkillTarget): boolean {
  return installed.replace(STAMP, "").trimEnd() === target.text.trimEnd();
}

async function writeSkill(target: SkillTarget): Promise<void> {
  await Bun.write(target.path, `${target.text.trimEnd()}\n\n<!-- clueless ${target.version} -->\n`);
}

export async function installSkill(target: SkillTarget = SKILL_TARGET): Promise<string> {
  if (existsSync(target.path)) {
    throw new Error(`The agent skill is already installed at ${target.path}. Run clueless skill update to replace it.`);
  }
  await writeSkill(target);
  return `Installed the agent skill at ${target.path}.`;
}

// Replaces the installed skill with this binary's, including any edits the user made to it.
export async function updateSkill(target: SkillTarget = SKILL_TARGET): Promise<string> {
  const state = await skillState(target);
  if (state.status === "missing") throw new Error("The agent skill is not installed. Run clueless skill install.");
  if (sameText(await Bun.file(target.path).text(), target)) return `The agent skill is up to date (${target.version}).`;
  await writeSkill(target);
  return `Updated the agent skill at ${target.path} (${state.version ?? "unknown version"} → ${target.version}).`;
}

// Removes the skill, and its folder once nothing else is in it.
export async function removeSkill(target: SkillTarget = SKILL_TARGET): Promise<string> {
  if (!existsSync(target.path)) return "The agent skill is not installed.";
  await rm(target.path);
  const folder = dirname(target.path);
  if (readdirSync(folder).length === 0) await rmdir(folder);
  return `Removed the agent skill from ${target.path}.`;
}
