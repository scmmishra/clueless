export function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

// Costs come from Claude Code and are estimates, not billing figures.
export function formatCost(usd: number): string {
  return `~$${usd.toFixed(2)}`;
}
