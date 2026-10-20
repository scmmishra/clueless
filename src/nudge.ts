import { styleText } from "node:util";
import { describeSkill, type SkillState } from "./skill.ts";
import type { UpdateStatus } from "./update-check.ts";

// Nudges go to stderr, dimmed and indented, so they never mix with a report on stdout.
export function writeNudge(lines: readonly string[]): void {
  if (lines.length === 0) return;
  const text = lines.map((line) => `  ${line}`).join("\n");
  process.stderr.write(`\n${styleText("dim", text, { stream: process.stderr })}\n`);
}

// After an upgrade, a missing skill is offered too. After a review it is not, because a review is not the moment to
// push an install.
export function skillNudge(state: SkillState | undefined, offerInstall: boolean): string[] {
  if (state?.status === "outdated" || (state?.status === "missing" && offerInstall)) return [describeSkill(state)];
  return [];
}

export function updateNudge(status: UpdateStatus | undefined): string[] {
  if (!status) return [];
  return [
    ...(status.newer ? [`Clueless ${status.newer} is available. Run clueless upgrade to install it.`] : []),
    ...skillNudge(status.skill, false),
  ];
}
