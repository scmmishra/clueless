# clueless

A code-review CLI that questions whether a branch takes the right implementation approach.

## Acknowledgements

Clueless bundles pinned copies of these projects as reviewer prompts. See [prompts/THIRD_PARTY_NOTICES.md](prompts/THIRD_PARTY_NOTICES.md) for licenses, copyright lines, and pinned commits.

- [brooks-lint](https://github.com/hyhmrright/brooks-lint) by hyhmrright. Clueless uses its PR review and architecture audit guidance to find decay risks such as change propagation and dependency disorder.
- [Software Design Agent Skill](https://github.com/lukeramsden/software-design-agent-skill) by Luke Ramsden. Clueless uses its summary of John Ousterhout's *A Philosophy of Software Design* to check module depth, information leakage, and layering.
- [Boring Engineering](https://github.com/alvindemesadev/boring-engineering) by Alvin de Mesa. Clueless uses its YAGNI, reuse, KISS, and DRY checks to find overengineering.
- [Reviewing Code Modularity](https://github.com/tyshkovskii/reviewing-code-modularity-skill) by Artur Tyshkovskii. Clueless uses it to review module boundaries, public surfaces, and coupling.
- [97](https://github.com/oribarilan/97) by Or Bar-Ilan. Clueless uses its themed checklists, which distill *97 Things Every Programmer Should Know* (ed. Kevlin Henney, essays under CC-BY-3.0) and other books.
- [code-simplifier](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-simplifier) by Anthropic. Clueless uses its simplification guidance to find code that could be clearer without changing behaviour.

The expert prompts in `prompts/experts/` are written for Clueless. They adapt techniques from the projects above and from these:

- [ai-agent-skills](https://github.com/psenger/ai-agent-skills) by Philip A Senger: design critique and architecture friction.
- [agentops](https://github.com/boshu2/agentops) by boshu2: designing from the intent alone before comparing, constructing failures, and one-way doors.
- [continuous-claude-v3](https://github.com/parcadei/continuous-claude-v3) by parcadei: verifying a risk before flagging it.
- [agent-skills](https://github.com/carlkibler/agent-skills) by Carl Kibler: grouping failures by shared mechanism.
- [skills](https://github.com/mattpocock/skills) by Matt Pocock: the deletion test, seams, and designing it twice.
- [agent-skills](https://github.com/addyosmani/agent-skills) by Addy Osmani: decision records with alternatives considered.
- [claude-skills](https://github.com/Jeffallan/claude-skills) by Jeffallan: stating intent before review.
- Gary Klein's pre-mortem, John Ousterhout's *A Philosophy of Software Design*, and SEI's Architecture Tradeoff Analysis Method.
