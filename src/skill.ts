import { existsSync, readdirSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { readSkillFile } from "./skill-file.ts" with { type: "macro" };

// The coding agents that can load the skill. Each reads skills from <home>/skills, and creates its home on first run.
export type AgentId = "claude" | "codex";
export type SkillAgent = { id: AgentId; name: string; home: string };

export const AGENTS: readonly SkillAgent[] = [
  { id: "claude", name: "Claude Code", home: join(homedir(), ".claude") },
  { id: "codex", name: "Codex", home: join(homedir(), ".codex") },
];

// The installed copy ends with this line, so a later Clueless knows which version wrote it.
const STAMP = /\n<!-- clueless (\S+) -->\n?$/;

// The skill this binary carries.
export type BundledSkill = { text: string; version: string };
export const BUNDLED_SKILL: BundledSkill = { text: readSkillFile(), version: packageJson.version };

export type SkillTarget = BundledSkill & { path: string };

export function skillTarget(agent: SkillAgent, bundled: BundledSkill = BUNDLED_SKILL): SkillTarget {
  return { ...bundled, path: join(agent.home, "skills", "clueless", "SKILL.md") };
}

// outdated: the installed skill differs from this binary's and was written by an older Clueless, or by the old install
// command, which left no stamp. A skill the user edited after this version installed it is not outdated.
export type SkillState =
  | { status: "missing" }
  | { status: "current"; version?: string }
  | { status: "outdated"; version?: string };

// One agent's state, as clueless skill status --json prints it.
export type AgentSkillState = SkillState & { agent: AgentId };

export async function skillState(target: SkillTarget): Promise<SkillState> {
  if (!existsSync(target.path)) return { status: "missing" };
  const installed = await Bun.file(target.path).text();
  const version = STAMP.exec(installed)?.[1];
  const older = version === undefined || Bun.semver.order(version, target.version) < 0;
  return { status: !sameText(installed, target) && older ? "outdated" : "current", ...(version ? { version } : {}) };
}

// The agents that are installed on this machine, or that have the skill.
export async function agentSkillStates(
  agents: readonly SkillAgent[] = AGENTS,
  bundled: BundledSkill = BUNDLED_SKILL,
): Promise<AgentSkillState[]> {
  const states = await Promise.all(
    agents.map(async (agent) => ({ agent, state: await skillState(skillTarget(agent, bundled)) })),
  );
  return states
    .filter(({ agent, state }) => existsSync(agent.home) || state.status !== "missing")
    .map(({ agent, state }) => ({ agent: agent.id, ...state }));
}

export function agentName(id: AgentId): string {
  return AGENTS.find((agent) => agent.id === id)?.name ?? id;
}

// The words for each state, shared by the status command and the nudges, so they describe a state the same way.
const STATE_LABEL: Record<SkillState["status"], string> = {
  missing: "not installed",
  outdated: "out of date",
  current: "up to date",
};
const STATE_COMMAND: Partial<Record<SkillState["status"], string>> = {
  missing: "clueless skill install",
  outdated: "clueless skill update",
};

export function skillAdvice(status: "missing" | "outdated", agents: readonly AgentId[]): string {
  const names = agents.map(agentName);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
  return `The agent skill is ${STATE_LABEL[status]} for ${list}. Run ${STATE_COMMAND[status]}.`;
}

export function skillStatusLine(state: AgentSkillState): string {
  const command = STATE_COMMAND[state.status];
  return [
    `${agentName(state.agent).padEnd(12)} ${STATE_LABEL[state.status]}`,
    ...(state.status === "missing" ? [] : [`installed by ${state.version ? `Clueless ${state.version}` : "an unknown version"}`]),
    ...(command ? [`run ${command}`] : []),
  ].join(" · ");
}

// Compares the installed skill with this binary's, without the stamp.
function sameText(installed: string, target: SkillTarget): boolean {
  return installed.replace(STAMP, "").trimEnd() === target.text.trimEnd();
}

// True when the installed copy is this binary's skill, so writing it again would change nothing.
export async function matchesBundled(target: SkillTarget): Promise<boolean> {
  return existsSync(target.path) && sameText(await Bun.file(target.path).text(), target);
}

// Installs the skill, or replaces the installed copy, including any edits the user made to it.
export async function writeSkill(target: SkillTarget): Promise<void> {
  await Bun.write(target.path, `${target.text.trimEnd()}\n\n<!-- clueless ${target.version} -->\n`);
}

// Removes the skill, and its folder once nothing else is in it.
export async function deleteSkill(target: SkillTarget): Promise<void> {
  if (!existsSync(target.path)) return;
  await rm(target.path);
  const folder = dirname(target.path);
  if (readdirSync(folder).length === 0) await rmdir(folder);
}
