---
packages: repo
kind: ci
---
The pane autoqa's TUI walk (`scripts/autoqa/panes`) now leaves the way a person does. It sends a kind's leave keys one at a time and sends none once the CLI has left. Before, it sent every leave key 80 ms apart. Codex 0.172 leaves on the first Ctrl+C, so the second reached the launcher's shell as a SIGINT and closed the tmux session. That lost the exit text, which says how to attach again. So `tui/leave_says_how_to_return` failed on Codex even though the CLI printed the right `agentrun codex --run RUN_ID` line.
