import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { SKILL_REVIEWERS } from "../src/pipeline/reviewers.ts";
import {
  listReviewerPromptFiles,
  loadOutputContract,
  loadReviewerPrompt,
  REVIEWERS_DIR,
} from "../src/prompts.ts";

const HEADER_PATTERN =
  /^<!--\nSource: https:\/\/github\.com\/\S+ @ [0-9a-f]{40}\nLicense: \S+, see prompts\/THIRD_PARTY_NOTICES\.md\nChanges: .+\n-->\n/;
// Shipped exactly as upstream ships it, so it has no header.
const UNHEADED_FILES = new Set(["software-design/NOTICE"]);

describe("reviewer prompts", () => {
  test("reviewer directories match the reviewer ids", async () => {
    const dirs = await readdir(REVIEWERS_DIR);
    expect(dirs.sort()).toEqual(SKILL_REVIEWERS.map((reviewer) => reviewer.id).sort());
  });

  for (const reviewer of SKILL_REVIEWERS) {
    test(`${reviewer.id} prompt starts with its entry file and ends with the output contract`, async () => {
      const prompt = await loadReviewerPrompt(reviewer);
      const contract = await loadOutputContract();
      expect(prompt.trim().length).toBeGreaterThan(contract.trim().length);
      expect(prompt.startsWith(`<file path="${reviewer.entry}">\n`)).toBe(true);
      expect(prompt.trimEnd().endsWith(contract.trimEnd())).toBe(true);
    });

    test(`${reviewer.id} prompt files exclude license files`, async () => {
      const files = await listReviewerPromptFiles(reviewer);
      expect(files[0]).toBe(reviewer.entry);
      expect(files.some((file) => file.endsWith("NOTICE") || file.endsWith("CONTENT-LICENSE.md"))).toBe(
        false,
      );
    });
  }

  test("every copied file starts with a source header", async () => {
    const entries = await readdir(REVIEWERS_DIR, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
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
