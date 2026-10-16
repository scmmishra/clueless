import { join } from "node:path";
import { isInsideDir } from "../agent.ts";
import type { Finding } from "../schema.ts";

// Returns a note when the finding cites a file or line range that the snapshot does not have.
export async function checkLocation(snapshotDir: string, finding: Finding): Promise<string | undefined> {
  if (!isInsideDir(snapshotDir, finding.file)) return "file is outside the repository";
  const file = Bun.file(join(snapshotDir, finding.file));
  if (!(await file.exists())) return "file is not in the reviewed snapshot";
  const text = await file.text();
  const lineCount = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (finding.lines.end > lineCount) return `file has ${lineCount} lines, so this range may be wrong`;
  return undefined;
}
