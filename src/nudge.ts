import { styleText } from "node:util";
import { skillAdvice, type AgentSkillState, type SkillStatus } from "./skill.ts";
import type { UpdateStatus } from "./update-check.ts";

// Nudges go to stderr, dimmed and indented, so they never mix with a report on stdout. plain leaves them undimmed.
export function writeNudge(lines: readonly string[], options: { plain?: boolean } = {}): void {
  if (lines.length === 0) return;
  const text = lines.map((line) => `  ${line}`).join("\n");
  process.stderr.write(`\n${options.plain ? text : styleText("dim", text, { stream: process.stderr })}\n`);
}

// After an upgrade, agents without the skill are offered it too. After a review they are not, because a review is not
// the moment to push an install.
export function skillNudge(states: readonly AgentSkillState[] | undefined, offerInstall: boolean): string[] {
  const agentsIn = (status: SkillStatus) =>
    (states ?? []).filter((state) => state.status === status).map((state) => state.agent);
  const outdated = agentsIn("outdated");
  const missing = offerInstall ? agentsIn("missing") : [];
  return [
    ...(outdated.length > 0 ? [skillAdvice("outdated", outdated)] : []),
    ...(missing.length > 0 ? [skillAdvice("missing", missing)] : []),
  ];
}

export function updateNudge(status: UpdateStatus | undefined): string[] {
  if (!status) return [];
  return [
    ...(status.newer ? [`Clueless ${status.newer} is available. Run clueless upgrade to install it.`] : []),
    ...skillNudge(status.skills, false),
  ];
}
