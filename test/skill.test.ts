import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installSkill, removeSkill, skillState, updateSkill, type SkillTarget } from "../src/skill.ts";

let folder: string;
let target: SkillTarget;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-skill-test-"));
  target = { path: join(folder, "skills", "clueless", "SKILL.md"), text: "# Clueless\n\nNew text.\n", version: "0.2.5" };
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("agent skill", () => {
  test("installs a stamped copy that reads as current", async () => {
    expect(await skillState(target)).toEqual({ status: "missing" });
    await installSkill(target);
    expect(await Bun.file(target.path).text()).toBe("# Clueless\n\nNew text.\n\n<!-- clueless 0.2.5 -->\n");
    expect(await skillState(target)).toEqual({ status: "current", version: "0.2.5" });
    await expect(installSkill(target)).rejects.toThrow("already installed");
  });

  test("an older copy with other text is outdated, and update replaces it", async () => {
    await installSkill({ ...target, text: "# Clueless\n\nOld text.\n", version: "0.2.4" });
    expect(await skillState(target)).toEqual({ status: "outdated", version: "0.2.4" });
    expect(await updateSkill(target)).toContain("(0.2.4 → 0.2.5)");
    expect(await skillState(target)).toEqual({ status: "current", version: "0.2.5" });
  });

  test("an older copy with the same text is current", async () => {
    await installSkill({ ...target, version: "0.2.4" });
    expect(await skillState(target)).toEqual({ status: "current", version: "0.2.4" });
    expect(await updateSkill(target)).toContain("up to date");
  });

  test("a copy without a stamp, from the old install command, is outdated when its text differs", async () => {
    await Bun.write(target.path, "# Clueless\n\nOld text.\n");
    expect(await skillState(target)).toEqual({ status: "outdated" });
    await Bun.write(target.path, target.text);
    expect(await skillState(target)).toEqual({ status: "current" });
  });

  test("a copy the user edited after this version installed it is current", async () => {
    await installSkill(target);
    await Bun.write(target.path, (await Bun.file(target.path).text()).replace("New text.", "My text."));
    expect(await skillState(target)).toMatchObject({ status: "current" });
  });

  test("update needs an installed skill", async () => {
    await expect(updateSkill(target)).rejects.toThrow("not installed");
  });

  test("remove deletes the skill and its empty folder", async () => {
    await installSkill(target);
    await removeSkill(target);
    expect(existsSync(dirname(target.path))).toBe(false);
    expect(await removeSkill(target)).toBe("The agent skill is not installed.");
  });

  test("remove keeps a folder that holds other files", async () => {
    await installSkill(target);
    await Bun.write(join(dirname(target.path), "notes.md"), "mine");
    await removeSkill(target);
    expect(existsSync(target.path)).toBe(false);
    expect(existsSync(join(dirname(target.path), "notes.md"))).toBe(true);
  });
});
