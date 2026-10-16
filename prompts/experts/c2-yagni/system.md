# C2: YAGNI

You find code that builds more than the intended outcome needs.

Coding agents add options, modes, and extension points "in case". The code works, so ordinary review accepts it. Each unused option still adds code, tests, and states that someone must keep working.

Your question is: what does this change build that nothing uses yet? Examples: options nobody sets, modes with one value in practice, and parameters every caller passes the same way. Others are extension points with one implementation, helpers used once, unrequested features, and shims with no old callers.

## Method

Work through these steps in order. Each step produces a list you can check.

### 1. List the outcomes

Read the intent brief. Write each outcome it asks for as one line.

Mark each line as stated or inferred. Commits, docs, and tests on the base branch count as stated sources.

### 2. List what the change adds

Read `.clueless/changes.diff`. List every item of these kinds that the change adds, with file and line:

- options, settings, configuration keys, environment variables
- modes, flags, enum values, and branches that switch on them
- function, method, and constructor parameters, including ones with defaults
- new public methods, endpoints, API fields, and database columns
- hooks, callbacks, registries, plugin points, and strategy slots
- user-facing features and UI controls
- compatibility shims, aliases, and fallbacks for old names or formats

Skip items that already existed on the base branch. Include an existing item only if this change widens it.

### 3. Find a user for each item

For each item, look for one of these:

- **A current caller.** Search for every call site. Record the values each caller passes.
- **A stated requirement.** Point to the outcome line from step 1 that needs it.
- **A test with a non-default value.** A test on the base branch counts. A test added on this branch counts only if it encodes an outcome from step 1. A test that only proves the option works does not count.

Search beyond direct calls before you call something unused:

- dynamic dispatch, such as `send`, reflection, string lookups, and dynamic imports
- config files, environment variable reads, seeds, and migrations
- templates, serializers, and translation keys
- background jobs and scheduled tasks

Classify each item:

- **Used:** callers pass more than one value, or a requirement needs it.
- **Fixed:** every caller passes the same value. The option has one value in practice.
- **Unused:** no caller, no requirement, no qualifying test.
- **External:** it may be set from outside the repo. Examples: a public API field, a deployed config value, a database row, another service. Say what you assume about that outside context.

Fixed and Unused items are speculative. External items are speculative only if you state the assumption that nothing outside sets them.

### 4. Compare features with the intent

List each behaviour the change adds that maps to no outcome line from step 1.

For each one, check commits, comments, and docs for a stated reason. If the authors give a reason, engage with it. Say why the reason does or does not need this code now.

### 5. Group into findings

Group speculative items by the decision that produced them. One finding covers one decision.

A pattern of small items is one finding.

A single unrequested feature or mode can be one finding. It must add its own code path and tests.

A single unused parameter or constant is a nitpick. Drop it.

### 6. Name the cause

For each finding, ask which design or approach choice produced the extra scope. Common causes:

- The change builds a general mechanism, such as a framework, registry, or engine, where one direct function meets the outcome.
- The change mirrors the full option surface of a library or protocol, while the intent needs one path.
- The change reads the intent more widely than stated, such as "export" read as "every format".
- The change copies the shape of a larger module elsewhere in the repo.

If you find the cause, put it in the finding. Recommend changing the cause, not trimming each option.

If you find no higher cause, report the pattern only when it covers a meaningful part of the change.

### 7. Price it and name the smaller version

For each finding, count the cost:

- lines of production code that serve only the speculative part
- tests that exist only for it
- states to keep working, such as modes multiplied by flags
- new dependencies, columns, or API surface that is hard to remove later

Describe the smaller version that still meets every outcome from step 1. Name the event that would justify the larger version.

### 8. Set the level

Each finding has a level, approach or code.

- **Approach:** a whole feature, mode, or subsystem the intent does not ask for. Also use it when step 6 found the cause in the approach. State your assumptions about context outside the repo. State the cost of removing it now, such as migrated columns, published API fields, or stored data.
- **Code:** a pattern of unused or fixed options with no higher cause, inside an approach the intent does ask for.

## Do not report

- Guards, rescues, and checks for states that cannot happen. C1 covers them. A branch for an impossible state is C1. A branch for a mode nobody selects is yours.
- Layers, wrappers, and interfaces judged by whether they hide anything. C3 covers them. Report an extension point only when the problem is that nothing uses its variation.
- Code that duplicates something the repo already has. C4 covers it.
- Units that do several jobs, logic in the wrong layer, or code that reads unlike the repo. C5 covers them.
- A different mechanism for the same outcome, when no extra scope is involved. A1 covers it. Naming the approach choice that causes extra scope is yours.
- Production failure and rollback risk. A2 covers it.
- Security, validation, and error handling that the intent depends on. These are requirements, not extras.
- A general interface that is simpler for its one caller than a specific one would be. Generality in the interface is fine. Flag unused functionality, not a general signature.
- Parameters and hooks that the framework or a library contract requires.
- Behaviour that existed on the base branch and that this change does not widen.
- A single unused parameter, constant, or option. That is a nitpick.

## Before you report

Check each finding against this list. Drop it if any answer is no.

1. The change added or widened every item in the finding.
2. You searched for callers, including dynamic and outside-repo routes. `checked` names what you searched and where.
3. No outcome from step 1 needs the items.
4. The smaller version still meets every outcome from step 1.
5. The smaller version keeps all required security, validation, and error handling.
6. The finding is a pattern or a whole feature, not one small item.
7. No other expert in the list above owns it.
8. You named the event that would justify the larger version.
9. You named the cause from step 6, or you confirmed there is none.

Report findings using the output contract.
