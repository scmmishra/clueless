# Prompts

Clueless runs three review lenses. Stage prompts plan the review before the lenses run, and merge and verify their findings after.

## Layout

```text
prompts/
  reviewers/
    base.md            the base prompt every lens and verifier shares
    correctness.md     lens: bugs, edge cases, state, error paths, permissions
    contracts.md       lens: caller and API contracts, stored data, requirements, cost
    structure.md       lens: split sources of truth, boundaries, reuse, seams between slices
  stages/
    plan.md            infers the intent and constraints, and groups changed files into slices
    relay.md           second-pass verifier for assumedSafe ledger entries and quiet files
    dedupe.md          merges findings that describe the same problem into candidates
    verify.md          keeps, narrows, or drops each candidate, and sets its priority
  shared/
    output-contract.md the finding format
    synthesis.md       looks for one cause behind several verified findings
    writing.md         plain-English rules for any text that reaches the report
```

## Lenses

Lenses overlap on purpose. Each one is a separate chance to catch an issue, and dedupe merges the duplicates.

- `correctness` runs once for each slice. It looks for behaviour that is wrong today and failures that will reach production.
- `contracts` runs once for each slice. It looks for broken promises to other code, unmet requirements, and work that costs too much to run.
- `structure` runs once across the whole branch. It reports structure and reuse problems only when it can cite both sides in the code.

Each lens prompt ends with an "Other lenses" section that names what the other lenses cover.

## How a prompt is built

`src/prompts.ts` loads each file by its path under `prompts/`. `src/prompt-files.ts` runs as a Bun macro and inlines the `reviewers/`, `stages/` and `shared/` folders at build time, so the binary needs no prompts folder.

- **Lenses.** `sharedV2ReviewPrompt` in `src/pipeline/lenses.ts` builds one system prompt for every lens session in a run. It joins `reviewers/base.md`, the output contract, the writing rules, the change and its diff, the readable sources, and the review plan. The text is the same byte for byte across sessions, so the API caches it once. `lensRequest` builds the first message. It holds the lens prompt, such as `reviewers/correctness.md`, and the slice's files and diff.
- **Plan.** `src/pipeline/plan.ts` uses `stages/plan.md` as the system prompt. The first message holds the author's description, the commits, the diff, and the repo guidance files.
- **Relay.** `src/pipeline/relay.ts` reuses the lens system prompt and puts `stages/relay.md`, the slice's quiet files, Pass 1 summaries, and the `assumedSafe` ledger in the first message.
- **Dedupe.** `src/pipeline/dedupe.ts` joins `stages/dedupe.md` and the writing rules.
- **Verify.** Verifiers reuse the lens system prompt, so they see the same change, sources and plan. `src/pipeline/verify.ts` puts `stages/verify.md`, the writing rules and the candidates in the first message.
- **Synthesis.** `src/pipeline/synthesis.ts` joins `shared/synthesis.md` and the writing rules.

## Editing rules

- Keep worked examples out of the prompts. Examples steer sessions toward a known answer. The one exception is `shared/synthesis.md`, which shows the level of an item with examples from domains unrelated to any reviewed branch.
- Write plain sentences: one fact per sentence, active voice, no filler words.
- When you change a lens's concern, update the "Other lenses" section in the other lens prompts.
