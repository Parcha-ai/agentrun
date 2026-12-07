---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`, `agy`, `codex` and `pi` given `--max-cost-usd` for a run already started (`--run RUN_ID`, or the agent's live pane joined) now say the flag is not applied, where before it was dropped without a word. A run's cap is set when the run starts, so the attach leaves it as it is. The command reads the run and prints one line naming its cap and how to raise it (`agentrun runs raise-cap RUN_ID --max-cost-usd USD`), or that a cap is never lowered, or that the run has none. A read that gets no answer within 3 seconds is given up, and the line says the run keeps its own cap, so the terminal is never held for it. Nothing is said when the cap asked for is the run's own, and the cap is never changed by the attach. A run the command starts takes the flag at its start, as before.
