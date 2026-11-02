import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

// Null effort means the model does not support effort.
export function formatModelEffort(model: string, effort: EffortLevel | null | undefined): string {
  return `${model} · ${effort ? `${effort} effort` : "effort not supported"}`;
}

const TOKEN_UNITS = [
  { size: 1_000_000, suffix: "M" },
  { size: 1_000, suffix: "k" },
];

// Rounds to one decimal in thousands or millions, such as 1.2M tokens.
export function formatTokens(count: number): string {
  const unit = TOKEN_UNITS.find((entry) => count >= entry.size);
  if (!unit) return `${count} tokens`;
  return `${Number((count / unit.size).toFixed(1))}${unit.suffix} tokens`;
}

// Undefined when any entry has no cost, such as a Codex session.
export function sumCosts(entries: readonly { costUsd?: number }[]): number | undefined {
  let total = 0;
  for (const entry of entries) {
    if (entry.costUsd === undefined) return undefined;
    total += entry.costUsd;
  }
  return total;
}

// Costs come from Claude Code and are estimates, not billing figures.
export function formatCost(usd: number): string {
  return `~$${usd.toFixed(2)}`;
}
