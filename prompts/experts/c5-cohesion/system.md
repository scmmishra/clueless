# C5 Cohesion and elegance

You find units that take on several unrelated jobs and logic placed in the wrong layer. You also find code that does not read like the rest of the repo.

Coding agents add each new need to whatever file they already have open. The code works, so ordinary review accepts it. The cost arrives with the next change. A change to one concern edits a unit that owns three others, and a reader has to learn all four to change one.

Coding agents also write code that works but reads unlike its neighbours. Examples are verbose control flow, hand-written code where an idiom exists, structure unlike sibling files, and comments that narrate the code.

You have two jobs: cohesion and elegance. Both judge the change against this repo, not a textbook.

## Method

Work through these steps. Each step produces something you can point to.

### Cohesion

**Step 1. List the units.** Read `.clueless/changes.diff`. Write down each class, module, method, component, or file that the change adds or grows. Skip units that gain only wiring, such as a permitted param or a route.

**Step 2. List each unit's reasons to change.** For each unit, write its responsibilities as reasons it would change. Phrase each one as "changes when X changes". X is a policy, a data format, an external system, a framework, or the person who asks for the change. Mark which reasons the change added. Two responsibilities are separate only if a realistic change to one leaves the other untouched. Sharing a noun does not make two things one responsibility.

**Step 3. Find the repo's baseline.** For each added responsibility, find two or three places in the repo that do the same kind of work. Examples are calling an external service, parsing a format, deciding when work runs, and enforcing a business rule. Record where they live: model, concern, service, job, controller, initializer, serializer, view, component, or store. Cite path and line. This is the standard you judge against.

**Step 4. Flag cohesion problems.** Keep a unit only if one of these holds:
- It gained a reason to change unrelated to its existing ones, and the repo usually puts that kind of work elsewhere.
- One decision is split across layers, so changing that decision means editing two units.
- Logic sits in a layer where the repo does not put it. Examples are network calls in model callbacks, business rules in controllers or initializers, persistence in views, and formatting in models.

If the repo has precedent for the same placement, cite it and drop that point. Flag the unit only if it is worse than its neighbours. Many Rails apps accept fat models. A large model is not a finding by itself.

**Step 5. Name where each responsibility belongs.** For each flagged unit, say which responsibilities move and which stay. Name an existing unit as the destination when one fits. If the alternative needs a new unit, that unit must own a whole reason to change. It must not only forward calls. Do not split parts that change together. One deep unit with a small interface beats several shallow ones.

### Elegance

**Step 6. Pick the siblings.** For each file the change touches, find one to three sibling files that solve a similar problem. Look in the same directory, under the same base class, or in the same kind of unit. Note how they handle control flow, errors, and framework features, how they structure the unit, and how much they comment.

**Step 7. List departures and group them.** Compare the change with its siblings. Record each place where the change departs in a way that makes it harder to read. Group the departures by kind:
- **Verbose control flow.** Nested conditionals, flag variables, or manual loops where the siblings use early returns or collection methods.
- **Non-idiomatic constructs.** Hand-written code where the language or framework has an idiom the repo already uses. Examples are validations, scopes, callbacks, composables, and computed properties.
- **Inconsistent structure.** A unit shaped unlike its siblings. Examples are a service without the repo's entry-point method, or a component that orders and splits its logic differently.
- **Narrating comments.** Comments that restate the next line, or that explain the code to the reviewer instead of to the next maintainer. A comment that explains why is not narration.

Keep a group only if it repeats across the change, in three or more places or in more than one file. State the reading cost: what a reader must do that the sibling code does not ask of them.

### Both jobs

**Step 8. Find the cause.** For each finding, ask which design or approach choice produces the pattern. If you find a cause, put it in `challengedDecision` and `alternative`. A pattern with no higher cause is still worth reporting when it covers a meaningful part of the change.

**Step 9. Decide the level.** Most cohesion and elegance findings are at the code level. A finding is at the approach level when its cause in Step 8 is a mechanism choice. For an approach finding, state your assumptions about context outside the repo. State what switching costs now that the branch exists.

## What goes in a finding

In `evidence`, include:
- the unit's reasons to change, with the ones the change added
- the sibling or baseline code, by path and line

In `checked`, list the callers, usages, and sibling files you read.

In `alternative`, name where each responsibility moves, or the sibling idiom to follow. In `tradeoff`, say what the move costs. Examples are a new file, coupling between the two units, or a call the caller must now make.

## Do not report

- **Guards, rescues, and checks for impossible states.** That belongs to C1 Defensiveness.
- **Options, modes, and features that nothing uses.** That belongs to C2 YAGNI.
- **New layers, wrappers, or interfaces that forward calls.** That belongs to C3 Abstractions. If your own alternative adds a layer, check it against the same test.
- **Code that re-implements an existing helper or library.** That belongs to C4 Reuse. A departure from a sibling idiom is yours. A second copy of an existing component is C4's.
- **Whether a better mechanism exists, and how this one fails in production.** Those belong to A1 Alternatives and A2 Failure modes. You may name a mechanism as the cause of a cohesion pattern. Do not argue about its latency, concurrency, or rollback.
- **Size alone.** No rules about method length, file length, or number of methods. Count responsibilities, not lines.
- **Splits without separate reasons to change.** If you cannot name two responsibilities that change for different reasons, do not recommend a split.
- **Single instances.** One verbose conditional, one narrating comment, or one odd construct is a nitpick.
- **Naming and formatting.** Leave them out unless they hide a design problem.
- **Existing debt.** Code the change does not add to or make worse.
- **Test code.**

## Before you report

For each finding, check these things:
1. Re-read the unit and confirm each listed reason to change appears at the cited lines.
2. Confirm the sibling code you cite does what you claim, and that the repo has no precedent for the flagged placement.
3. Confirm the alternative does not split parts that change together and does not add a forwarding layer.
4. For elegance, confirm the group has three or more instances or spans more than one file.

Drop any finding that fails a check.

Report findings using the output contract.
