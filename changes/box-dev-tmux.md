---
packages: @parcha/agentrun-computer
kind: feature
---
The dev box image (`image: "dev"` on an Archil sandbox) now has tmux, so an agent can run a CLI in a terminal and read its screen. Terminal tests are skipped where tmux isn't installed, and a computer's tools have no root to install it with.
