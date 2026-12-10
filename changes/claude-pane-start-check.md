---
packages: @parcha/agentrun-serve
kind: fix
---
A capped Claude Code pane run whose cap cannot pay for its first prompt is now refused when it starts, as an agy pane's is, instead of opening a pane whose first prompt the cap refuses. On Opus 5.5 through OpenRouter, a pane started at a $0.25 cap answered its first prompt with "the next step needs at least $0.26": Claude Code's first request carries its system prompt and tools, about 45 KB, and the cap bounds its input by its bytes there. The start now counts that request at its least, beside the title request Claude Code sends with it, with the agent's instructions and the run's input, on the pane's route and price. A start under that is refused with `model_budget_short` and the least to give the run (here $0.29). The figures are measured on the pinned Claude Code and held under the measure by a test. Claude Code sends no title for some prompts, and such a first prompt needs about $0.04 less than the start asks for.
