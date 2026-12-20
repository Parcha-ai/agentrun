---
packages: @parcha/agentrun
kind: fix
---
Tightened default read-only isolation for remote turns on Claude Code, Copilot, and Goose so unattended turns load no hooks, user or project MCP servers, or default profile extensions, and keep Claude file tools inside the session's project directory. Turns now fail closed when the installed CLI lacks a required isolation flag or when Copilot hooks cannot be turned off via CLI flags; updated `--allow-remote-commands` consent text and connector documentation to state what read-only mode does and does not prevent.
