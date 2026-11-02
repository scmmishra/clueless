---
name: clueless
description: Run Clueless, a design review of a committed git branch, and report its findings. Use when the user asks for a Clueless review, a design review of a branch, or help with a Clueless report or its labels. Never run a review without the user's explicit permission, because it takes minutes and uses many tokens. Labelling findings with `clueless label` needs no permission.
---

# Clueless

Clueless reviews a committed branch for the long-term health of the codebase. It asks whether the change took the right approach, and it looks for defects and design problems. A panel of reviewers reads the branch, a compile step groups their findings, and a synthesis step looks for larger problems behind several findings. The result is a Markdown report.

## Before you run it

A review is slow and expensive. Follow these rules.

1. **Never run it without explicit permission.** A request for a "clueless review" counts as permission. A request to look at the code, or a general question, does not. If you are unsure, ask.
2. **Tell the user how many tokens it may use before you run it.** Say that it may take a while. Give these figures from past runs. They leave out cache reads, the same as the count Clueless prints at the end.
   - A small change of a few files: about 150k to 250k tokens, and 1 to 2 minutes.
   - A medium branch of about 20 files: about 400k tokens, and 4 to 5 minutes.
   - A large branch of 50 files or more: about 600k tokens, and about 10 minutes.
   - A large diff uses more than a long file list. Size the estimate by the diff, not only the file count.
   - `--model sonnet` uses fewer tokens and finishes sooner, with less depth.
3. **Do not run it on unfinished work.** Check for signs that the feature is not done. Check `git status` for uncommitted changes. Look for a branch name, commit messages, or conversation that says WIP, "in progress", or "partial". Look for TODOs and failing tests in the change. If you see any, tell the user and ask whether to wait. If the user still wants the review, run it.
4. **Clueless reviews committed code only.** Uncommitted changes are not in the review. If there are any, tell the user so they know what the review does not cover.

## Running it

Run it from inside the repository, and write the report to a file:

```sh
clueless review <branch> -o review.md
clueless review --pr <number> -o review.md
```

- **Use `--pr` when the branch has a pull request on GitHub.** Clueless then fetches the pull request's head and base from `origin`, so the base is current. It also uses the pull request's description as the author's intent.
- Without `--pr`, the branch defaults to the current one, and the base defaults to the remote's default branch.
- Reviews take minutes. Run the command in the background, and tell the user you are waiting. Do not poll in a loop.
- **Read the warnings at the start of the run.** Without `--pr`, Clueless never fetches. It warns when the local base is behind its upstream, when the base was last fetched more than a day ago, and when uncommitted files are left out of the review. A stale base makes the review cover other people's changes. If it warns about the base, stop the run, fetch or use `--pr`, and run again. Tell the user about every warning.
- The author's description comes from the branch's pull request. Pass `--intent "<text>"` when there is no pull request, when its description is out of date, or when you know things it leaves out.

### Writing the intent

Reviewers judge the branch against the intent. Without it, they report work the author left out on purpose and trade-offs the author chose knowingly. Those findings cost the user time to dismiss.

`--intent` replaces the pull request description. It does not add to it. Copy what still holds from the description into your text.

Write the intent in three parts. Leave out a part when you know nothing for it.

```text
Goal: what the change must achieve, as behaviour a user or operator sees.
Out of scope: work left out on purpose, and where it goes, such as a follow-up or a stacked pull request.
Deliberate choices: trade-offs the author made knowingly, each with its reason.
```

- Take these facts from the user, this conversation, the pull request's review threads, and code comments. Do not guess them.
- With a pull request, read its review threads. A reply that defers a point or accepts a risk belongs in the intent.
- When the branch is part of a stack, name the later pull request and what it adds. Otherwise reviewers report code that has no callers yet.
- Do not state what the code already shows.
- Do not write the findings you expect. The intent says what the author meant, not what to look for.

## Keep the configuration consistent

Prefer the defaults: `clueless review <branch> -o review.md`.

- Results vary across models and reasoning levels. Runs with different settings cannot be compared, and labels from them lose their value. A consistent configuration matters more than the best one.
- The one change you may make is `--model sonnet`, when you are confident the change is small and simple. Once you pick a model for a branch, use the same model for every run on that branch.
- Do not change `--reasoning` or `--concurrency`, and do not use `--only` or `--fresh-intent`, unless the user asks for them by name.
- Say in your summary which model the run used.

| Option | What it does |
|---|---|
| `--model sonnet` | Runs the reviewers on Sonnet. Cheaper, with less depth. |
| `--reasoning <level>` | Changes the reviewers' effort. Only when the user asks. |
| `--only <names>` | Runs part of the panel, by reviewer name or layer. Only when the user asks. Say the review is partial. |
| `--concurrency <n>` | Sets how many reviewers run at once. It changes timing, not results. Only when the user asks, for example after rate limit failures. |
| `--fresh-intent` | Infers the intent brief again instead of reusing it. Only when the user asks. |
| `--no-synthesis` | Skips the synthesis step, so the report has no structure section. Only when the user asks. |

Do not use `--debug` for a real review. It runs on a small model and is only a test of the setup.

## Available specialists

Specialists are grouped in layers, each layer takes a look at the code at specific depths.

**Approach reviewers** judge the whole change.

| Agent | What it does |
|---|---|
| `alternatives` | Designs its own approach from the intent and the base code before it sees the branch (the `alternatives:design` session), then challenges the branch's framing, mechanism and placement. |
| `failure-modes` | Constructs production incidents step by step, and flags one-way doors that are costly to undo. |

**Generalists** are broad and overlap the specialists on purpose.

| Agent | What it does |
|---|---|
| `defects` | Finds behaviour that is wrong today: broken requirements, state and concurrency bugs, data integrity, permissions, and config mistakes. Built from the 97 skills. |
| `design` | Finds design decay across the change, such as change propagation, duplicated knowledge, dependency disorder and blurred concepts. Built from brooks-lint. |
| `codebase-health` | Judges the system around the change, as far as the change's reach, using the boy scout rule, Chesterton's fence, YAGNI, KISS, the Law of Demeter, least astonishment and single responsibility. It may report findings that rest on design quality alone. |

**Specialists** go deep on one concern.

| Agent | What it does |
|---|---|
| `structure` | Judges where code lives, what it depends on, and whether each unit pays for itself. |
| `efficiency` | Counts the queries, calls and polling that one request or job causes, and long work that holds a shared queue or thread. |
| `contracts` | Judges what the change exposes to other code and systems, and the shape of stored data. |
| `reuse` | Finds code the repo, its dependencies or the platform already has, and calls that skip an existing entry point. |
| `defensiveness` | Judges how the change handles failure: swallowed failures, scattered handling and boundary validation. |
| `intent-fit` | Checks that the change does what the brief asks, and nothing beside it. |
| `readability` | Reports repeated departures from the repo's own style, and names and comments that claim what the code does not do. |
| `slop` | Finds code, tests and config the change does not need, and leftovers the change made stale. Deletes only what has no current reason to exist. |


## When the run finishes

The report header names the run, for example `Run brave-otter-k7m.` Keep that name. You need it for labels.

**Validate the findings before you show them.** The findings are questions, not verdicts. Reviewers read the code, but they do get things wrong. For each finding:

1. Read the cited files and lines in the repository, at the reviewed commit.
2. Check that the claim holds. Look for a guard, a caller, or a reason in the code that the reviewer missed.
3. Decide on a verdict: `real`, `overstated` (true but the cost or priority is too high), `intentional` (true, but the author chose it knowingly and for a reason), or `invalid`.

Do the checking yourself. Do not pass the report on unchecked. Give the highest-priority findings the most care.

**Show the user the result, with the structure first.**

1. Start with the `## Structure` section if the report has one. These items name larger problems behind several findings. Give them the most space and the clearest emphasis. For each item, say the problem in plain words, which findings it explains, what would remain after the fix, and what you checked. If you found that part of it does not hold, say so.
2. Then show the findings, highest priority first. Say which ones you checked and your verdict. Group findings that an item in Structure covers under that item.
3. Say what the review did not cover: the Limitations section, a partial run, and uncommitted changes.
4. Mention the run name, so the user can refer to the run later.

Do not change code because of a finding unless the user asks. Offer to. Always use a simple language to explain the issue, there's chance the user has not read any code you wrote and may be blind to the changes.

## Labels

Labels record your verdict on each finding, so runs can be compared later. They are how Clueless gets feedback.

```sh
clueless label <run>                                  # list the run's findings and labels
clueless label <run> <number> <verdict> --note "<why>"
```

- `<run>` is the run name, such as `brave-otter-k7m`.
- `<number>` is the finding's number in the report. Structure items are not findings and cannot be labelled.
- The verdicts are `real`, `overstated`, `intentional` and `invalid`.
- Add a short note when the reason is not obvious. Say what you found in the code.
- When a finding is `invalid` or `intentional` because it goes against a repo convention, such as a rule in `AGENTS.md`, `CLAUDE.md` or the team's practice, start the note with `convention:` and name the rule. Clueless does not read those files yet, and these notes show whether it should.

**You do not need permission to label.** Label a finding once you have checked it against the code. Do it as you go, and do not wait to be asked. The data stays on this machine until the user agrees to share it.

- Label again when you learn something new. The latest label replaces the earlier one. Examples: the user tells you the finding is wrong, the user fixes it and you see the fix, or you read more of the code and change your mind.
- Label only what you have checked. Leave a finding unlabelled when you could not decide.
- A label is your judgement of the finding, not of how much the user likes it. A finding the user chooses not to act on can still be `real`.
- Use `intentional` when the author made the choice knowingly and the reason holds. Examples are a trade-off documented in a comment, or work deliberately deferred. If the user simply decides not to fix a finding, it is still `real`.

When the user gives a verdict or a reason, record it as the note.

## Sharing feedback

`clueless feedback` posts labelled runs to the Clueless repository on GitHub, where they help improve Clueless.

- When a round of review and fixes is done, and the run has labels not yet shared, mention once that the user can share them. Keep it to one line, at the end of your message. If the user declines or ignores it, do not mention it again in this session.
- Post only when the user agrees. Then run `clueless feedback <run> -y`, or `clueless feedback all -y` for every unshared run.
- If the user wants to see what will be posted first, run it with `--dry-run`. It includes finding summaries and file paths from the reviewed repo, and the full report when one run is shared.
