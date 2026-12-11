---
name: clueless
description: Run Clueless, a code review of a committed git branch or pull request, and report its verified findings. Use when the user asks for a Clueless review, a code review of a branch with Clueless, or help with a Clueless report. Never run a review without the user's explicit permission, because it takes minutes and uses many tokens.
---

# Clueless

Clueless is a code review agent for a committed branch or pull request. It looks for bugs, broken contracts, failure modes, and efficiency traps in every changed file. It also reports structure and reuse problems that it can ground in the code.

A plan step states the intent and groups the changed files into slices. Three lenses review the branch. A dedupe step merges their findings. Verifiers then check each finding against the code and drop the ones that do not hold. A synthesis step looks for one cause behind several findings. The result is a Markdown or YAML report, with verified findings ordered by priority.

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

Lenses and verifiers judge the branch against the intent. Without it, lenses report work the author left out on purpose, and verifiers cannot see that it was deliberate. Those findings cost the user time to dismiss.

`--intent` replaces the pull request description. It does not add to it. Copy what still holds from the description into your text.

Write the intent in three parts. Leave out a part when you know nothing for it.

```text
Goal: what the change must achieve, as behaviour a user or operator sees.
Out of scope: work left out on purpose, and where it goes, such as a follow-up or a stacked pull request.
Deliberate choices: trade-offs the author made knowingly, each with its reason.
```

- Take these facts from the user, this conversation, the pull request's review threads, and code comments. Do not guess them.
- With a pull request, read its review threads. A reply that defers a point or accepts a risk belongs in the intent.
- When the branch is part of a stack, name the later pull request and what it adds. Otherwise lenses report code that has no callers yet.
- Do not state what the code already shows.
- Do not write the findings you expect. The intent says what the author meant, not what to look for.

## Keep the configuration consistent

Prefer the defaults: `clueless review <branch> -o review.md`.

- Results vary across models and reasoning levels. Runs with different settings cannot be compared. A consistent configuration matters more than the best one.
- The one change you may make is `--model sonnet`, when you are confident the change is small and simple. Once you pick a model for a branch, use the same model for every run on that branch.
- Do not change `--reasoning` or `--concurrency`, and do not use `--only`, `--include-low` or `--fresh-intent`, unless the user asks for them by name.
- Say in your summary which model the run used.

| Option | What it does |
|---|---|
| `--model sonnet` | Runs the lenses and verifiers on Sonnet. Cheaper, with less depth. |
| `--reasoning <level>` | Changes the lenses' effort. Only when the user asks. |
| `--only <lenses>` | Runs some of the lenses, such as `--only correctness,contracts`. Only when the user asks. Say the review is partial. |
| `--include-low` | Shows the low-priority findings the verifier kept. The report hides them by default. Only when the user asks. |
| `--concurrency <n>` | Sets how many lens or verifier sessions run at once. It changes timing, not results. Only when the user asks, for example after rate limit failures. |
| `--fresh-intent` | Plans the review again instead of reusing an earlier run's plan. Only when the user asks. |
| `--no-synthesis` | Skips the synthesis step, so the report has no structure section. Only when the user asks. |

Do not use `--debug` for a real review. It runs on a small model and is only a test of the setup.

## Lenses

The lenses overlap on purpose. Dedupe merges the duplicates.

| Lens | Runs | What it looks for |
|---|---|---|
| `correctness` | Once per slice | Bugs, edge cases, state and concurrency, error paths, partial writes, permissions, and production incidents. |
| `contracts` | Once per slice | Broken caller, API and storage contracts, unmet requirements, repeated queries and calls, and unbounded work. |
| `structure` | Once for the whole branch | Split sources of truth, broken module boundaries, re-implemented helpers, costly workarounds, and seams between slices. |

## When the run finishes

The report header names the run, for example `Run brave-otter-k7m.` Keep that name. The user can use it to refer to the run later.

**Validate the findings before you show them.** A verifier already checked each finding against the code and dropped the weak ones. Verifiers still get things wrong. For each finding:

1. Read the cited files and lines in the repository, at the reviewed commit.
2. Check that the claim holds. Look for a guard, a caller, or a reason in the code that the lens and the verifier missed.
3. Decide on a verdict: `real`, `overstated` (true but the cost or priority is too high), `intentional` (true, but the author chose it knowingly and for a reason), or `invalid`.

Do the checking yourself. Do not pass the report on unchecked. Give the highest-priority findings the most care.

**Show the user the result, with the structure first.**

1. Start with the `## Structure` section if the report has one. These items name larger problems behind several findings. Give them the most space and the clearest emphasis. For each item, say the problem in plain words, which findings it explains, what would remain after the fix, and what you checked. If you found that part of it does not hold, say so.
2. Then show the findings in the report's order, which is highest priority first. Say which ones you checked and your verdict. Group findings that an item in Structure covers under that item.
3. Say what the review did not cover: the Limitations section, a partial run, hidden low-priority findings, and uncommitted changes.
4. Mention the run name, so the user can refer to the run later.

Do not change code because of a finding unless the user asks. Offer to. Always use a simple language to explain the issue, there's chance the user has not read any code you wrote and may be blind to the changes.
