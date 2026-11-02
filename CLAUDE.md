# Clueless

Clueless is a Bun and TypeScript CLI that reviews a committed git branch. It runs a panel of Claude Agent SDK reviewers, groups their findings, and writes a Markdown or YAML report. The README covers usage. This file covers how we develop it.

## Commands

- `bun test` runs the tests. `bun run typecheck` runs the type check. Run both before every commit.
- `bun src/cli.ts review <branch> <base>` runs a review from source, from inside the repo under review.
- `--debug` runs every session on Haiku at the lowest effort. Use it to test the pipeline, not to judge review quality.
- `--only <reviewer>` runs part of the panel. `--keep-sessions` keeps transcripts in `~/.claude/projects`.
- `bun run build` compiles the binary into `dist/`.

## Layout

- `src/cli.ts` holds the commands and the review flow.
- `src/pipeline/` holds the steps in order: `prepare` (snapshots and diff), `intent`, `reviewers`, `compile`, `synthesis`. `sources.ts` holds what reviewers can read besides the snapshot.
- `src/agent.ts` runs every model session. Reviewers get read-only tools, checked by `canUseTool`, and no user settings or MCP config.
- `src/codex.ts` runs a session on the Codex CLI when the model is a Codex model ID. Its sandbox does not confine reads, and its sessions get no git history tools.
- `src/history.ts` stores runs, sessions, findings, groups and labels in `~/.clueless/history.sqlite`.
- `src/report.ts` renders the report. `src/progress.ts` draws the terminal board.
- `prompts/` holds the reviewer prompts. `prompts/README.md` explains how a prompt is built.
- `skills/clueless/SKILL.md` is the agent skill. Agents read it from `main` on GitHub, so a skill fix ships without a release.
- `notes/` is local and ignored by git.

## Working style

- The user often discusses before deciding. Do not implement until the user asks for it.
- Ask before running experiments the user did not request. Reviews cost money, so state the expected cost first.
- Prefer Bun built-ins, then small modern libraries. Offer options before adding a dependency.
- Match the surrounding code: its comment density, naming and idiom. Comments say why, not what.

## Prompts

- Reviewers overlap on purpose. Each is another chance to catch an issue, and compile merges duplicates. Do not add handoffs that tell a reviewer to leave a topic to another.
- Say what to look for. Do not write step-by-step methods, unless a test shows a step is needed.
- Keep examples out of prompts, or take them from domains unrelated to any benchmark branch. An example close to a known answer makes a benchmark prove nothing.
- Write plain sentences: one fact per sentence, active voice, no semicolons, no metaphors.
- When you add a reviewer or change a reviewer's concern, update the "Other reviewers go deeper on…" roster in every prompt, the READMEs, the skill, and the reviewer count in the tests.

## Measuring a change

- Test prompt and pipeline changes on real branches with a known answer: a bug that a later fix PR corrected. Compare with earlier runs on the same commits.
- Run each branch more than once. Results vary between runs, and one run is a hint, not a result.
- Check whether a catch came from the change. Read the finding's evidence and the session transcript.
- Report cost, time and finding count next to catches. More findings is not better on its own.
- Guard against overfitting. Do not tune a prompt until one branch passes. Measure on branches not used for tuning.

## Git and releases

- Use conventional commits. Never add a co-author. A commit body explains why, not what.
- Do not commit or push unless the user asks. Commit to `main`. Use a branch and a PR only when the user asks for one.
- PR descriptions never hard-wrap lines.
- Merge PRs with a rebase merge.
- A push to `main` with a new `package.json` version builds the binary and creates a GitHub release. Bump the version in its own commit, `chore: bump version to x.y.z`, only when the user asks for a release.
