# Prompts

This directory holds the reviewer prompts. Clueless bundles pinned copies of six skill repositories. It does not install the skills or plugins.

## Layout

- `reviewers/<id>/` holds one reviewer. The directory name is the reviewer id used in `src/pipeline/reviewers.ts`.
- Inside each reviewer directory, files keep their upstream names and relative paths.
- `shared/output-contract.md` sets the finding format and the review scope. Every reviewer gets it.
- `THIRD_PARTY_NOTICES.md` lists each source repository, its pinned commit, its copyright line, and its full license text.

## How a prompt is built

`src/prompts.ts` builds a reviewer prompt from its directory. It reads the reviewer's entry file first. It then reads the other Markdown files in path order. It appends `shared/output-contract.md` last.

The loader skips license files (`NOTICE`, `CONTENT-LICENSE.md`). They ship next to the prompts but are not part of the prompt text.

## Sources

Copies include only the skill entry file and the guide files it references. Files for other modes, evaluations, scripts, and hooks are not copied.

| Reviewer id | Source | Entry file |
|---|---|---|
| `brooks-lint` | https://github.com/hyhmrright/brooks-lint | `skills/brooks-review/SKILL.md` |
| `software-design` | https://github.com/lukeramsden/software-design-agent-skill | `skills/software-design/SKILL.md` |
| `boring-engineering` | https://github.com/alvindemesadev/boring-engineering | `SKILL.md` |
| `code-modularity` | https://github.com/tyshkovskii/reviewing-code-modularity-skill | `SKILL.md` |
| `97` | https://github.com/oribarilan/97 | `skills/using-97/SKILL.md` |
| `code-simplifier` | https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-simplifier | `agents/code-simplifier.md` |

For brooks-lint, only the PR review and architecture audit guidance is copied.

## File headers

Every copied file starts with this header:

```
<!--
Source: <repo URL> @ <commit SHA>
License: <SPDX>, see prompts/THIRD_PARTY_NOTICES.md
Changes: <one or two lines, or "none">
-->
```

`software-design/NOTICE` has no header. It is shipped exactly as upstream ships it.

## Editing rules

- Keep upstream text verbatim. Make only review-only edits.
- Rewrite instructions to edit files, apply fixes, or autofix as instructions to recommend the change.
- Remove instructions to run commands, scripts, hooks, or MCP tools.
- Remove instructions that set the output format. Replace them with one line: "Report findings using the output contract."
- Do not trim the essay credits in the 97 `principles.md` files.
- Record every change in the file's `Changes:` header.
- To update a source, copy the files from a new commit, apply the same edits, and update the SHA in each header and in `THIRD_PARTY_NOTICES.md`.
- Put rules that apply to every reviewer in `shared/output-contract.md`, not in the copied skill files.
