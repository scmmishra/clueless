import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolved from this module, so prompts load from the installed package, not the cwd.
export const PROMPTS_DIR = fileURLToPath(new URL("../prompts/", import.meta.url));
export const EXPERTS_DIR = join(PROMPTS_DIR, "experts");
export const BASE_PROMPT_PATH = join(EXPERTS_DIR, "base.md");
export const OUTPUT_CONTRACT_PATH = join(PROMPTS_DIR, "shared", "output-contract.md");
export const EXPERT_SYSTEM_FILE = "system.md";

export async function loadOutputContract(): Promise<string> {
  return readFile(OUTPUT_CONTRACT_PATH, "utf8");
}

export async function loadExpertFile(expertId: string, file: string): Promise<string> {
  return readFile(join(EXPERTS_DIR, expertId, file), "utf8");
}

// The shared base prompt, then the expert's own prompt, then the output contract when the session reports findings.
export async function loadExpertPrompt(expertId: string, options: { withContract: boolean }): Promise<string> {
  const parts = [await readFile(BASE_PROMPT_PATH, "utf8"), await loadExpertFile(expertId, EXPERT_SYSTEM_FILE)];
  if (options.withContract) parts.push(await loadOutputContract());
  return `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;
}
