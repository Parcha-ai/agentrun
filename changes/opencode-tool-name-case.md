---
packages: @parcha/agentrun-serve
kind: fix
---
On opencode, a model that writes a tool's name in other letters (`Hands_bash` for `hands_bash`) has the tool run. Before, the call waited 30 seconds and was answered with an error.
