import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

// Folders under prompts/ that sessions read. The READMEs and notices next to them are not prompt text.
const PROMPT_FOLDERS = ["reviewers", "experts", "shared"];

// Runs as a Bun macro, so the prompt text is inlined at build time and the compiled binary needs no prompts folder.
// Keys are paths relative to prompts/, with forward slashes.
export function readPromptFiles(): Record<string, string> {
  const root = join(import.meta.dir, "..", "prompts");
  const files: Record<string, string> = {};
  for (const folder of PROMPT_FOLDERS) {
    for (const entry of readdirSync(join(root, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      files[path.slice(root.length + 1).split(sep).join("/")] = readFileSync(path, "utf8");
    }
  }
  return files;
}
