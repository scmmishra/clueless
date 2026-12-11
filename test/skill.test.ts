import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GhRunner } from "../src/gh.ts";
import {
  AGENTS,
  agentSkillStates,
  blobSha,
  deleteSkill,
  fetchSkill,
  skillAdvice,
  skillPath,
  skillStatus,
  skillStatusLine,
  writeSkill,
  type PublishedSkill,
  type SkillAgent,
} from "../src/skill.ts";

let folder: string;
let claude: SkillAgent;
let codex: SkillAgent;
const skill: PublishedSkill = { text: "# Clueless\n\nNew text.\n", sha: blobSha("# Clueless\n\nNew text.\n") };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-skill-test-"));
  claude = { id: "claude", name: "Claude Code", home: join(folder, ".claude") };
  codex = { id: "codex", name: "Codex", home: join(folder, ".codex") };
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("published skill", () => {
  test("blobSha matches git hash-object", () => {
    expect(blobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  test("fetchSkill reads the file and its SHA from main", async () => {
    let call: readonly string[] = [];
    const gh: GhRunner = async (args) => {
      call = args;
      return JSON.stringify({ sha: "abc", content: Buffer.from("# Skill\n").toString("base64") });
    };
    expect(await fetchSkill(gh)).toEqual({ text: "# Skill\n", sha: "abc" });
    expect(call[1]).toBe("repos/scmmishra/clueless/contents/skills/clueless/SKILL.md?ref=main");
  });
});

describe("agents", () => {
  test("Antigravity reads skills from ~/.gemini/antigravity/skills", () => {
    const antigravity = AGENTS.find((agent) => agent.id === "antigravity");
    expect(antigravity && skillPath(antigravity)).toBe(join(homedir(), ".gemini", "antigravity", "skills", "clueless", "SKILL.md"));
  });
});

describe("skill status", () => {
  test("a written copy is current, and a different one is outdated", async () => {
    const path = skillPath(claude);
    expect(await skillStatus(path, skill.sha)).toBe("missing");
    await writeSkill(path, skill);
    expect(await Bun.file(path).text()).toBe(skill.text);
    expect(await skillStatus(path, skill.sha)).toBe("current");
    expect(await skillStatus(path, blobSha("# Clueless\n\nNewer text.\n"))).toBe("outdated");
  });

  test("an installed copy is unchecked without the published SHA", async () => {
    await writeSkill(skillPath(claude), skill);
    expect(await skillStatus(skillPath(claude), undefined)).toBe("unchecked");
  });

  test("lists agents found on this machine, and agents that have the skill", async () => {
    expect(await agentSkillStates(skill.sha, [claude, codex])).toEqual([]);
    mkdirSync(codex.home);
    expect(await agentSkillStates(skill.sha, [claude, codex])).toEqual([{ agent: "codex", status: "missing" }]);
    await writeSkill(skillPath(claude), skill);
    expect(await agentSkillStates(skill.sha, [claude, codex])).toEqual([
      { agent: "claude", status: "current" },
      { agent: "codex", status: "missing" },
    ]);
  });
});

describe("deleteSkill", () => {
  test("deletes the skill and its empty folder", async () => {
    await writeSkill(skillPath(claude), skill);
    await deleteSkill(skillPath(claude));
    expect(existsSync(dirname(skillPath(claude)))).toBe(false);
    await deleteSkill(skillPath(claude));
  });

  test("keeps a folder that holds other files", async () => {
    await writeSkill(skillPath(claude), skill);
    await Bun.write(join(dirname(skillPath(claude)), "notes.md"), "mine");
    await deleteSkill(skillPath(claude));
    expect(existsSync(skillPath(claude))).toBe(false);
    expect(existsSync(join(dirname(skillPath(claude)), "notes.md"))).toBe(true);
  });
});

describe("skill wording", () => {
  test("names the agents and the command to run", () => {
    expect(skillAdvice("outdated", ["codex"])).toBe("The agent skill is out of date for Codex. Run clueless skill update.");
    expect(skillAdvice("missing", ["claude", "codex"])).toBe(
      "The agent skill is not installed for Claude Code and Codex. Run clueless skill install.",
    );
  });

  test("prints one status line per agent", () => {
    expect(skillStatusLine({ agent: "claude", status: "current" })).toBe("Claude Code  up to date");
    expect(skillStatusLine({ agent: "codex", status: "outdated" })).toBe(
      "Codex        out of date · run clueless skill update",
    );
    expect(skillStatusLine({ agent: "codex", status: "unchecked" })).toBe(
      "Codex        installed, could not check for updates",
    );
  });
});
