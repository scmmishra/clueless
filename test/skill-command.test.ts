import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSkillInstall, runSkillRemove, runSkillUpdate, updateInstalledSkills } from "../src/skill-command.ts";
import { blobSha, skillPath, skillStatus, writeSkill, type PublishedSkill, type SkillAgent } from "../src/skill.ts";

let folder: string;
let claude: SkillAgent;
let codex: SkillAgent;
let output: string[];
let restore: () => void;
const skill: PublishedSkill = { text: "# Clueless\n\nNew text.\n", sha: blobSha("# Clueless\n\nNew text.\n") };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-skill-command-test-"));
  claude = { id: "claude", name: "Claude Code", home: join(folder, ".claude") };
  codex = { id: "codex", name: "Codex", home: join(folder, ".codex") };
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

const options = (extra = {}) => ({ agents: [claude, codex], fetch: async () => skill, interactive: false, ...extra });

describe("skill commands without a terminal", () => {
  test("install covers the agents found on this machine", async () => {
    mkdirSync(codex.home);
    await runSkillInstall(options());
    expect(await Bun.file(skillPath(codex)).text()).toBe(skill.text);
    expect(existsSync(skillPath(claude))).toBe(false);
    expect(output.join("")).toContain("Codex: installed at");
  });

  test("install for a named agent works even before the agent has run", async () => {
    await runSkillInstall(options({ agent: "claude" }));
    expect(existsSync(skillPath(claude))).toBe(true);
  });

  test("install fails when no agent is found, or when GitHub cannot be read", async () => {
    await expect(runSkillInstall(options())).rejects.toThrow("No coding agent found");
    const offline = async (): Promise<PublishedSkill> => {
      throw new Error("offline");
    };
    await expect(runSkillInstall(options({ agent: "claude", fetch: offline }))).rejects.toThrow(
      "Could not read the skill from GitHub: offline",
    );
  });

  test("update replaces every out-of-date copy", async () => {
    for (const agent of [claude, codex]) await writeSkill(skillPath(agent), { text: "old", sha: blobSha("old") });
    await runSkillUpdate(options());
    for (const agent of [claude, codex]) expect(await skillStatus(skillPath(agent), skill.sha)).toBe("current");
    expect(output.join("")).toContain("Codex: updated.");
  });

  test("remove needs a named agent", async () => {
    await writeSkill(skillPath(claude), skill);
    await expect(runSkillRemove(options())).rejects.toThrow("Name the agent");
    await runSkillRemove(options({ agent: "claude" }));
    expect(existsSync(skillPath(claude))).toBe(false);
  });
});

describe("updateInstalledSkills", () => {
  test("updates out-of-date copies, leaves current ones, and does not install missing ones", async () => {
    mkdirSync(codex.home);
    await writeSkill(skillPath(claude), { text: "old", sha: blobSha("old") });
    const first = await updateInstalledSkills(options());
    expect(first.updated.map((agent) => agent.id)).toEqual(["claude"]);
    expect(first.current).toEqual([]);
    expect(await skillStatus(skillPath(claude), skill.sha)).toBe("current");
    expect(existsSync(skillPath(codex))).toBe(false);
    const second = await updateInstalledSkills(options());
    expect(second.updated).toEqual([]);
    expect(second.current.map((agent) => agent.id)).toEqual(["claude"]);
  });
});
