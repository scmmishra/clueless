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
