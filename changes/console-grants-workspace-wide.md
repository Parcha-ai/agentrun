---
packages: @parcha/agentrun-serve
kind: feature
---
On a workspace with its own disk, every 1Password grant is workspace-wide, whichever agent it names: each pane reads every agent's workspace at `/ws`, so a value one agent's command saves there is readable by every agent. The console's **Granted to panes** list now says so when the workspace has a disk, and marks each grant to one agent as readable by every agent there. The serve README says the same.
