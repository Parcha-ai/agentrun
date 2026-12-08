---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
An attached `agentrun claude`, `agentrun agy` or `agentrun pi` now comes back after the server is redeployed. The pane's run restarts on the new runner with a new terminal. The CLI asked again for its old terminal, was told "no terminal … in this session", and, where the close's code (4404) didn't reach it, kept asking and then stopped with nothing on screen. The terminal host's refusal now carries `code: "no_terminal"`, and the CLI attaches the pane's latest terminal on either the code or the close. A fresh `--run` attach was never affected.
