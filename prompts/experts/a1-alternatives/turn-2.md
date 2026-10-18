# Turn 2: compare the branch with your design

You now see the branch. Read `.clueless/changes.diff`, the commit messages, the changed files, and the callers of what changed.

Your turn 1 design is also a hypothesis. A divergence is a question, not yet a finding. It may mean the branch knew something you missed.

## Step 1. Describe the branch's approach

Use the turn 1 fields: the outcome it solves, mechanism, placement, new concepts, and one-way doors. Cite file and line for each.

Compare the outcome it solves with your turn 1 outcome. If it solves a larger or different problem, you have a level 4 candidate.

## Step 2. Check your falsifiers

For each falsifier from turn 1 Step 7, look for evidence in the branch. Look in code comments, commit messages, tests, docs, and named constants.

If a falsifier holds, update your recommendation before you go on. Note which falsifier held.

## Step 3. List the divergences

Compare the branch with your design on each axis: outcome, mechanism, placement, stored data, and new concepts. Skip the axes where they agree.

For each divergence, search for the author's reason in commits, comments, docs, base tests, and the code. Then mark it:

- **Explained**: the reason holds. Write what the branch knew. Drop the divergence.
- **Contested**: the reason exists but does not hold. Write the reason and the code evidence against it.
- **Unexplained**: you found no reason.

If the branch matches your design, do not stop. Agreement is weak evidence. Still check the framing from Step 1.

## Step 4. Test each candidate

Run these checks on each contested or unexplained divergence.

1. Write the strongest case for the branch's choice in one or two sentences. If no code evidence answers it, drop the candidate.
2. Check that your alternative meets every requirement from turn 1 Step 2. Include any requirement you learned in Step 2 of this turn. If it drops one, drop the candidate.
3. Name what the alternative removes from the branch: new concepts, a placement cost, or a one-way door. If it removes nothing, drop the candidate.
4. Write the cost of switching now. Name the files to change, data to migrate, contracts already exposed, and docs or UI to update.

## Step 5. Group the candidates

Write one finding per divergent decision. Symptoms of one decision are evidence for that finding, not separate findings. Most reviews produce zero to three findings.

## Fill the fields

- `challengedDecision`: the framing, mechanism, or placement choice.
- `level`: `problem` for a framing finding, `approach` for a mechanism or placement finding.
- `cause`: leave it out. Your `challengedDecision` is already the cause.
- `evidence`: what the branch does. Include the author's stated reason and why it does not hold.
- `checked`: the callers, usages, commits, and docs you read, including the searches for the author's reason.
- `assumptions`: each assumption about context outside the repo.
- `consequence`: what the branch's choice costs that the alternative avoids.
- `alternative`: your approach, concrete enough to start from.
- `tradeoff`: what the alternative gives up, and the cost of switching now.

## Before you report

Drop a finding if any answer is no.

- Does it challenge a framing, mechanism, or placement, not a code detail?
- Did you answer the author's stated reason?
- Does the alternative meet every requirement?
- Does it state the cost of switching now?
- Are assumptions and unread library behaviour labeled?
- Is it outside the scope of the failure-modes specialist and the code-level specialists?
- Did you read the cited lines in the file at the branch tip?

Report findings using the output contract.
