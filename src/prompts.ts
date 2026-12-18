import { readPromptFiles } from "./prompt-files.ts" with { type: "macro" };
import type { SecurityFocusId } from "./schema.ts";

// Inlined at build time. See src/prompt-files.ts.
const PROMPT_FILES: Readonly<Record<string, string>> = readPromptFiles();

export const BASE_PROMPT_FILE = "reviewers/base.md";
export const OUTPUT_CONTRACT_FILE = "shared/output-contract.md";
export const SYNTHESIS_PROMPT_FILE = "shared/synthesis.md";
export const WRITING_RULES_FILE = "shared/writing.md";
export const PLAN_PROMPT_FILE = "stages/plan.md";
export const DEDUPE_PROMPT_FILE = "stages/dedupe.md";
export const VERIFY_PROMPT_FILE = "stages/verify.md";

export type ReviewerLens = "correctness" | "contracts" | "security" | "concurrency" | "structure";

function promptFile(path: string): string {
  const content = PROMPT_FILES[path];
  if (content === undefined) throw new Error(`Prompt file prompts/${path} is missing.`);
  return content;
}

export function loadOutputContract(): string {
  return promptFile(OUTPUT_CONTRACT_FILE);
}

// Plain-English rules for every session whose text reaches the report.
export function loadWritingRules(): string {
  return promptFile(WRITING_RULES_FILE);
}

export function loadSynthesisPrompt(): string {
  return promptFile(SYNTHESIS_PROMPT_FILE);
}

// The base prompt every lens shares, before its own reviewers/<lens>.md.
export function loadBasePrompt(): string {
  return promptFile(BASE_PROMPT_FILE);
}

export function loadReviewerPrompt(lens: ReviewerLens): string {
  return promptFile(`reviewers/${lens}.md`);
}

export function loadSecurityFocusPrompt(area: SecurityFocusId): string {
  return promptFile(`reviewers/security/${area}.md`);
}

export function loadPlanPrompt(): string {
  return promptFile(PLAN_PROMPT_FILE);
}

export function loadDedupePrompt(): string {
  return promptFile(DEDUPE_PROMPT_FILE);
}

export function loadVerifyPrompt(): string {
  return promptFile(VERIFY_PROMPT_FILE);
}
