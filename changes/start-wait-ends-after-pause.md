---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start --wait` sends no further start once its time is over (`--timeout`, else 120 seconds), also when the computer slept through the pause before the next try. It ends with the server's last refusal (exit 1) or the closed connection (exit 3), and names the key to send the start again with. Before, one more start went out and the command said that the server did not answer. A start that waits for a free slot with no `--timeout` still goes on.
