---
packages: @parcha/agentrun-serve
kind: feature
---
A backend that sends a person's message, raise or resume on as itself names them in `AgentRun-Owner: user:<name>`, so a run on that person's own computer takes it. The server compares the name with the computer's owner and uses it for nothing else.
