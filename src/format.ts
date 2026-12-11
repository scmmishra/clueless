import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export function plural(count: number, noun: string): string {
  return `${count} ${nounFor(count, noun)}`;
}

// The noun alone, for a count shown in its own column.
export function nounFor(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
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

// Costs come from Claude Code and are estimates, not billing figures.
export function formatCost(usd: number): string {
  return `~$${usd.toFixed(2)}`;
}
