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

Clueless builds on other people's review skills and techniques. See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md).
