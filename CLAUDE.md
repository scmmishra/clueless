# Clueless

Clueless is a Bun and TypeScript code review CLI for a committed git branch. It plans the review, runs Claude Agent SDK lenses, merges and verifies their findings, and writes a Markdown or YAML report. The README covers usage. This file covers how we develop it.

## Commands

- `bun test` runs the tests. `bun run typecheck` runs the type check. Run both before every commit.
- `bun --no-env-file <clueless>/src/cli.ts review <branch> <base>` runs a review from source, from inside the repo under review. Bun reads `.env` from the working directory, and an `ANTHROPIC_API_KEY` there would override Claude Code's login. `--no-env-file` stops that.
- `--debug` runs every session on Haiku at the lowest effort. Use it to test the pipeline, not to judge review quality.
- `--only <lens>` runs some of the lenses. `--keep-sessions` keeps transcripts in `~/.claude/projects`.
- `bun run build` compiles the binary into `dist/`.

## Layout

- `src/cli.ts` holds the commands and the review flow.
- `src/pipeline/` holds the steps in order:
  - `prepare.ts` exports the snapshots and the diff. `sources.ts` holds what sessions can read besides the snapshot.
  - `plan.ts` infers the intent, lists the constraints and repo rules, and groups the changed files into slices.
  - `lenses.ts` runs the review lenses: `correctness` and `contracts` per slice, conditional `security` and `concurrency` per slice when triggered by the plan, and `structure` across the branch.
  - `dedupe.ts` merges findings that describe the same problem into candidates.
  - `verify.ts` runs read-only verifiers that keep, narrow, or drop each candidate and set its priority.
  - `synthesis.ts` looks for one cause behind three or more verified findings.
- `src/agent.ts` runs every model session. Reviewers get read-only tools, checked by `canUseTool`, and no user settings or MCP config.
- `src/history.ts` stores runs, plans, sessions, findings, groups and labels in `~/.clueless/history.sqlite`.
- `src/report.ts` renders the report. `src/progress.ts` draws the terminal board.
- `prompts/reviewers/` holds the lens prompts and their shared base. `prompts/stages/` holds the plan, dedupe and verify prompts. `prompts/shared/` holds the output contract, the synthesis prompt and the writing rules. `prompts/README.md` explains how a prompt is built.
- `skills/clueless/SKILL.md` is the agent skill. Agents read it from `main` on GitHub, so a skill fix ships without a release.
- `notes/` is local and ignored by git.

## Working style

- The user often discusses before deciding. Do not implement until the user asks for it.
- Ask before running experiments the user did not request. Reviews cost money, so state the expected cost first.
- Prefer Bun built-ins, then small modern libraries. Offer options before adding a dependency.
- Match the surrounding code: its comment density, naming and idiom. Comments say why, not what.

## Prompts

- Three always-on lenses review the code (`correctness`, `contracts` and `structure`), plus two conditional per-slice lenses (`security` and `concurrency`). Three stage prompts run around them: `plan`, `dedupe` and `verify`.
- Lenses overlap on purpose. Each is another chance to catch an issue, and dedupe merges duplicates. Do not add handoffs that tell a lens to leave a topic to another.
- Say what to look for. Do not write step-by-step methods, unless a test shows a step is needed.
- Keep examples out of prompts, or take them from domains unrelated to any benchmark branch. An example close to a known answer makes a benchmark prove nothing.
- Write plain sentences: one fact per sentence, active voice, no semicolons, no metaphors.
- When you add a lens or change a lens's concern, update the "Other lenses" section in every lens prompt, `LENSES` in `src/pipeline/lenses.ts`, the READMEs, the skill, and the lens tests.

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
