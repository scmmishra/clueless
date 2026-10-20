// Runs a gh command, with input on stdin, and returns its output. With timeoutMs, gh is killed when the time runs out,
// and the call fails.
export type GhRunner = (args: readonly string[], input?: string, options?: { timeoutMs?: number }) => Promise<string>;

export const runGh: GhRunner = async (args, input, options) => {
  const child = Bun.spawn(["gh", ...args], {
    stdin: input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
  });
  if (input !== undefined && child.stdin) {
    child.stdin.write(input);
    await child.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (child.signalCode) throw new Error(`gh ${args.slice(0, 2).join(" ")} was stopped: ${child.signalCode}`);
  if (exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
};
