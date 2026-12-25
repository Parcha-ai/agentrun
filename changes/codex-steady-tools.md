---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
A Codex session in code mode keeps the same tools at the start of every request while a script runs in the background, so the provider's prompt cache goes on being read. Before, `exec` was taken out of the request while a script ran and put back when it ended, and each change sent the whole conversation uncached.
- One script still runs at a time. A script the model writes while another runs is not started: Codex is given one that calls nothing and tells the model to `wait` for the running script. After three of those in a row the model is offered `wait` alone until the script ends.
- After a restart, a script that ran under the earlier Codex process no longer counts as running, so the model's next script starts at once.
- `ProviderPolicy.rewrite` (`@parcha/agentrun-kernel/host`): a policy may change an answer's events before the harness has them. Usage and booking are read from what the provider sent.
