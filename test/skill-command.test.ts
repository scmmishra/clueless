import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSkillInstall, runSkillRemove, runSkillUpdate } from "../src/skill-command.ts";
import { skillState, skillTarget, writeSkill, type BundledSkill, type SkillAgent } from "../src/skill.ts";

let folder: string;
let agents: SkillAgent[];
let output: string[];
let restore: () => void;
const bundled: BundledSkill = { text: "# Clueless\n\nNew text.\n", version: "0.2.5" };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-skill-command-test-"));
  agents = [
    { id: "claude", name: "Claude Code", home: join(folder, ".claude") },
    { id: "codex", name: "Codex", home: join(folder, ".codex") },
  ];
  output = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((text) => {
    output.push(String(text));
    return true;
  });
  restore = () => spy.mockRestore();
});

afterEach(() => {
  restore();
  rmSync(folder, { recursive: true, force: true });
});

const options = (extra = {}) => ({ agents, bundled, interactive: false, ...extra });
const [claude, codex] = [0, 1];

describe("skill commands without a terminal", () => {
  test("install covers the agents found on this machine", async () => {
    mkdirSync(agents[codex]!.home);
    await runSkillInstall(options());
    expect(existsSync(skillTarget(agents[codex]!, bundled).path)).toBe(true);
    expect(existsSync(skillTarget(agents[claude]!, bundled).path)).toBe(false);
    expect(output.join("")).toContain("Codex: installed at");
  });

  test("install for a named agent works even before the agent has run", async () => {
    await runSkillInstall(options({ agent: "claude" }));
    expect(existsSync(skillTarget(agents[claude]!, bundled).path)).toBe(true);
  });

  test("install fails when no agent is found", async () => {
    await expect(runSkillInstall(options())).rejects.toThrow("No coding agent found");
  });

  test("update replaces every out-of-date copy", async () => {
    for (const agent of agents) await writeSkill({ ...skillTarget(agent, bundled), text: "old", version: "0.2.4" });
    await runSkillUpdate(options());
    for (const agent of agents) expect(await skillState(skillTarget(agent, bundled))).toMatchObject({ status: "current" });
    expect(output.join("")).toContain("Codex: updated from 0.2.4 to 0.2.5.");
  });

  test("remove needs a named agent", async () => {
    await writeSkill(skillTarget(agents[claude]!, bundled));
    await expect(runSkillRemove(options())).rejects.toThrow("Name the agent");
    await runSkillRemove(options({ agent: "claude" }));
    expect(existsSync(skillTarget(agents[claude]!, bundled).path)).toBe(false);
  });
});
