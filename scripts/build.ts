// Compiles Clueless ahead of time into one executable for Apple Silicon Macs. Bun only compiles ahead of time for the
// platform it runs on, so this needs an Apple Silicon Mac.
// The binary embeds the prompts and uses the Claude Code installed on the user's PATH.
import { $ } from "bun";
import { join } from "node:path";

const TARGET = "bun-darwin-arm64";
const OUTFILE = "dist/clueless-darwin-arm64";

$.cwd(join(import.meta.dir, ".."));

const commit = (await $`git rev-parse HEAD`.text()).trim();
const dirty = (await $`git status --porcelain --untracked-files=no`.text()).trim().length > 0;

// Do not autoload .env or bunfig.toml from the repository under review. A project's ANTHROPIC_API_KEY would override
// Claude Code's own auth.
await $`${process.execPath} compile src/cli.ts --trim --target=${TARGET} --outfile=${OUTFILE} --asset=prompts --no-compile-autoload-dotenv --no-compile-autoload-bunfig --define=${`process.env.CLUELESS_BUILD_COMMIT=${JSON.stringify(commit)}`} --define=${`process.env.CLUELESS_BUILD_DIRTY=${JSON.stringify(String(dirty))}`}`;

console.log(`Built ${OUTFILE} from ${commit.slice(0, 7)}${dirty ? " with uncommitted changes" : ""}.`);
