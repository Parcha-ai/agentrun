---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs stop` prints the status the run settles on after the stop. The server answers when it takes the stop, and the run's runner applies it a few seconds later, so the printed answer used to say `"stopped": true, "status": "working"`. When the answer says that, the CLI now reads the run every 250 ms, for up to 10 s, until it leaves `working`, and prints the answer with that status and state: `input_required` for a run that takes messages, `cancelled` for a TUI pane's run. If the run is still working after 10 s, the status prints as `stopping`. An answer that stopped no turn is printed as the server gave it. The API and its answer are unchanged.
