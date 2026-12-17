---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a pane run in a workspace that names a repository and was started with `github: "operator"` now clones it, pushes its branches (`push_branch`) and opens its pull requests (`open_pull_request`) with the run's operator token, the one its launch hook's host mints for it. Before, such a run had no way to reach a private repository: the server's GitHub App is never given to a workspace, so its clone was anonymous and its pushes and pull requests were refused. The token is used on the server's side alone. Nothing of it reaches the pane's CLI or its commands, and it is revoked once, when the claim lets the run go. The server's App is still never given to a workspace, and a run it serves still uses the App.
