---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A Claude Code turn cut before its result (a stop, a close, the CLI exiting mid-turn) no longer journals a message the CLI made itself, such as its own error for a refused request, as the model's answer. A stopped turn tells what it held as a notice, marked `error` when the CLI reports one, and a run that ends on that stop shows it once, as its error. What the model said in the turn stays on the run's page. A CLI that exits mid-turn is started again with nothing said.
A step on the run's page, such as a harness's notice, is cleaned of secrets as answers are.
A step that is a turn's error says so: its timeline row carries `turn_error: true`.
