---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
Native setup discovery drains its JSON output before exiting, including when a coding agent reads a large inventory through a pipe. Local deployment reports known fixed capture-limit and source-change explanations while withholding arbitrary exception details. The setup skill uses Codex's asynchronous question tool when available and keeps self-hosted deployment on the source computer, authenticating through the destination's device sign-in or a private token file on stdin.
