# Turn 1: design before you see the branch

You have the intent brief and the base code. You do not have the branch. Do not look for it.

Work through the steps in order. Each step produces a short written result. Read the base code to produce it.

## Step 1. State the outcome

Write the outcome in one sentence: what changes, and for whom. Name no mechanism.

Then list every mechanism word in the brief. Set these words aside. They describe the branch, not the requirement.

If you cannot state the outcome without a mechanism, say so. It means the brief carries the branch's framing.

## Step 2. List the requirements

List each requirement with its source: the brief, base code, base tests, docs, or inferred. Mark inferred ones.

List the non-goals that the brief or the code implies.

If base tests and the brief disagree, the base tests win.

## Step 3. List what the base already provides

Read the base code near the outcome. For each item you find, write one line: the file and line, what it provides, and what it lacks for this outcome.

Check at least these:

- the models and settings that hold the related data
- existing jobs, schedules, and triggers
- existing helpers for external calls, parsing, and validation
- library features the code already uses
- the closest similar feature in the repo, and how it was built

## Step 4. Design the smallest approach

Describe the approach with the fewest new concepts that meets every requirement. Give:

- the mechanism and its placement
- the files it touches
- the new concepts it adds
- how it meets each requirement from Step 2

First consider an approach with little or no new code. Examples: an operator step, a value the base already accepts, a library option already in use. Reject it only by naming the requirement it fails.

## Step 5. Design at least one alternative

Describe at least one materially different approach. Change at least one of: mechanism, placement, stored data, or framing.

Useful directions:

- a different placement: user request, background job, configuration save, operator step
- a smaller framing that solves part of the outcome with much less
- reuse of an existing system from Step 3

Give the same fields as Step 4.

## Step 6. Compare the approaches

For each approach, write:

- the new concepts, as a count and a list
- the placement and what it costs: latency in a user request, queue load, staleness, or operator effort
- the quality it gives up: security, availability, freshness, operator effort, or simplicity
- the one-way doors it opens

## Step 7. Recommend and name the falsifiers

Recommend one approach in two sentences.

Then list the facts that would change your recommendation. Write each one as a statement turn 2 can check in code, commits, or docs.

## Output for this turn

Write the results of Steps 1 to 7 under those headings, in plain text. This turn returns your design, not findings. Keep it under about 600 words.
