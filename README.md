# Clueless

Clueless is a code review agent for committed git branches and pull requests. It looks for bugs, broken contracts, failure modes, and efficiency traps in every changed file. It also reports structure and reuse problems, but only when it can ground them in the code. A verifier checks every finding against the codebase before the report. Findings the verifier cannot confirm are dropped, and so are nits.

## Install and update

Needs an Apple Silicon Mac, Git, Claude Code (logged in), and the GitHub CLI (logged in, with access to this repo).

```sh
gh api repos/scmmishra/clueless/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

It installs to `~/.local/bin` unless you set `CLUELESS_INSTALL_DIR`.

To update, run `clueless upgrade`. It replaces the binary with the latest release, and updates every installed copy of the agent skill. On 0.2.3 and earlier, run the install command again.

Clueless tells you when to update. After a review, it says when a newer release exists or the agent skill is out of date. It reads the latest release and skill from GitHub at most once a day. After an upgrade, it says which agents do not have the skill yet.

To let Claude Code or Codex run Clueless for you, install the agent skill. It tells the agent to ask before it runs a review and to check the findings:

```sh
clueless skill install
```

In a terminal, it asks which agents to install for. The agents found on this machine start selected. Pass `--agent claude` or `--agent codex` to skip the question. The skill goes in `~/.claude/skills/clueless` and `~/.codex/skills/clueless`. The reviews still run on Claude, so Codex users need Claude Code installed and logged in too.

The skill is read from `main` on GitHub, so a skill fix needs no new release. `clueless skill status` shows whether each agent's copy matches `main`, `clueless skill update` replaces every copy that does not, and `clueless skill remove` asks which copies to delete.

## How it works

1. **Snapshot.** Exports the branch and its merge base into read-only snapshots, with the diff. It also finds the dependency source installed for the repo.
2. **Plan and slice.** States the change's intent, from the pull request or `--intent`. Lists the constraints the author states and the rules from the repo's guidance files, such as `CLAUDE.md` and `AGENTS.md`. Groups every changed file into slices of files that belong together. A small branch gets one slice. A large branch gets several.
3. **Review.** Runs three lenses in parallel. `correctness` and `contracts` run once for each slice. `structure` runs once across the whole branch. Besides the branch snapshot, every lens can read the merge base, the git history up to the reviewed commit, and the dependency source. All of it is read from this machine.
4. **Dedupe and verify.** Merges findings that describe the same problem. Then read-only verifiers run in parallel. They check each finding against the code, the dependencies, and the git history. They try to disprove it, narrow it, or drop it. A verifier sets the priority of each finding it keeps. The report hides low-priority findings by default.
5. **Synthesize and report.** When three or more verified findings remain, a synthesis step looks for one cause behind several of them. Then Clueless writes a Markdown or YAML report, with findings ordered by priority.

The lenses overlap on purpose. Each one is another chance to catch an issue, and dedupe merges the duplicates.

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
- `--only correctness,contracts` runs only those lenses. The lenses are `correctness`, `contracts` and `structure`. Use it to test part of the review without paying for a full one.
- `--include-low` shows the low-priority findings the verifier kept. The report hides them by default.
- `--model sonnet` runs the lenses and verifiers on another model. It accepts `opus`, `sonnet`, `haiku` or a full model ID. The default is `opus`.
- `--reasoning high` sets the lenses' effort: `low`, `medium`, `high`, `xhigh` or `max`. The default is `medium`.
- `--concurrency 10` sets how many lens or verifier sessions run at once. The default is 10. Lower it if a run hits rate limits. It changes timing only, not the review.
- `--fresh-intent` plans the review again. Without it, a run reuses the plan of an earlier run on the same commit and PR description.
- `--no-synthesis` skips the synthesis step.
- `--debug` runs every session on Haiku at the lowest effort, to test the setup cheaply.
- `--keep-sessions` keeps each session's transcript in `~/.claude/projects`, with every file the sessions read and searched. The run's history records each session's ID, which is the transcript's file name.
- A full review uses from a few hundred thousand tokens on a small change to over a million on a large branch, and takes a few minutes.

Every run is recorded in `~/.clueless/history.sqlite`.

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

See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) for the skills and techniques the prompts build on.
