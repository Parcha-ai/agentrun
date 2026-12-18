---
packages: @parcha/agentrun-dsl, @parcha/agentrun-workflow-ui, @parcha/agentrun-serve
kind: fix
---
The workflow editor separates insert buttons inside a nested chain from those outside it. Validation describes the mapped list even before a path is set and omits blank names. Workflow model steps see the current date in the schedule's time zone or the server's zone. A resumed conversation keeps its original date and a new attempt gets a fresh one.
