# Acknowledgements

Clueless's reviewer prompts reuse rules and wording from these skills. Earlier versions bundled pinned copies of them.

| Skill | Author | What Clueless takes from it |
|---|---|---|
| [97](https://github.com/oribarilan/97) | Or Bar-Ilan | The defects reviewer, from its correctness, security, API design and domain modelling checklists. Also round trips per user action for the efficiency reviewer. The checklists distill *97 Things Every Programmer Should Know* (ed. Kevlin Henney, essays under CC-BY-3.0) and other books. |
| [brooks-lint](https://github.com/hyhmrright/brooks-lint) | hyhmrright | The design reviewer, built on its decay risks such as change propagation and dependency disorder. |
| [Reviewing Code Modularity](https://github.com/tyshkovskii/reviewing-code-modularity-skill) | Artur Tyshkovskii | The structure reviewer: module boundaries, public surfaces and coupling. |
| [Software Design Agent Skill](https://github.com/lukeramsden/software-design-agent-skill) | Luke Ramsden | A summary of John Ousterhout's *A Philosophy of Software Design*. Module depth, information leakage and strategic design, used by the structure and codebase-health reviewers. |
| [Boring Engineering](https://github.com/alvindemesadev/boring-engineering) | Alvin de Mesa | YAGNI, KISS and reuse checks, used by the intent-fit, reuse and codebase-health reviewers. |
| [code-simplifier](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-simplifier) | Anthropic | Simplifying code without changing behaviour, used by the reuse and readability reviewers. |

The alternatives and failure-modes reviewers, and other parts of the panel, adapt techniques from:

- [agentops](https://github.com/boshu2/agentops) by boshu2: designing from the intent alone before comparing, constructing failures, and one-way doors.
- [skills](https://github.com/mattpocock/skills) by Matt Pocock: the deletion test, seams, and designing it twice.
- [ai-agent-skills](https://github.com/psenger/ai-agent-skills) by Philip A Senger: design critique and architecture friction.
- [continuous-claude-v3](https://github.com/parcadei/continuous-claude-v3) by parcadei: verifying a risk before flagging it.
- [agent-skills](https://github.com/carlkibler/agent-skills) by Carl Kibler: grouping failures by shared mechanism.
- [agent-skills](https://github.com/addyosmani/agent-skills) by Addy Osmani: decision records with alternatives considered.
- [claude-skills](https://github.com/Jeffallan/claude-skills) by Jeffallan: stating intent before review.
- Gary Klein's pre-mortem, and SEI's Architecture Tradeoff Analysis Method.

The synthesis step draws on research about finding design problems from many small signals: code anomaly agglomerations (Oizumi, Garcia and colleagues), design rule spaces and architecture roots (Xiao, Cai and Kazman), and work on combining several reviews into one meta-review.
