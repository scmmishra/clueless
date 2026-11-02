# Clueless

Clueless gives a branch a second guess. It asks whether a change takes the right approach, not whether the code has bugs.

Coding agents write code that works. Working code can still solve the wrong problem, use the wrong mechanism, or carry complexity nobody needs. Ordinary review accepts the change's framing, so it rarely catches this.

## Install and update

Needs an Apple Silicon Mac, Git, Claude Code (logged in), and the GitHub CLI (logged in, with access to this repo).

```sh
gh api repos/scmmishra/clueless/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

It installs to `~/.local/bin` unless you set `CLUELESS_INSTALL_DIR`.

To update, run `clueless upgrade`. It replaces the binary with the latest release, and updates every installed copy of the agent skill. On 0.2.3 and earlier, run the install command again.

Clueless tells you when to update. After a review, it says when a newer release exists or the agent skill is out of date. It reads the latest release and skill from GitHub at most once a day. After an upgrade, it says which agents do not have the skill yet.

To let Claude Code or Codex run Clueless for you, install the agent skill. It tells the agent to ask before it runs a review, to check the findings, and to label them:

```sh
clueless skill install
```

In a terminal, it asks which agents to install for. The agents found on this machine start selected. Pass `--agent claude` or `--agent codex` to skip the question. The skill goes in `~/.claude/skills/clueless` and `~/.codex/skills/clueless`. The reviews still run on Claude, so Codex users need Claude Code installed and logged in too.

The skill is read from `main` on GitHub, so a skill fix needs no new release. `clueless skill status` shows whether each agent's copy matches `main`, `clueless skill update` replaces every copy that does not, and `clueless skill remove` asks which copies to delete.

## How it works

1. Exports the branch and its merge base into read-only snapshots.
2. States the change's intent, from the pull request or `--intent`.
3. Runs thirteen reviewers that overlap on purpose. Two judge the approach: one designs its own approach before comparing, and one runs a failure-mode pre-mortem. Three are broad: defects, design decay, and the health of the codebase around the change. Eight go deep on one concern: structure, efficiency, contracts, reuse, defensiveness, intent fit, readability, and slop. Besides the branch snapshot, reviewers can read the merge base, the git history up to the reviewed commit, and the dependency source installed for the repo. All of it is read from this machine.
4. Groups their findings.
5. Looks across the groups for one cause behind several of them, and for recommendations that conflict.
6. Prints a Markdown report.

Treat findings as questions, not verdicts.

## Usage

Run it inside the repository you want to review:

```sh
clueless review my-branch -o review.md
```

- The base defaults to the remote's default branch. Pass another as a second argument.
- `--pr 123` reviews a pull request instead. Clueless fetches its head and base from `origin`, so you need no local branch, and the base is current.
- Clueless never fetches. Before a run it warns when your local base is behind its upstream, when the base was last fetched more than a day ago, and when you have uncommitted files that the review leaves out.
- `-o <file>` writes the report to a file. Without it, the report goes to stdout. A `.yml` or `.yaml` file gets the report as YAML, with the same content. Any other file gets Markdown.
- `--intent "<text>"` replaces the pull request description.
- `--debug` runs a cheap Haiku pass to test the setup.
- `--model sonnet` runs the specialists on another model. It accepts `opus`, `sonnet`, `haiku` or a full model ID. The default is `opus`.
- A Codex model ID for `--model`, one that starts with `gpt-` or `codex-`, runs every session on Codex instead of Claude. See [Reviewing with Codex](#reviewing-with-codex).
- `--reasoning high` sets the specialists' effort: `low`, `medium`, `high`, `xhigh` or `max`. The default is `medium`.
- `--only contracts,reuse` runs only those reviewers. It also takes a layer: `approach`, `generalists` or `specialists`. Use it to test part of the panel without paying for a full review.
- `--concurrency 13` sets how many reviewers run at once, from 1 to the number of reviewers. The default runs every reviewer at once, for the shortest run. Lower it if a run hits rate limits. It changes timing only, not the review.
- `--keep-sessions` keeps each session's transcript in `~/.claude/projects`, or `~/.codex/sessions` for Codex, with every file the reviewers read and searched. The run's history records each session's ID, which is the transcript's file name.
- `--no-synthesis` skips the synthesis step, which looks for larger problems behind several findings. Use it when the change needs no structural review.
- A run reuses the intent brief of an earlier run on the same commit and PR description. `--fresh-intent` infers it again.
- A full review uses from a few hundred thousand tokens on a small change to over a million on a large branch, and takes a few minutes.

Every run is recorded in `~/.clueless/history.sqlite`.

### Reviewing with Codex

A Codex model ID for `--model` runs the intent, every reviewer, compile and synthesis on the Codex CLI. It needs `codex` on your PATH and logged in, and no Claude Code. Clueless runs Codex without your Codex config, rules or AGENTS.md files.

A Codex review differs from a Claude review in four ways:

- Codex's read-only sandbox blocks writes, not reads. A Codex reviewer can read files outside the review snapshot, such as later commits in your repository.
- Codex reviewers get no git history tools.
- Codex sessions have no turn or budget cap, only a time limit.
- Codex reports tokens but no cost, so the report shows no cost.

Record your verdict on a finding after you check it against the code. Labels let runs be compared later:

```sh
clueless label brave-otter-k7m              # list the run's findings and labels
clueless label brave-otter-k7m 3 invalid --note "The flag is internal already"
```

Verdicts are `real`, `invalid`, `overstated` and `intentional`. Use `intentional` when the finding is correct, but the author made that choice knowingly and for a reason. The number is the finding's number in the report.

Share your labels so they can improve Clueless:

```sh
clueless feedback                            # pick from the runs with labels not yet shared
clueless feedback brave-otter-k7m            # share one run, with its full report
clueless feedback all --dry-run              # see what would be posted
```

Feedback goes to a comment on your open feedback issue in this repository, or a new issue when you have none open. Close the issue once its feedback is read, and the next post starts a new one. Labels already shared are not posted again unless you change them.

## Development

`bun run build` compiles `dist/clueless-darwin-arm64`. Bump the version in `package.json` and push to `main` to publish a release.

See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) for the skills and techniques the specialists build on.
