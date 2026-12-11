import { readPromptFiles } from "./prompt-files.ts" with { type: "macro" };

// Inlined at build time. See src/prompt-files.ts.
const PROMPT_FILES: Readonly<Record<string, string>> = readPromptFiles();

export const BASE_PROMPT_FILE = "experts/base.md";
export const OUTPUT_CONTRACT_FILE = "shared/output-contract.md";
export const SYNTHESIS_PROMPT_FILE = "shared/synthesis.md";
export const WRITING_RULES_FILE = "shared/writing.md";
export const EXPERT_SYSTEM_FILE = "system.md";
export const V2_BASE_PROMPT_FILE = "reviewers/base.md";
export const PLAN_PROMPT_FILE = "stages/plan.md";
export const DEDUPE_PROMPT_FILE = "stages/dedupe.md";
export const VERIFY_PROMPT_FILE = "stages/verify.md";

export type ReviewerLens = "correctness" | "contracts" | "structure";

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

export function loadExpertFile(expertId: string, file: string): string {
  return promptFile(`experts/${expertId}/${file}`);
}

export function loadBasePrompt(): string {
  return promptFile(BASE_PROMPT_FILE);
}

// The shared base prompt, then the expert's own prompt, then the output contract when the session reports findings.
export function loadExpertPrompt(expertId: string, options: { withContract: boolean }): string {
  const parts = [promptFile(BASE_PROMPT_FILE), loadExpertFile(expertId, EXPERT_SYSTEM_FILE)];
  if (options.withContract) parts.push(loadOutputContract());
  return `${parts.map((part) => part.trimEnd()).join("\n\n")}\n`;
}

export function loadV2BasePrompt(): string {
  return promptFile(V2_BASE_PROMPT_FILE);
}

export function loadReviewerPrompt(lens: ReviewerLens): string {
  return promptFile(`reviewers/${lens}.md`);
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
