import { styleText } from "node:util";
import type { SkillState } from "./skill.ts";
import type { UpdateStatus } from "./update-check.ts";

// Nudges go to stderr, dimmed and indented, so they never mix with a report on stdout.
export function writeNudge(lines: readonly string[]): void {
  if (lines.length === 0) return;
  const text = lines.map((line) => `  ${line}`).join("\n");
  process.stderr.write(`\n${styleText("dim", text, { stream: process.stderr })}\n`);
}

export function skillNudge(state: SkillState | undefined): string[] {
  if (state?.status === "missing") {
    return ["Clueless has an agent skill that lets Claude Code run reviews.", "Run clueless skill install to add it."];
  }
  if (state?.status === "outdated") {
    return ["The installed agent skill is from an older version.", "Run clueless skill update to update it."];
  }
  return [];
}

// After a review, only updates are mentioned. A user who has not installed the skill is not asked to here.
export function updateNudge(status: UpdateStatus | undefined): string[] {
  if (!status) return [];
  return [
    ...(status.newer ? [`Clueless ${status.newer} is available. Run clueless upgrade to install it.`] : []),
    ...(status.skill.status === "outdated" ? ["The agent skill is out of date. Run clueless skill update."] : []),
  ];
}
