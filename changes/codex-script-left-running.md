---
packages: @parcha/agentrun-harness-codex
kind: fix
---
When the model ends a Codex turn while a code-mode script it wrote is still running, the next turn tells it once that the script has ended, and how each tool call the script made ended.
