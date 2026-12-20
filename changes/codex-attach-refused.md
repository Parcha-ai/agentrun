---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` now says when the server refuses its attach. Before, a 401 or 403 on the attach upgrade was retried until the run ended on its own, and the CLI then printed "run … completed before the TUI attached", which reads like a timing race.
- It now prints the server's message from a JSON `{"error": {"code", "message"}}` body if there is one, else "Attaching a terminal to this run was refused (403).", and exits 1.
- A close the server refuses the attach with after its handshake (1008, 4401, 4403) prints its reason once the TUI is gone, in place of the hold line, and exits 1.
- `--run` naming a run the server doesn't know says the run was not found.
- Only the message field is printed, terminal-safe and bounded to 300 characters.
