import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { intro, isCancel, multiselect, outro } from "@clack/prompts";
import {
  AGENTS,
  agentSkillStates,
  BUNDLED_SKILL,
  deleteSkill,
  matchesBundled,
  skillState,
  skillStatusLine,
  skillTarget,
  writeSkill,
  type AgentId,
  type BundledSkill,
  type SkillAgent,
  type SkillState,
} from "./skill.ts";

export type SkillCommandOptions = {
  // Acts on this agent only, without asking.
  agent?: AgentId;
  agents?: readonly SkillAgent[];
  bundled?: BundledSkill;
  // Asks which agents to act on. Off without a terminal, so agents and scripts get the defaults.
  interactive?: boolean;
};

type Resolved = { agents: readonly SkillAgent[]; bundled: BundledSkill; interactive: boolean };

function resolve(options: SkillCommandOptions): Resolved {
  return {
    agents: options.agents ?? AGENTS,
    bundled: options.bundled ?? BUNDLED_SKILL,
    interactive: options.interactive ?? (process.stdin.isTTY === true && !options.agent),
  };
}

function shortPath(path: string): string {
  return path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path;
}

async function statesOf(agents: readonly SkillAgent[], bundled: BundledSkill) {
  return Promise.all(agents.map(async (agent) => ({ agent, state: await skillState(skillTarget(agent, bundled)) })));
}

function installedHere(agent: SkillAgent): boolean {
  return existsSync(agent.home);
}

function named(agents: readonly SkillAgent[], id: AgentId | undefined): readonly SkillAgent[] {
  return id ? agents.filter((agent) => agent.id === id) : agents;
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

// Installs for the picked agents. An agent with an out-of-date copy gets it replaced, and one with a current copy is
// left alone.
export async function runSkillInstall(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, bundled, interactive } = resolve(options);
  const states = await statesOf(named(agents, options.agent), bundled);
  const hint = (agent: SkillAgent, state: SkillState) =>
    state.status === "missing"
      ? shortPath(skillTarget(agent, bundled).path)
      : `installed, ${state.status === "current" ? "up to date" : "out of date"}`;
  // Without a picker, the agents found on this machine, or the one named.
  const found = states.filter(({ agent }) => options.agent || installedHere(agent));
  const chosen = interactive
    ? await pick(
        "Install the skill for which agents?",
        states.map(({ agent, state }) => ({
          agent,
          hint: installedHere(agent) || state.status !== "missing" ? hint(agent, state) : "not found on this machine",
          selected: installedHere(agent) && state.status !== "current",
        })),
      )
    : found.map(({ agent }) => agent.id);
  if (!interactive && chosen.length === 0) {
    throw new Error(`No coding agent found. Name one with --agent: ${agents.map((agent) => agent.id).join(", ")}.`);
  }
  const lines: string[] = [];
  for (const { agent, state } of states.filter(({ agent }) => chosen.includes(agent.id))) {
    const target = skillTarget(agent, bundled);
    if (state.status === "current") {
      lines.push(`${agent.name}: already up to date.`);
      continue;
    }
    await writeSkill(target);
    lines.push(`${agent.name}: ${state.status === "missing" ? "installed at" : "updated at"} ${shortPath(target.path)}.`);
  }
  finish(lines.length > 0 ? lines : ["Nothing installed."], interactive);
}

// Replaces every installed copy that differs from this binary's skill. There is nothing to choose.
export async function runSkillUpdate(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, bundled } = resolve(options);
  const installed = (await statesOf(named(agents, options.agent), bundled)).filter(
    ({ state }) => state.status !== "missing",
  );
  if (installed.length === 0) throw new Error("The agent skill is not installed. Run clueless skill install.");
  const lines: string[] = [];
  for (const { agent, state } of installed) {
    const target = skillTarget(agent, bundled);
    if (await matchesBundled(target)) {
      lines.push(`${agent.name}: already up to date.`);
      continue;
    }
    await writeSkill(target);
    const from = state.status !== "missing" && state.version ? state.version : "an unknown version";
    lines.push(`${agent.name}: updated from ${from} to ${bundled.version}.`);
  }
  finish(lines, false);
}

// Removing is the destructive choice, so the picker starts with nothing selected, and without a terminal the agent
// must be named.
export async function runSkillRemove(options: SkillCommandOptions = {}): Promise<void> {
  const { agents, bundled, interactive } = resolve(options);
  const installed = (await statesOf(named(agents, options.agent), bundled)).filter(
    ({ state }) => state.status !== "missing",
  );
  if (installed.length === 0) {
    finish(["The agent skill is not installed."], false);
    return;
  }
  if (!interactive && !options.agent) throw new Error("Name the agent with --agent, or run this in a terminal to pick.");
  const chosen = interactive
    ? await pick(
        "Remove the skill from which agents?",
        installed.map(({ agent }) => ({ agent, hint: shortPath(skillTarget(agent, bundled).path), selected: false })),
      )
    : installed.map(({ agent }) => agent.id);
  const lines: string[] = [];
  for (const { agent } of installed.filter(({ agent }) => chosen.includes(agent.id))) {
    const target = skillTarget(agent, bundled);
    await deleteSkill(target);
    lines.push(`${agent.name}: removed ${shortPath(target.path)}.`);
  }
  finish(lines.length > 0 ? lines : ["Nothing removed."], interactive);
}

// --json is read by clueless upgrade, which asks the new binary about the skill it carries.
export async function runSkillStatus(options: SkillCommandOptions & { json?: boolean } = {}): Promise<void> {
  const { agents, bundled } = resolve(options);
  const states = await agentSkillStates(named(agents, options.agent), bundled);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(states)}\n`);
    return;
  }
  const lines = states.map(skillStatusLine);
  finish(
    lines.length > 0 ? lines : [`No coding agent found. Supported: ${agents.map((agent) => agent.name).join(", ")}.`],
    false,
  );
}
