# Clueless

Clueless is a code review agent for committed git branches and pull requests. It catches bugs, broken contracts, failure modes, and efficiency traps across every changed file, and surfaces grounded structure and reuse problems as a secondary signal. Read-only verifiers check every candidate finding against the codebase before writing the report, dropping false positives, intentional choices, and low-priority nits.

## Install and update

Needs an Apple Silicon Mac, Git, Claude Code (logged in), and the GitHub CLI (logged in).

```sh
curl -fsSL https://raw.githubusercontent.com/scmmishra/clueless/main/install.sh | bash
```

It installs to `~/.local/bin` unless you set `CLUELESS_INSTALL_DIR`.

Run `clueless upgrade` to replace the binary with the latest release and update every installed copy of the agent skill. After a review, Clueless checks GitHub at most once a day and tells you when a newer release or skill exists.

To let Claude Code, Codex or Antigravity run Clueless for you, install the agent skill. It tells the agent to ask before running a review, verify the findings against the code, and label them:

```sh
clueless skill install
```

Pass `--agent claude`, `--agent codex` or `--agent antigravity` to skip the interactive picker. The skill installs to `~/.claude/skills/clueless`, `~/.codex/skills/clueless` and `~/.gemini/antigravity/skills/clueless`. Reviews always run through Claude Code, so Codex and Antigravity users need Claude Code installed and logged in too.

The skill is read from `main` on GitHub, so skill updates need no new release. Use `clueless skill status`, `clueless skill update`, and `clueless skill remove` to manage installed copies.

## How it works

1. **Snapshot.** Exports the branch and its merge base into read-only snapshots with the diff, and locates installed dependency sources on this machine.
2. **Plan and slice.** Uses fast per-family orchestration (`sonnet` on Claude runs, `sol` on Codex-only runs, `carbon` on Antigravity-only runs) to infer intent from the pull request or `--intent`, read repo guidance files (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`) as constraints, and group every changed file into cohesive slices. Small branches get one slice. Large branches get several, each with its own slice diff so every file is read thoroughly.
3. **Review.** Runs three always-on lenses in parallel: `correctness` and `contracts` once per slice, plus `structure` once across the whole branch. When the plan flags a slice as touching security or concurrency/rollout surfaces, it also runs the conditional `security` and `concurrency` lenses on that slice. Pass multiple models to `--model` to run the full panel on each model in parallel. Every lens can read the branch snapshot, the merge base, git history (on Claude sessions), and installed dependency source.
4. **Dedupe and verify.** Merges duplicate candidates across lenses, slices, and models (`sonnet` on Claude runs, `sol` on Codex-only runs, `carbon` on Antigravity-only runs), then runs parallel read-only verifiers (`opus` medium on Claude runs, `astra` medium on Codex-only runs, `neon` medium on Antigravity-only runs) against the code, dependencies, and git history. Each verifier tries to disprove, narrow, or drop its candidates and assigns priority (`high`, `medium`, `low`). Low-priority findings are hidden from the default report.
5. **Synthesize and report.** When three or more verified findings remain, a synthesis pass (`opus` medium on Claude runs, `astra` medium on Codex-only runs, `neon` medium on Antigravity-only runs) looks for a shared root cause behind them. Clueless then renders a Markdown or YAML report ordered by priority.

## Usage

Run it inside the repository you want to review:

```sh
clueless review my-branch -o review.md
```

`clueless help` explains how a review works, lists the commands, and tells a coding agent how to install the skill. `clueless help <command>` shows a command's options.

- The base defaults to the remote's default branch. Pass another base as a second argument.
- `--pr 123` reviews a pull request by fetching its head and base from `origin` and using its description as intent.
- Without `--pr`, Clueless never fetches. It warns when your local base is behind its upstream, when the base was last fetched more than a day ago, and when uncommitted files are left out of the review.
- `--plain` prints each step once, with no animation or colour, and prints the report as plain Markdown. Agents should pass it, because some run commands in a pseudo-terminal where every redraw lands in their output.
- `-o <file>` writes the report to a file (`.yml` or `.yaml` for YAML, anything else for Markdown). Without `-o`, Markdown goes to stdout.
- `--intent "<text>"` replaces the pull request description.
- `--only correctness,contracts` runs a subset of lenses (`correctness`, `contracts`, `security`, `concurrency`, `structure`). Explicitly naming a conditional lens (`security` or `concurrency`) runs it on every slice.
- `--include-low` shows verified low-priority findings that are hidden by default.
- `--model opus:high,astra:medium` sets one or more reviewer models with optional `:effort` (comma-separated or repeated `--model` flags; `opus`, `fable`, `sonnet`, `haiku`, `astra`, `sol`, `terra`, `luna`, `neon`, `carbon`, `hydrogen`, `helium`, or full model IDs; default `opus`). Every listed model runs the full lens panel in parallel. Claude Code decides which version `opus`, `fable`, `sonnet` and `haiku` stand for. `astra`, `sol`, `terra` and `luna` use the newest version Codex lists. Both can move to a newer model without a Clueless release. The Antigravity names stand for fixed versions. The report names the exact version. Pass a full model ID such as `claude-opus-5-5` to pin the reviewer. Plan, dedupe, verify and synthesis always follow the shorthands.
- `--reasoning high` sets reviewer effort for `--model` when `:effort` is omitted (`low`, `medium`, `high`, `xhigh`, `max`; default `medium`). Plan/dedupe stay on `sonnet:medium` (or `sol:medium` for Codex-only, `carbon:medium` for Antigravity-only) and verify/synthesis stay on `opus:medium` (or `astra:medium` for Codex-only, `neon:medium` for Antigravity-only).
- `--concurrency 10` limits concurrent lens or verifier sessions (default `10`). Changes timing only.
- `--fresh-intent` re-runs the plan step instead of reusing an earlier plan for the same commit and description.
- `--no-synthesis` skips the root-cause synthesis step.
- `--debug` runs every session on Haiku at the lowest effort to test the setup cheaply.
- `--keep-sessions` keeps Claude session transcripts in `~/.claude/projects` and records each session ID in history.

A small branch typically uses ~100k–150k tokens (~2 minutes); a 30-file branch uses ~350k tokens (~3 minutes); a 65-file branch uses ~1.5M tokens (~6–7 minutes).

## History, labels, and feedback

Every run is recorded in `~/.clueless/history.sqlite`, including kept and dropped candidates with their verification notes.

Record your verdict on a finding after checking it against the code:

```sh
clueless label brave-otter-k7m
clueless label brave-otter-k7m 1 invalid --note "The flag is internal already"
```

Verdicts are `real`, `overstated`, `intentional`, and `invalid`. The number matches the finding's number in the report.

Share labelled runs to improve Clueless:

```sh
clueless feedback
clueless feedback brave-otter-k7m
clueless feedback all --dry-run
```

Feedback posts to your open feedback issue in this repository, or opens a new one when you have none open. Labels already shared are skipped unless changed.

## Development

`bun test` runs the test suite, `bun run typecheck` runs type checking, and `bun run build` compiles `dist/clueless-darwin-arm64`. Bump the version in `package.json` and push to `main` to publish a release.
