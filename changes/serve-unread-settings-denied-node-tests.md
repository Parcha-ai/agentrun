---
packages: @parcha/agentrun-serve
kind: ci
---
Tests pin that tool settings that could not be read never leave a tool out of a run, at its start or at a claim. They also pin that a workflow model node's tool set to deny keeps the tool and is answered as denied. The run check loses a branch for unreadable settings that no start could reach.
