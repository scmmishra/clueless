import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { REVIEWERS, type Reviewer } from "../src/pipeline/reviewers.ts";
import { BASE_PROMPT_FILE, loadExpertFile, loadExpertPrompt, loadOutputContract } from "../src/prompts.ts";

// The tests read the prompt files from disk to check the copies inlined into src/prompts.ts.
const PROMPTS_DIR = join(import.meta.dir, "..", "prompts");

describe("expert prompts", () => {
  test("every expert folder belongs to a reviewer", async () => {
    const entries = await readdir(join(PROMPTS_DIR, "experts"), { withFileTypes: true });
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(folders.sort()).toEqual(REVIEWERS.map((reviewer) => reviewer.id).sort());
  });

  for (const expert of REVIEWERS) {
    test(`${expert.id} prompt is the base prompt, then the expert prompt, then the output contract`, async () => {
      const prompt = await loadExpertPrompt(expert.id, { withContract: true });
      const base = await readFile(join(PROMPTS_DIR, BASE_PROMPT_FILE), "utf8");
      const own = await loadExpertFile(expert.id, "system.md");
      const contract = await loadOutputContract();
      expect(prompt.startsWith(base.trimEnd())).toBe(true);
      expect(prompt).toContain(own.trimEnd());
      expect(prompt.trimEnd().endsWith(contract.trimEnd())).toBe(true);
    });
  }

  test("blind-first experts have both turn files", async () => {
    for (const expert of REVIEWERS.filter((reviewer: Reviewer) => reviewer.blindFirst)) {
      expect((await loadExpertFile(expert.id, "turn-1.md")).length).toBeGreaterThan(0);
      expect((await loadExpertFile(expert.id, "turn-2.md")).length).toBeGreaterThan(0);
    }
  });
});
