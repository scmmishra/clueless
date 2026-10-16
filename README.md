# clueless

A code-review CLI that questions whether a branch takes the right implementation approach.

## Install and update

Clueless runs on Apple Silicon Macs. You need:

- Git.
- Claude Code, with `claude` on your PATH. Run `claude` once and log in.
- The GitHub CLI, logged in with access to this repository. Clueless also uses it to read the branch's pull request.

Run this to install Clueless. Run it again to update to the latest build.

```sh
mkdir -p ~/.local/bin
gh release download -R scmmishra/clueless -p clueless-darwin-arm64 -O ~/.local/bin/clueless --clobber
chmod +x ~/.local/bin/clueless
```

If your shell cannot find `clueless`, add `~/.local/bin` to your PATH.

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

Clueless bundles pinned copies of these projects as skill reviewer prompts. See [prompts/THIRD_PARTY_NOTICES.md](prompts/THIRD_PARTY_NOTICES.md) for licenses, copyright lines, and pinned commits.

- [brooks-lint](https://github.com/hyhmrright/brooks-lint) by hyhmrright. Decay risks such as change propagation and dependency disorder.
- [Software Design Agent Skill](https://github.com/lukeramsden/software-design-agent-skill) by Luke Ramsden. A summary of John Ousterhout's *A Philosophy of Software Design*: module depth, information leakage, and layering.
- [Boring Engineering](https://github.com/alvindemesadev/boring-engineering) by Alvin de Mesa. YAGNI, reuse, KISS, and DRY checks for overengineering.
- [Reviewing Code Modularity](https://github.com/tyshkovskii/reviewing-code-modularity-skill) by Artur Tyshkovskii. Module boundaries, public surfaces, and coupling.
- [97](https://github.com/oribarilan/97) by Or Bar-Ilan. Themed checklists that distill *97 Things Every Programmer Should Know* (ed. Kevlin Henney, essays under CC-BY-3.0) and other books.
- [code-simplifier](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-simplifier) by Anthropic. Simplifying code without changing behaviour.

Clueless's own prompts in `prompts/experts/` adapt techniques from the projects above and from these:

- [ai-agent-skills](https://github.com/psenger/ai-agent-skills) by Philip A Senger: design critique and architecture friction.
- [agentops](https://github.com/boshu2/agentops) by boshu2: designing from the intent alone before comparing, constructing failures, and one-way doors.
- [continuous-claude-v3](https://github.com/parcadei/continuous-claude-v3) by parcadei: verifying a risk before flagging it.
- [agent-skills](https://github.com/carlkibler/agent-skills) by Carl Kibler: grouping failures by shared mechanism.
- [skills](https://github.com/mattpocock/skills) by Matt Pocock: the deletion test, seams, and designing it twice.
- [agent-skills](https://github.com/addyosmani/agent-skills) by Addy Osmani: decision records with alternatives considered.
- [claude-skills](https://github.com/Jeffallan/claude-skills) by Jeffallan: stating intent before review.
- Gary Klein's pre-mortem, John Ousterhout's *A Philosophy of Software Design*, and SEI's Architecture Tradeoff Analysis Method.
