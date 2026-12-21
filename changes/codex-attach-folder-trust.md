---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex TUI attached to a regular Codex-harness run (`agentrun codex`) now opens on its composer. Before, it stopped on "Trust this folder?", whose "Trust" failed (`config/batchWrite` is not offered to an attached client) and whose Esc brought the dialog back, so the TUI never reached its composer. The run's front now answers a client's `config/read` with the folder the client asks about (its `--cd`, `/workspace` from the CLI) as trusted. That answer goes to the client alone. The run's own Codex config still keeps its folder untrusted, so nothing the model plants there is read as config, and a client still can't write the run's Codex config.
