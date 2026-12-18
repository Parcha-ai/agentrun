---
packages: @parcha/agentrun-serve
kind: feature
---
Where a harness runs the model's scripts in its own code mode (Codex on a code-mode-only model), the host now offers `codemode` beside it in Python only. A JavaScript script, or one that names no language, is refused before anything runs; JavaScript stays in the harness's own code mode. The Python runs as on every other harness, with the same limits and jail rule. A run with the web or the browser gets a `# Running code` line in its system prompt: run code only with the run's own tools, never on a website or online compiler.
