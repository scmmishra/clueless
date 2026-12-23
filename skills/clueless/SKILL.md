---
name: clueless
description: Run Clueless to review a committed git branch or pull request, verify its findings, and label them. Use when the user asks for a Clueless review, a branch review with Clueless, or help with a Clueless report. Never run a review without explicit permission, because it takes minutes and uses many tokens. Labelling findings with `clueless label` needs no permission.
---

# Clueless

Clueless reviews committed branches and pull requests for bugs, broken contracts, failure modes, efficiency traps, and grounded structure issues. It plans and slices the branch for full file coverage, runs `correctness` and `contracts` per slice (plus conditional `security` and `concurrency` lenses when the plan triggers them) and `structure` across the branch, optionally runs the full panel across multiple models in parallel via `--model`, deduplicates, and verifies each candidate against the codebase before reporting.

## Before you run

1. **Ask first.** Never run a review without explicit permission. Asking for a "clueless review" counts; a general code question does not.
2. **State expected tokens and time before running** (excluding cache reads):
   - Small branch (a few files): ~100k–150k tokens, ~2 minutes.
   - Medium branch (~20–30 files): ~350k tokens, ~3–4 minutes.
   - Large branch (50+ files): ~1M–1.5M tokens, ~6–8 minutes.
   - Passing multiple models to `--model <model>[:<effort>][,...]` runs the full lens panel on each model in parallel. The run waits for the slowest model, so adding another model can double the time. Codex and Antigravity reviewers are often the slow ones. Multi-model reviews are generally not required; reserve them for extremely critical changes (see below).
   - Codex and Antigravity report no cost. The run's cost covers only Claude sessions, so say that their usage is left out of the estimate.
3. **Check readiness.** Check `git status` for uncommitted changes (Clueless reviews committed code only) and look for obvious WIP signs, TODOs, or failing tests. Warn the user before running.

## Running it

Run from inside the repository, in the background (do not poll in a loop), writing to a file:

```sh
clueless review <branch> --plain -o review.md
clueless review --pr <number> --plain -o review.md
clueless review --pr <number> --model opus:high,astra:medium --plain -o review.md
```

- **Always pass `--plain`.** It prints each step once, with no animation or colour. Some agents run commands in a pseudo-terminal, where every redraw of the progress board lands in the output you read and wastes tokens.

- **Prefer `--pr` when a PR exists:** fetches current head/base from `origin` and uses the PR description as intent.
- **Watch startup warnings:** without `--pr`, Clueless never fetches. If it warns the local base is stale, stop, fetch or use `--pr`, and re-run.
- **Prefer Opus and stick to defaults.** Most prompts are tested on Opus and work best there (`opus` at `medium` effort; orchestration uses Sonnet for Plan/Dedupe and Opus for Verify/Synthesis when Claude is active, Sol/Astra for Codex-only runs, or Carbon/Neon for Antigravity-only runs). Multi-model reviews are generally not required.
  - **Small, simple changes:** default `opus` (or `--model sonnet` if the user wants a lighter run).
  - **Highly complex PRs:** move up to a higher-tier model or higher reasoning effort (for example `--model opus:high`) rather than adding a second model — that works better in most cases.
  - **Extremely critical changes** (such as auth, permissions, payments, migrations, concurrency, locking, or code that merges, moves, or deletes data): a multi-model review can help catch blind spots. Include all models in the cost estimate before running; if the user says yes to the review, that covers all listed models.
  - Do not pass other `--model` overrides, `--reasoning`, `--only`, `--include-low`, `--concurrency`, `--fresh-intent`, `--no-synthesis`, or `--debug` unless the user asks for them or agrees to your recommendation.
- **Model syntax:** `--model` accepts one or more `<model>[:<effort>]` specs (comma-separated or repeated `--model` flags) with efforts `low`, `medium`, `high`, `xhigh`, `max` and aliases `opus`, `fable`, `sonnet`, `haiku` (Claude), `astra`, `sol`, `terra`, `luna` (Codex, requires logged-in Codex CLI), or `neon`, `carbon`, `hydrogen`, `helium` (Antigravity, requires logged-in `agy` CLI). Claude aliases follow the installed Claude Code, and Codex aliases use the newest version Codex lists, so both can move to a newer version. Pass a full model ID to pin the reviewer version. Every listed model runs the full lens panel in parallel. For a multi-model review, default to `--model opus:high,astra:medium` unless the user specifies other models. If the Codex CLI is not logged in, use another logged-in model family (such as `--model opus:high,neon:medium`) or run a single-model review. Two models from the same family add little.

### Writing `--intent`

Pass `--intent` when there is no PR, the PR description is stale, or conversation/review threads contain deferrals or trade-offs. `--intent` replaces the PR description, so copy what still holds. Keep it to three parts (omit empty parts):

```text
Goal: user- or operator-visible behaviour the change must achieve.
Out of scope: deferred work and where it lands (e.g. a named follow-up or stacked PR).
Deliberate choices: known trade-offs and their reasons.
```

Do not guess facts or list findings you expect.

## After the run

Keep the run name from the report header (e.g. `Run brave-otter-k7m`).

1. **Verify before presenting.** Read the cited files and lines at the reviewed commit and check whether each finding holds or misses a guard, caller, or deliberate reason. Decide a verdict: `real`, `overstated`, `intentional`, or `invalid`.
2. **Present clearly.**
   - Lead with `## Structure` if present, explaining the shared cause and which findings it covers.
   - Then walk through findings in priority order with your verdict for each.
   - Rank each finding as P0, P1 or P2, and show the rank next to it. Set the rank from what you verified in the code, not from the report's `high`, `medium` or `low`. Those are a starting point.
     - **P0:** a confirmed defect that loses or corrupts data, breaks auth or isolation, or breaks a core flow. Fix it before merge.
     - **P1:** a confirmed defect with a real cost that needs an unusual trigger or has a limited impact. Fix it before merge or file a follow-up.
     - **P2:** a minor issue, a polish item, or a finding you rated `overstated`. It can wait.
   - Drop `intentional` and `invalid` findings from the ranking. List them separately with the reason.
   - Use plain, simple language — assume the user may not have read the diff.
   - Mention the models used, the run name, and any limitations (partial `--only`, hidden low-priority findings, uncommitted changes).
   - Do not edit code unless the user asks; offer to.

## Labels

Record your verdict for each finding you checked. **No permission is needed** — label as you go; labels stay local in `~/.clueless/history.sqlite`.

```sh
clueless label <run>
clueless label <run> <number> <verdict> --note "<why>"
```

- `<number>` is the finding number in the report (Structure items cannot be labelled).
- Verdicts: `real`, `overstated` (true, but cost/priority is inflated), `intentional` (deliberate choice with a holding reason), `invalid` (factually wrong).
- Update a label whenever you learn something new (e.g. the user explains a trade-off or a fix proves a claim wrong). A finding the user chooses not to fix can still be `real`.
- Leave a finding unlabelled if you have not verified it.
