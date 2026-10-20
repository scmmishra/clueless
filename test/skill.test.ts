import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentSkillStates,
  deleteSkill,
  skillAdvice,
  skillState,
  skillStatusLine,
  skillTarget,
  writeSkill,
  type BundledSkill,
  type SkillAgent,
  type SkillTarget,
} from "../src/skill.ts";

let folder: string;
let claude: SkillAgent;
let codex: SkillAgent;
const bundled: BundledSkill = { text: "# Clueless\n\nNew text.\n", version: "0.2.5" };
let target: SkillTarget;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-skill-test-"));
  claude = { id: "claude", name: "Claude Code", home: join(folder, ".claude") };
  codex = { id: "codex", name: "Codex", home: join(folder, ".codex") };
  target = skillTarget(claude, bundled);
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("skill state", () => {
  test("a written copy is stamped and reads as current", async () => {
    expect(await skillState(target)).toEqual({ status: "missing" });
    await writeSkill(target);
    expect(target.path).toBe(join(folder, ".claude", "skills", "clueless", "SKILL.md"));
    expect(await Bun.file(target.path).text()).toBe("# Clueless\n\nNew text.\n\n<!-- clueless 0.2.5 -->\n");
    expect(await skillState(target)).toEqual({ status: "current", version: "0.2.5" });
  });

  test("an older copy with other text is outdated", async () => {
    await writeSkill({ ...target, text: "# Clueless\n\nOld text.\n", version: "0.2.4" });
    expect(await skillState(target)).toEqual({ status: "outdated", version: "0.2.4" });
  });

  test("an older copy with the same text is current", async () => {
    await writeSkill({ ...target, version: "0.2.4" });
    expect(await skillState(target)).toEqual({ status: "current", version: "0.2.4" });
  });

  test("a copy without a stamp, from the old install command, is outdated when its text differs", async () => {
    await Bun.write(target.path, "# Clueless\n\nOld text.\n");
    expect(await skillState(target)).toEqual({ status: "outdated" });
    await Bun.write(target.path, bundled.text);
    expect(await skillState(target)).toEqual({ status: "current" });
  });

  test("a copy the user edited after this version installed it is current", async () => {
    await writeSkill(target);
    await Bun.write(target.path, (await Bun.file(target.path).text()).replace("New text.", "My text."));
    expect(await skillState(target)).toMatchObject({ status: "current" });
  });

  test("lists agents found on this machine, and agents that have the skill", async () => {
    expect(await agentSkillStates([claude, codex], bundled)).toEqual([]);
    mkdirSync(codex.home);
    expect(await agentSkillStates([claude, codex], bundled)).toEqual([{ agent: "codex", status: "missing" }]);
    await writeSkill(target);
    expect(await agentSkillStates([claude, codex], bundled)).toEqual([
      { agent: "claude", status: "current", version: "0.2.5" },
      { agent: "codex", status: "missing" },
    ]);
  });
});

describe("deleteSkill", () => {
  test("deletes the skill and its empty folder", async () => {
    await writeSkill(target);
    await deleteSkill(target);
    expect(existsSync(dirname(target.path))).toBe(false);
    await deleteSkill(target);
  });

  test("keeps a folder that holds other files", async () => {
    await writeSkill(target);
    await Bun.write(join(dirname(target.path), "notes.md"), "mine");
    await deleteSkill(target);
    expect(existsSync(target.path)).toBe(false);
    expect(existsSync(join(dirname(target.path), "notes.md"))).toBe(true);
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
    expect(skillStatusLine({ agent: "claude", status: "current", version: "0.2.5" })).toBe(
      "Claude Code  up to date · installed by Clueless 0.2.5",
    );
    expect(skillStatusLine({ agent: "codex", status: "outdated" })).toBe(
      "Codex        out of date · installed by an unknown version · run clueless skill update",
    );
    expect(skillStatusLine({ agent: "codex", status: "missing" })).toBe(
      "Codex        not installed · run clueless skill install",
    );
  });
});
