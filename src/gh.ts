// Runs a gh command, with input on stdin, and returns its output.
export type GhRunner = (args: readonly string[], input?: string) => Promise<string>;

export const runGh: GhRunner = async (args, input) => {
  const child = Bun.spawn(["gh", ...args], { stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined && child.stdin) {
    child.stdin.write(input);
    await child.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
};
