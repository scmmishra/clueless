# Prompts

Clueless runs thirteen reviewers at once by default. One compile session then groups all their findings.

## Reviewers

Each reviewer has its own folder in `experts/<id>/`. Reviewers overlap on purpose. Each one is a separate chance to catch an issue, and compile merges the duplicates.

Approach reviewers judge the whole change:

- `alternatives/` designs from the intent and the merge base before it sees the branch (`turn-1.md`), then compares the branch with that design (`turn-2.md`).
- `failure-modes/` runs a design-level pre-mortem.

Generalists are broad:

- `defects/` finds behaviour that is wrong today. Its rules come from the 97 skills.
- `design/` finds design decay across the change. Its rules come from brooks-lint.
- `codebase-health/` judges the system around the change, as far as the change's reach. It may report findings that rest on design quality alone.

Specialists go deep on one concern:

- `structure/` judges where code lives, what it depends on, and whether each unit pays for itself.
- `efficiency/` counts the queries, calls, and polling one request or job causes.
- `intent-fit/` checks that the change does what the intent asks, and nothing beside it.
- `reuse/` finds code the repo, its dependencies, or the platform already has.
- `defensiveness/` judges how the change handles failure: rescues, fallbacks, and where checks sit.
- `contracts/` judges what the change exposes to other code, systems, and stored data.
- `readability/` reports repeated departures from the repo's own style, and names and comments that claim what the code does not do.
- `slop/` finds code, tests, and config the change does not need, and leftovers the change made stale.

The specialist prompts take their rules from an inventory of the review skills listed in `ACKNOWLEDGEMENTS.md`, with conflicts between the skills settled.

## Shared files

- `experts/base.md` is the base prompt for Clueless's own prompts. It explains the four review levels, the review philosophy, and when a reviewer is done.
- `shared/output-contract.md` sets the finding format. Every session that reports findings gets it last.
- `shared/synthesis.md` is the prompt for the synthesis session after compile. It looks for one cause behind several groups, and for groups that conflict.

## How a prompt is built

`src/prompts.ts` builds each prompt from `experts/base.md`, then the reviewer's `system.md`, then the output contract. The prompt text is inlined at build time, so the binary needs no prompts folder.

## Editing rules

- Keep worked examples out of Clueless's own prompts. Examples steer reviewers toward a known answer. The one exception is `shared/synthesis.md`, which shows the level of an item with two examples from domains unrelated to any reviewed branch.
- Write plain sentences: one fact per sentence, active voice, no filler words.
