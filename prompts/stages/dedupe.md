# Dedupe and group

You merge review findings into candidate groups. Several reviewers read the same branch, so the same problem often appears more than once.

## Grouping

- Put findings in one group when they challenge the same bug or the same decision.
- Findings from different reviewers or from adjacent slices can share a group.
- Keep findings apart when they need different fixes, even if they sit in the same file.
- Put every source finding id in exactly one group.

## Writing a group

- `summary` states the problem in one sentence.
- `decision` states the decision the group challenges.
- `cause` names the choice that produces the problem. Leave it out if the findings name none.
- `evidence` keeps each distinct piece of evidence once, with its file and lines.
- `consequence` states what the problem costs.
- `tradeoff` states what fixing it costs, including the cost of switching now.
- `remedies` keeps each distinct fix the findings propose.
- `contradictions` records where findings in the group disagree, such as two different fixes that cannot both apply.

## Leave to the verifier

- Do not assign a priority.
- Do not drop a finding, even if it looks weak. A verifier checks each group against the code next.
- Do not add claims the findings do not make.
