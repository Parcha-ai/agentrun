---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude Code or agy pane now tells its model that the environment its own system prompt describes (platform, OS version, working directory) is the machine that runs the CLI, not the agent's sandbox where its commands and files are, and to run `uname -a` in its shell when the sandbox's own system matters. Before, the model was given the runner's kernel and working directory with nothing saying they were not the sandbox's, and said so when its shell disagreed. The header both CLIs draw still shows the runner's working directory.
