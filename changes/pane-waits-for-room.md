---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a capped pane's model request that finds the cap's room held by requests still in flight now waits for them to settle and is then sent, as every run's requests do. Before, it was refused at once. Claude Code's terminal UI sends a small side request beside each answer, and the one admitted first can hold all the room the cap has left. So on a capped Claude pane the answer was refused (`spend_cap_reached ... holds $N for steps still running`) on prompt after prompt, though the side request cost a cent and settled a moment later. A pane now admits its requests through the run's booking (the kernel's `runCap`), which reads the run's spend and holds from its records. A request that waits leaves the line when its client goes or the pane stops. One that could not fit even with nothing in flight is still refused at once, in the same words.
