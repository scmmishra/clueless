# Clueless

Clueless gives a branch a second guess. It reviews whether a change takes the right approach, not whether the code has bugs.

## Why

Coding agents write code that works. Working code can still be the wrong code. It can solve a different problem than the one that matters, use a mechanism that causes trouble later, or carry complexity nobody needs.

Ordinary review rarely catches this. A reviewer reads the diff, accepts the author's framing, and checks that the code does what it set out to do. Tests and linters work the same way. Nobody asks whether the change should exist in this form.

Clueless asks those questions.

## What it looks for

A change can be wrong at four levels:

1. **Defects.** Something breaks.
2. **Implementation design.** The approach is fine, but the code inside it is poorly built.
3. **Approach.** The mechanism does not fit the problem. A different mechanism would remove whole groups of problems.
4. **Problem framing.** The change solves the wrong problem, or a smaller change would solve it.

Tests, linters and ordinary review cover levels 1 and 2. Clueless reports at levels 3 and 4.

It also reports patterns that coding agents produce and ordinary review accepts because the code works:

- guards and checks for states that cannot happen
- options, modes and extension points that nothing uses
- layers that forward calls and hide nothing
- units that take on several unrelated jobs
- code that re-implements something the repo already has
- code that does not read like the rest of the repo

## How it works

1. **Snapshot.** Clueless exports the branch tip and the merge base into two temporary folders outside your working tree. It removes dependencies, generated files, binaries and likely secrets. Reviewers can read only these folders. They cannot edit files or run commands.
2. **Intent.** One session states what the change is meant to achieve, without naming how. It starts from the pull request title and body, or from `--intent`. Without either, it infers the intent from the commits and the diff.
3. **Review.** Nine reviewers read the branch. Each works alone and never sees another's findings.
   - Six use published review skills: brooks-lint, Software Design, Boring Engineering, Reviewing Code Modularity, 97, and Code Simplifier.
   - **AI code smells** looks for the agent patterns listed above.
   - **Alternatives** designs its own approach from the intent and the base code before it sees the branch. Then it compares the branch with that design.
   - **Failure modes** runs a pre-mortem. It imagines the change failing in production and traces the failure back to a design choice.
4. **Compile.** One session groups findings that challenge the same decision. It keeps each reviewer's evidence and remedies, and records where reviewers disagree.
5. **Report.** Clueless prints the report as Markdown.

Every session runs on Claude Opus through your Claude Code login.

## The report

- **Assessment:** the intent, and any other goals mixed into the branch.
- **Findings:** ordered by level, then priority. Each finding names the decision it challenges, its cause, file and line evidence, the consequence, alternatives, and what switching would cost. It also lists the reviewers' assumptions and any disagreements between them.
- **Limitations:** reviewers that failed and files left out of the review.
- **Sessions:** the cost of each session and an estimated total.

Read the findings as questions to answer, not verdicts:

- No second model has checked the findings yet.
- Reviewers cannot read dependency source. A finding that depends on how a library behaves says so under Assumptions.
- Several reviewers raising the same point does not make it more likely to be true.
- No findings does not prove the approach is the best one.

## Install and update

Clueless runs on Apple Silicon Macs. You need:

- Git.
- Claude Code, with `claude` on your PATH. Run `claude` once and log in.
- The GitHub CLI, logged in with access to this repository. Clueless also uses it to read the branch's pull request.

Run this to install Clueless. Run it again to update to the latest release.

```sh
gh api repos/scmmishra/clueless/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

The script installs to `~/.local/bin/clueless`. Set `CLUELESS_INSTALL_DIR` to install somewhere else. It warns if that folder is not on your PATH, or if Git or Claude Code is missing.

## Usage

Run Clueless inside the repository you want to review. It reviews committed changes only.

```sh
clueless review my-branch > review.md
```

- The base branch defaults to the remote's default branch. Pass it as a second argument to compare against another branch.
- Without `--intent`, Clueless reads the branch's pull request title and body as the author's description.
- `--debug` runs every session on Haiku at the lowest effort. It tests the setup cheaply but is not a real review.
- A full review costs several dollars of Claude usage and takes a few minutes.

## Build

`bun run build` compiles Clueless into `dist/clueless-darwin-arm64`, one executable for Apple Silicon Macs. The prompts are inlined, so the binary runs without this repo. It needs Git and Claude Code installed, with `claude` on the PATH and logged in. `gh` is optional and is used to read the branch's pull request.

## History

Clueless records every review in `~/.clueless/history.sqlite`. Each run stores the refs, the Clueless commit, every session's prompts, cost and token usage, each reviewer finding, the compiled groups, and the report. The file stays on your machine. It holds excerpts of the reviewed code.

## Acknowledgements

Clueless builds on other people's review skills and techniques. See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md).
