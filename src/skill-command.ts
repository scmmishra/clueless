import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { intro, isCancel, multiselect, outro } from "@clack/prompts";
import {
  AGENTS,
  agentSkillStates,
  deleteSkill,
  fetchSkill,
  skillPath,
  skillStatus,
  skillStatusLine,
  writeSkill,
  type AgentId,
  type PublishedSkill,
  type SkillAgent,
  type SkillStatus,
} from "./skill.ts";
import { recordPublished } from "./update-check.ts";

export type SkillCommandOptions = {
  // Acts on this agent only, without asking.
  agent?: AgentId;
  agents?: readonly SkillAgent[];
  fetch?: () => Promise<PublishedSkill>;
  // Asks which agents to act on. Off without a terminal, so agents and scripts get the defaults.
  interactive?: boolean;
};

type Resolved = { agents: readonly SkillAgent[]; fetch: () => Promise<PublishedSkill>; interactive: boolean };

function resolve(options: SkillCommandOptions): Resolved {
  return {
    agents: options.agent ? (options.agents ?? AGENTS).filter((agent) => agent.id === options.agent) : (options.agents ?? AGENTS),
    fetch: options.fetch ?? fetchAndRecord,
    interactive: options.interactive ?? (process.stdin.isTTY === true && !options.agent),
  };
}

// The fresh SHA replaces the cached one, so the next review's nudge agrees with what these commands report.
async function fetchAndRecord(): Promise<PublishedSkill> {
  const skill = await fetchSkill();
  await recordPublished({ skillSha: skill.sha });
  return skill;
}

async function published(fetch: () => Promise<PublishedSkill>): Promise<PublishedSkill> {
  try {
    return await fetch();
  } catch (error) {
    throw new Error(`Could not read the skill from GitHub: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function shortPath(path: string): string {
  return path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path;
}

async function statusesOf(agents: readonly SkillAgent[], sha: string | undefined) {
  return Promise.all(agents.map(async (agent) => ({ agent, status: await skillStatus(skillPath(agent), sha) })));
}

function foundHere(agent: SkillAgent): boolean {
  return existsSync(agent.home);
}

async function pick(message: string, choices: { agent: SkillAgent; hint: string; selected: boolean }[]) {
  intro("clueless skill");
  const picked = await multiselect({
    message,
    options: choices.map(({ agent, hint }) => ({ value: agent.id, label: agent.name, hint })),
    initialValues: choices.filter((choice) => choice.selected).map(({ agent }) => agent.id),
    required: false,
  });
  return isCancel(picked) ? [] : picked;
}

function finish(lines: readonly string[], interactive: boolean): void {
  if (interactive) outro(lines.join("\n"));
  else process.stdout.write(`${lines.join("\n")}\n`);
}

function installHint(agent: SkillAgent, status: SkillStatus): string {
  if (status === "current") return "installed, up to date";
  if (status === "outdated") return "installed, out of date";
  return foundHere(agent) ? shortPath(skillPath(agent)) : "not found on this machine";
}

// Installs for the picked agents. An agent with an out-of-date copy gets it replaced, and one with a current copy is
// left alone.
export async function runSkillInstall(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, fetch, interactive } = resolve(options);
  const skill = await published(fetch);
  const statuses = await statusesOf(agents, skill.sha);
  const chosen = interactive
    ? await pick(
        "Install the skill for which agents?",
        statuses.map(({ agent, status }) => ({
          agent,
          hint: installHint(agent, status),
          selected: foundHere(agent) && status !== "current",
        })),
      )
    : // Without a picker, the agents found on this machine, or the one named.
      statuses.filter(({ agent }) => options.agent || foundHere(agent)).map(({ agent }) => agent.id);
  if (!interactive && chosen.length === 0) {
    throw new Error(`No coding agent found. Name one with --agent: ${AGENTS.map((agent) => agent.id).join(", ")}.`);
  }
  const lines: string[] = [];
  for (const { agent, status } of statuses.filter(({ agent }) => chosen.includes(agent.id))) {
    if (status === "current") {
      lines.push(`${agent.name}: already up to date.`);
      continue;
    }
    await writeSkill(skillPath(agent), skill);
    lines.push(`${agent.name}: ${status === "missing" ? "installed at" : "updated at"} ${shortPath(skillPath(agent))}.`);
  }
  finish(lines.length > 0 ? lines : ["Nothing installed."], interactive);
}

export type SkillUpdate = { updated: SkillAgent[]; current: SkillAgent[] };

// Replaces every installed copy that differs from the published skill. Agents without the skill are left alone.
export async function updateInstalledSkills(options: SkillCommandOptions = {}): Promise<SkillUpdate> {
  const { agents, fetch } = resolve(options);
  const skill = await published(fetch);
  const result: SkillUpdate = { updated: [], current: [] };
  for (const { agent, status } of await statusesOf(agents, skill.sha)) {
    if (status === "missing") continue;
    if (status === "current") {
      result.current.push(agent);
      continue;
    }
    await writeSkill(skillPath(agent), skill);
    result.updated.push(agent);
  }
  return result;
}

// There is nothing to choose: every installed copy is brought up to date.
export async function runSkillUpdate(options: SkillCommandOptions = {}): Promise<void> {
  const { updated, current } = await updateInstalledSkills(options);
  if (updated.length + current.length === 0) {
    throw new Error("The agent skill is not installed. Run clueless skill install.");
  }
  finish(
    resolve(options).agents.flatMap((agent) =>
      updated.includes(agent) ? [`${agent.name}: updated.`] : current.includes(agent) ? [`${agent.name}: already up to date.`] : [],
    ),
    false,
  );
}

// Removing is the destructive choice, so the picker starts with nothing selected, and without a terminal the agent
// must be named.
export async function runSkillRemove(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, interactive } = resolve(options);
  const installed = (await statusesOf(agents, undefined)).filter(({ status }) => status !== "missing");
  if (installed.length === 0) {
    finish(["The agent skill is not installed."], false);
    return;
  }
  if (!interactive && !options.agent) throw new Error("Name the agent with --agent, or run this in a terminal to pick.");
  const chosen = interactive
    ? await pick(
        "Remove the skill from which agents?",
        installed.map(({ agent }) => ({ agent, hint: shortPath(skillPath(agent)), selected: false })),
      )
    : installed.map(({ agent }) => agent.id);
  const lines: string[] = [];
  for (const { agent } of installed.filter(({ agent }) => chosen.includes(agent.id))) {
    await deleteSkill(skillPath(agent));
    lines.push(`${agent.name}: removed ${shortPath(skillPath(agent))}.`);
  }
  finish(lines.length > 0 ? lines : ["Nothing removed."], interactive);
}

// Without GitHub, installed copies show as unchecked instead of failing the command.
export async function runSkillStatus(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, fetch } = resolve(options);
  const sha = await fetch().then(
    (skill) => skill.sha,
    () => undefined,
  );
  const lines = (await agentSkillStates(sha, agents)).map(skillStatusLine);
  finish(
    lines.length > 0 ? lines : [`No coding agent found. Supported: ${AGENTS.map((agent) => agent.name).join(", ")}.`],
    false,
  );
}
