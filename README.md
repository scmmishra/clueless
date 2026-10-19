# Clueless

Clueless gives a branch a second guess. It asks whether a change takes the right approach, not whether the code has bugs.

Coding agents write code that works. Working code can still solve the wrong problem, use the wrong mechanism, or carry complexity nobody needs. Ordinary review accepts the change's framing, so it rarely catches this.

## Install and update

Needs an Apple Silicon Mac, Git, Claude Code (logged in), and the GitHub CLI (logged in, with access to this repo).

```sh
gh api repos/scmmishra/clueless/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

Run it again to update. It installs to `~/.local/bin` unless you set `CLUELESS_INSTALL_DIR`.

## How it works

1. Exports the branch and its merge base into read-only snapshots.
2. States the change's intent, from the pull request or `--intent`.
3. Runs ten independent specialists, each with one concern: intent fit, abstraction, boundaries, reuse, defensiveness, contracts, efficiency, readability, one that designs its own approach before comparing, and a failure-mode pre-mortem.
4. Groups their findings and prints a Markdown report.

Treat findings as questions, not verdicts. No second model has checked them yet.

## Usage

Run it inside the repository you want to review:

```sh
clueless review my-branch -o review.md
```

- The base defaults to the remote's default branch. Pass another as a second argument.
- `-o <file>` writes the report to a file. Without it, the report goes to stdout.
- `--intent "<text>"` replaces the pull request description.
- `--debug` runs a cheap Haiku pass to test the setup.
- `--model sonnet` runs the specialists on another model. It accepts `opus`, `sonnet`, `haiku` or a full model ID. The default is `opus`.
- `--reasoning high` sets the specialists' effort: `low`, `medium`, `high`, `xhigh` or `max`. The default is `medium`.
- `--only contracts,reuse` runs only those specialists. Use it to test a specialist without paying for a full review.
- A run reuses the intent brief of an earlier run on the same commit and PR description. `--fresh-intent` infers it again.
- A full review costs a few dollars and takes a few minutes.

Every run is recorded in `~/.clueless/history.sqlite`.

## Development

`bun run build` compiles `dist/clueless-darwin-arm64`. Bump the version in `package.json` and push to `main` to publish a release.

See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) for the skills and techniques the specialists build on.
