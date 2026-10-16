import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Resolved from this module, so prompts load from the installed package, not the cwd.
export const PROMPTS_DIR = fileURLToPath(new URL("../prompts/", import.meta.url));
export const REVIEWERS_DIR = join(PROMPTS_DIR, "reviewers");
export const OUTPUT_CONTRACT_PATH = join(PROMPTS_DIR, "shared", "output-contract.md");

const PROMPT_FILE_EXTENSION = ".md";
// License files ship next to the prompts but are not prompt text.
const NON_PROMPT_FILE_NAMES = new Set(["NOTICE", "CONTENT-LICENSE.md"]);

export type ReviewerPromptSource = {
  id: string;
  // Path of the skill entry file, relative to the reviewer directory.
  entry: string;
};

export function reviewerPromptDir(id: string): string {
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
export async function listReviewerPromptFiles(source: ReviewerPromptSource): Promise<string[]> {
  const entries = await readdir(reviewerPromptDir(source.id), { recursive: true });
  const files = entries.map((entry) => entry.split(sep).join("/")).filter(isPromptFile);
  if (!files.includes(source.entry)) {
    throw new Error(`Reviewer ${source.id} has no entry file ${source.entry}`);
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

export async function loadReviewerPrompt(source: ReviewerPromptSource): Promise<string> {
  const dir = reviewerPromptDir(source.id);
  const files = await listReviewerPromptFiles(source);
  const sections = await Promise.all(
    files.map(async (file) => renderPromptFile(file, await readFile(join(dir, file), "utf8"))),
  );
  const contract = await loadOutputContract();
  return `${[...sections, contract.trimEnd()].join("\n\n")}\n`;
}
