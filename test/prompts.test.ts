import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { TRACKS, type Reviewer } from "../src/pipeline/reviewers.ts";
import {
  BASE_PROMPT_PATH,
  listSkillPromptFiles,
  loadExpertFile,
  loadExpertPrompt,
  loadOutputContract,
  loadSkillPrompt,
  REVIEWERS_DIR,
} from "../src/prompts.ts";

const HEADER_PATTERN =
  /^<!--\nSource: https:\/\/github\.com\/\S+ @ [0-9a-f]{40}\nLicense: \S+, see prompts\/THIRD_PARTY_NOTICES\.md\nChanges: .+\n-->\n/;
// Shipped exactly as upstream ships it, so it has no header.
const UNHEADED_FILES = new Set(["software-design/NOTICE"]);

const reviewers = TRACKS.flatMap((track) => track.reviewers);
const skills = reviewers.flatMap((reviewer) =>
  reviewer.prompt.kind === "skill" ? [{ id: reviewer.id, entry: reviewer.prompt.entry }] : [],
);
const experts = reviewers.filter((reviewer) => reviewer.prompt.kind === "expert");

describe("skill prompts", () => {
  test("skill directories match the skill reviewer ids", async () => {
    const dirs = await readdir(REVIEWERS_DIR);
    expect(dirs.sort()).toEqual(skills.map((skill) => skill.id).sort());
  });

  for (const skill of skills) {
    test(`${skill.id} prompt starts with its entry file and ends with the output contract`, async () => {
      const prompt = await loadSkillPrompt(skill);
      const contract = await loadOutputContract();
      expect(prompt.startsWith(`<file path="${skill.entry}">\n`)).toBe(true);
      expect(prompt.trimEnd().endsWith(contract.trimEnd())).toBe(true);
    });

    test(`${skill.id} prompt files exclude license files`, async () => {
      const files = await listSkillPromptFiles(skill);
      expect(files[0]).toBe(skill.entry);
      expect(files.some((file) => file.endsWith("NOTICE") || file.endsWith("CONTENT-LICENSE.md"))).toBe(false);
    });
  }

  test("every copied skill file starts with a source header", async () => {
    const entries = await readdir(REVIEWERS_DIR, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const relativePath = file.slice(REVIEWERS_DIR.length).split(sep).filter(Boolean).join("/");
      if (UNHEADED_FILES.has(relativePath)) continue;
      expect({ file: relativePath, header: HEADER_PATTERN.test(await readFile(file, "utf8")) }).toEqual({
        file: relativePath,
        header: true,
      });
    }
  });
});

describe("expert prompts", () => {
  for (const expert of experts) {
    test(`${expert.id} prompt is the base prompt, then the expert prompt, then the output contract`, async () => {
      const prompt = await loadExpertPrompt(expert.id, { withContract: true });
      const base = await readFile(BASE_PROMPT_PATH, "utf8");
      const own = await loadExpertFile(expert.id, "system.md");
      const contract = await loadOutputContract();
      expect(prompt.startsWith(base.trimEnd())).toBe(true);
      expect(prompt).toContain(own.trimEnd());
      expect(prompt.trimEnd().endsWith(contract.trimEnd())).toBe(true);
    });
  }

  test("blind-first experts have both turn files", async () => {
    for (const expert of experts.filter((reviewer: Reviewer) => reviewer.blindFirst)) {
      expect((await loadExpertFile(expert.id, "turn-1.md")).length).toBeGreaterThan(0);
      expect((await loadExpertFile(expert.id, "turn-2.md")).length).toBeGreaterThan(0);
    }
  });
});
