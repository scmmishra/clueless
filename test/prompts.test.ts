import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { EXPERTS } from "../src/pipeline/reviewers.ts";
import { BASE_PROMPT_PATH, EXPERTS_DIR, loadExpertFile, loadExpertPrompt, loadOutputContract } from "../src/prompts.ts";

describe("expert prompts", () => {
  test("expert directories match the expert ids", async () => {
    const entries = await readdir(EXPERTS_DIR, { withFileTypes: true });
    const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(dirs.sort()).toEqual(EXPERTS.map((expert) => expert.id).sort());
  });

  for (const expert of EXPERTS) {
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
    for (const expert of EXPERTS.filter((entry) => entry.blindFirst)) {
      expect((await loadExpertFile(expert.id, "turn-1.md")).length).toBeGreaterThan(0);
      expect((await loadExpertFile(expert.id, "turn-2.md")).length).toBeGreaterThan(0);
    }
  });
});
