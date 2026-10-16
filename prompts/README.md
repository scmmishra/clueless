# Prompts

## Layout

- `experts/base.md` is the shared base prompt. It explains the four review levels and the review philosophy.
- `experts/<id>/system.md` is one expert's prompt. The directory name is the expert id used in `src/pipeline/reviewers.ts`.
- `experts/a1-alternatives/turn-1.md` and `turn-2.md` hold the two turns of the alternatives expert.
- `shared/output-contract.md` sets the finding format. Every session that reports findings gets it.
- `THIRD_PARTY_NOTICES.md` lists the licenses of the projects the expert prompts draw on.

## How a prompt is built

`src/prompts.ts` joins `experts/base.md`, the expert's `system.md`, and `shared/output-contract.md`, in that order.

The alternatives expert runs two sessions. The first reads only the merge base and gets no output contract. It returns a design. The second reads the branch, gets the turn-1 design in its prompt, and reports findings.

## Editing rules

- Keep worked examples out of the prompts. Examples steer reviewers toward a known answer.
- Write plain sentences: one fact per sentence, active voice, no filler words.
- Keep each expert inside its own concern. Each prompt names what belongs to the other experts.
