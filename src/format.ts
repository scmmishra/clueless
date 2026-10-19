import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

// Null effort means the model does not support effort.
export function formatModelEffort(model: string, effort: EffortLevel | null | undefined): string {
  return `${model} · ${effort ? `${effort} effort` : "effort not supported"}`;
}

// Costs come from Claude Code and are estimates, not billing figures.
export function formatCost(usd: number): string {
  return `~$${usd.toFixed(2)}`;
}
