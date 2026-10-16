import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Resolved from this module, so prompts load from the installed package, not the cwd.
export const PROMPTS_DIR = fileURLToPath(new URL("../prompts/", import.meta.url));
export const REVIEWERS_DIR = join(PROMPTS_DIR, "reviewers");
export const EXPERTS_DIR = join(PROMPTS_DIR, "experts");
export const BASE_PROMPT_PATH = join(EXPERTS_DIR, "base.md");
export const OUTPUT_CONTRACT_PATH = join(PROMPTS_DIR, "shared", "output-contract.md");
export const EXPERT_SYSTEM_FILE = "system.md";

const PROMPT_FILE_EXTENSION = ".md";
// License files ship next to the skill prompts but are not prompt text.
const NON_PROMPT_FILE_NAMES = new Set(["NOTICE", "CONTENT-LICENSE.md"]);

export type SkillPromptSource = {
  id: string;
  // Path of the skill entry file, relative to the skill directory.
  entry: string;
};

export function skillPromptDir(id: string): string {
  return join(REVIEWERS_DIR, id);
}

function isPromptFile(relativePath: string): boolean {
  const name = relativePath.split("/").at(-1) ?? "";
  return name.endsWith(PROMPT_FILE_EXTENSION) && !NON_PROMPT_FILE_NAMES.has(name);
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Returns the entry file first, then the other prompt files in path order.
export async function listSkillPromptFiles(source: SkillPromptSource): Promise<string[]> {
  const entries = await readdir(skillPromptDir(source.id), { recursive: true });
  const files = entries.map((entry) => entry.split(sep).join("/")).filter(isPromptFile);
  if (!files.includes(source.entry)) {
    throw new Error(`Skill ${source.id} has no entry file ${source.entry}`);
  }
  const rest = files.filter((file) => file !== source.entry).sort(compareCodePoints);
  return [source.entry, ...rest];
}

function renderPromptFile(path: string, content: string): string {
  return `<file path="${path}">\n${content.trimEnd()}\n</file>`;
}

export async function loadOutputContract(): Promise<string> {
  return readFile(OUTPUT_CONTRACT_PATH, "utf8");
}

// The skill's entry file and the guides it references, then the output contract.
export async function loadSkillPrompt(source: SkillPromptSource): Promise<string> {
  const dir = skillPromptDir(source.id);
  const files = await listSkillPromptFiles(source);
  const sections = await Promise.all(
    files.map(async (file) => renderPromptFile(file, await readFile(join(dir, file), "utf8"))),
  );
  const contract = await loadOutputContract();
  return `${[...sections, contract.trimEnd()].join("\n\n")}\n`;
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
