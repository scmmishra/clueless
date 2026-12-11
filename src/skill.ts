import { existsSync, readdirSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runGh, type GhRunner } from "./gh.ts";
import { RELEASE_REPO } from "./release.ts";

// The coding agents that can load the skill. Each reads skills from <home>/skills, and creates its home on first run.
export type AgentId = "claude" | "codex" | "antigravity";
export type SkillAgent = { id: AgentId; name: string; home: string };

export const AGENTS: readonly SkillAgent[] = [
  { id: "claude", name: "Claude Code", home: join(homedir(), ".claude") },
  { id: "codex", name: "Codex", home: join(homedir(), ".codex") },
  { id: "antigravity", name: "Antigravity", home: join(homedir(), ".gemini", "antigravity") },
];

// The skill is read from main, not carried in the binary, so a fix to it reaches users without a release.
const SKILL_SOURCE = "skills/clueless/SKILL.md";
const SKILL_REF = "main";

export type PublishedSkill = { text: string; sha: string };

export async function fetchSkill(gh: GhRunner = runGh, timeoutMs?: number): Promise<PublishedSkill> {
  const output = await gh(["api", `repos/${RELEASE_REPO}/contents/${SKILL_SOURCE}?ref=${SKILL_REF}`], undefined, {
    timeoutMs,
  });
  const file = JSON.parse(output) as { content: string; sha: string };
  return { text: Buffer.from(file.content, "base64").toString("utf8"), sha: file.sha };
}

// The Git blob SHA, as git hash-object computes it. GitHub reports the same SHA for the published file, so an
// installed copy is current exactly when the two match.
export function blobSha(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return new Bun.CryptoHasher("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export function skillPath(agent: SkillAgent): string {
  return join(agent.home, "skills", "clueless", "SKILL.md");
}

// unchecked: installed, but the published skill could not be read, so whether it is current is unknown.
export type SkillStatus = "missing" | "unchecked" | "current" | "outdated";
export type AgentSkillState = { agent: AgentId; status: SkillStatus };

export async function skillStatus(path: string, publishedSha: string | undefined): Promise<SkillStatus> {
  if (!existsSync(path)) return "missing";
  if (!publishedSha) return "unchecked";
  return blobSha(await Bun.file(path).text()) === publishedSha ? "current" : "outdated";
}

// The agents that are installed on this machine, or that have the skill.
export async function agentSkillStates(
  publishedSha: string | undefined,
  agents: readonly SkillAgent[] = AGENTS,
): Promise<AgentSkillState[]> {
  const states = await Promise.all(
    agents.map(async (agent) => ({ agent, status: await skillStatus(skillPath(agent), publishedSha) })),
  );
  return states
    .filter(({ agent, status }) => existsSync(agent.home) || status !== "missing")
    .map(({ agent, status }) => ({ agent: agent.id, status }));
}

export function agentName(id: AgentId): string {
  return AGENTS.find((agent) => agent.id === id)?.name ?? id;
}

// The words for each state, shared by the status command and the nudges, so they describe a state the same way.
const STATUS_LABEL: Record<SkillStatus, string> = {
  missing: "not installed",
  unchecked: "installed, could not check for updates",
  outdated: "out of date",
  current: "up to date",
};
const STATUS_COMMAND: Partial<Record<SkillStatus, string>> = {
  missing: "clueless skill install",
  outdated: "clueless skill update",
};

// "Claude Code", or "Claude Code and Codex".
export function listAgents(agents: readonly AgentId[]): string {
  const names = agents.map(agentName);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

export function skillAdvice(status: "missing" | "outdated", agents: readonly AgentId[]): string {
  return `The agent skill is ${STATUS_LABEL[status]} for ${listAgents(agents)}. Run ${STATUS_COMMAND[status]}.`;
}

export function skillStatusLine(state: AgentSkillState): string {
  const command = STATUS_COMMAND[state.status];
  return [`${agentName(state.agent).padEnd(12)} ${STATUS_LABEL[state.status]}`, ...(command ? [`run ${command}`] : [])].join(
    " · ",
  );
}

// Installs the skill, or replaces the installed copy. The text is written as published, so its SHA matches.
export async function writeSkill(path: string, skill: PublishedSkill): Promise<void> {
  await Bun.write(path, skill.text);
}

// Removes the skill, and its folder once nothing else is in it.
export async function deleteSkill(path: string): Promise<void> {
  if (!existsSync(path)) return;
  await rm(path);
  const folder = dirname(path);
  if (readdirSync(folder).length === 0) await rmdir(folder);
}
