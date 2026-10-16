# Prompts

Clueless runs two tracks, one after the other. Each track reports its own findings.

## Track 1: skill review

Seven reviewers run in parallel:

- Six bundled skills in `reviewers/<id>/`. Each is a pinned copy of an upstream skill, edited to be review-only. Every copied file starts with a header that names its source, commit, license, and changes.
- The AI code-smells reviewer in `experts/code-smells/`. It is Clueless's own prompt and covers defensiveness, YAGNI, abstractions, reuse, and cohesion.

## Track 2: foundation review

Two experts question the approach:

- `experts/a1-alternatives/` designs from the intent and the merge base before it sees the branch (`turn-1.md`), then compares the branch with that design (`turn-2.md`).
- `experts/a2-failure-modes/` runs a design-level pre-mortem.

## Shared files

- `experts/base.md` is the base prompt for Clueless's own prompts. It explains the four review levels and the review philosophy.
- `shared/output-contract.md` sets the finding format. Every session that reports findings gets it last.
- `THIRD_PARTY_NOTICES.md` lists each source repository, its pinned commit, its copyright line, and its full license text.

The `experts/c1-*` to `experts/c5-*` prompts are the sources the code-smells prompt was condensed from. Clueless does not load them.

## How a prompt is built

`src/prompts.ts` builds the prompts.

- A skill prompt is the skill's entry file, then the other Markdown files in path order, then the output contract. License files are skipped.
- An expert prompt is `experts/base.md`, then the expert's `system.md`, then the output contract.

## Editing rules

- Keep worked examples out of Clueless's own prompts. Examples steer reviewers toward a known answer.
- Write plain sentences: one fact per sentence, active voice, no filler words.
