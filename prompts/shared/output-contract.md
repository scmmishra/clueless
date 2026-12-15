# Output contract

This contract applies to every Clueless review lens. If the guidance above conflicts with it, follow this contract.

## What to report

Report defects, and findings at the problem, approach, or pattern level. Leave out single nitpicks. A single instance of a style, naming, or comment issue is a nitpick, unless your guidance names a kind of single instance that counts. A pattern of them across the change can be a finding.

An empty findings list is a valid result.

## Tests

Read tests but do not review them, unless your guidance says you review tests. Tests show intent and constraints. Findings target production code only, with that one exception.

You may cite a test as evidence for a production-code finding. Tests that existed on the base branch are stronger evidence of required behaviour than tests added on the reviewed branch.

## Review only

Do not edit files, apply fixes, or run commands. Recommend changes in the finding instead.

## Finding format

Return one JSON object with a `findings` array. Lenses whose schema includes `assumedSafe` return an `assumedSafe` array alongside `findings`. Return no other text.

Each finding has these fields. Every string must be non-empty.

- `level`: one of `problem`, `approach`, or `code`.
  - `problem`: the change solves a larger or different problem than the outcome needs.
  - `approach`: a different mechanism or placement would serve the outcome better.
  - `code`: a defect, or a pattern in the code, inside an approach that stands.
- `file`: the path of the main production file, relative to the repository root. If your guidance lets you review tests, a finding about tests alone names the main test file.
- `lines`: the line range in `file` at the reviewed commit. Use line numbers from the file itself, not positions in `changes.diff`. Read the file to confirm the range. `start` and `end` are positive integers. `end` is greater than or equal to `start`.
- `challengedDecision`: the decision you question, in one sentence.
- `cause`: optional. The design or approach choice that produces this finding, in one sentence. Leave it out if you found none.
- `evidence`: what you saw in the code, and the author's stated reason if one exists. Do not repeat `file` and `lines`. Name other files and lines when they add to the evidence.
- `checked`: what you examined to support the finding. List the callers, usages, searches, and sibling files you read. Include searches that found nothing.
- `assumptions`: facts outside the repo that the finding depends on. Examples are traffic, deployment, third-party behaviour, and library behaviour you could not read. Use an empty list if there are none.
- `preExisting`: `true` if the problem existed before the change and the change builds on it or makes it worse. Otherwise `false`.
- `consequence`: what this decision costs, or what it makes harder.
- `alternative`: the concrete approach you recommend instead.
- `tradeoff`: what the alternative costs or gives up, including the cost of switching now.

The format has no fields for severity, scores, summaries, diagrams, or notes. If the guidance above asks for these, leave them out.

## Assumed-safe ledger

This section applies only to lenses whose schema includes `assumedSafe`.

List the concrete, falsifiable invariants you rely on to leave the rest of the code in your scope unflagged. Aim for 4 to 10 entries across the changed files you own, or fewer on small changes. Keep each field to one short sentence.

Cover the main risk surfaces for your lens across every changed file in your scope, such as state transitions, concurrency, validation and edge inputs, error and rollback paths, escaping and trust boundaries, and caller or storage contracts.

Do not write generic statements about code quality. Make each entry specific enough that another engineer could try to construct a counterexample to break it. If writing `wouldBreakIf` reveals a condition the code can already reach, report it in `findings` instead of `assumedSafe`.

Each entry has these fields. Every string must be non-empty.

- `area`: the risk surface this invariant covers, in a few words.
- `location`: exact file path and line numbers in the snapshot, such as `path/to/file.ext:10-24`.
- `claim`: the concrete invariant you believe holds.
- `whyAssumedSafe`: the specific mechanism in the code that guarantees `claim`.
- `wouldBreakIf`: the concrete condition or execution sequence that would falsify `claim`.
