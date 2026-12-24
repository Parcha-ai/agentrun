---
packages: @parcha/agentrun-serve
kind: fix
---
The runner checks a learned workflow's approved MCP tool and argument template against the selected step. It verifies the exact key for static steps and the label and key format for maps and loops. A direct denial or a different direct approval takes precedence.
