---
packages: @parcha/agentrun-serve
kind: feature
---
What a pane shows holds no 1Password value. Once a pane's command was given a value with `agentrun-secret exec`, the value is put as `*`s of its own length:
- in everything the pane's tool bridge sends the CLI (a command's output, a file read), so neither the CLI nor its model gets it;
- in a terminal pane's screen for every viewer, and in the screen kept for the next one;
- in pi's lines to a person's pi.
The sandbox keeps the value as written.
