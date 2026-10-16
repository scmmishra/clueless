import { readPromptFiles } from "./prompt-files.ts" with { type: "macro" };

// Inlined at build time. See src/prompt-files.ts.
const PROMPT_FILES: Readonly<Record<string, string>> = readPromptFiles();

export const BASE_PROMPT_FILE = "experts/base.md";
export const OUTPUT_CONTRACT_FILE = "shared/output-contract.md";
export const EXPERT_SYSTEM_FILE = "system.md";

const PROMPT_FILE_EXTENSION = ".md";
// License files ship next to the skill prompts but are not prompt text.
const NON_PROMPT_FILE_NAMES = new Set(["NOTICE", "CONTENT-LICENSE.md"]);

export type SkillPromptSource = {
  id: string;
  // Path of the skill entry file, relative to the skill directory.
  entry: string;
};

function promptFile(path: string): string {
  const content = PROMPT_FILES[path];
  if (content === undefined) throw new Error(`Prompt file prompts/${path} is missing.`);
  return content;
}

function isPromptFile(relativePath: string): boolean {
  const name = relativePath.split("/").at(-1) ?? "";
  return name.endsWith(PROMPT_FILE_EXTENSION) && !NON_PROMPT_FILE_NAMES.has(name);
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Returns the entry file first, then the other prompt files in path order.
export function listSkillPromptFiles(source: SkillPromptSource): string[] {
  const prefix = `reviewers/${source.id}/`;
  const files = Object.keys(PROMPT_FILES)
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length))
    .filter(isPromptFile);
  if (!files.includes(source.entry)) {
    throw new Error(`Skill ${source.id} has no entry file ${source.entry}`);
  }
  const rest = files.filter((file) => file !== source.entry).sort(compareCodePoints);
  return [source.entry, ...rest];
}

function renderPromptFile(path: string, content: string): string {
  return `<file path="${path}">\n${content.trimEnd()}\n</file>`;
}

export function loadOutputContract(): string {
  return promptFile(OUTPUT_CONTRACT_FILE);
}

// The skill's entry file and the guides it references, then the output contract.
export function loadSkillPrompt(source: SkillPromptSource): string {
  const sections = listSkillPromptFiles(source).map((file) =>
    renderPromptFile(file, promptFile(`reviewers/${source.id}/${file}`)),
  );
  return `${[...sections, loadOutputContract().trimEnd()].join("\n\n")}\n`;
}

export function loadExpertFile(expertId: string, file: string): string {
  return promptFile(`experts/${expertId}/${file}`);
}

// The shared base prompt, then the expert's own prompt, then the output contract when the session reports findings.
export function loadExpertPrompt(expertId: string, options: { withContract: boolean }): string {
  const parts = [promptFile(BASE_PROMPT_FILE), loadExpertFile(expertId, EXPERT_SYSTEM_FILE)];
  if (options.withContract) parts.push(loadOutputContract());
  return `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;
}
