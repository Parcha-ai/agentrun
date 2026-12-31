---
packages: @parcha/agentrun-serve
kind: fix
---
A learned workflow serves only after a check against what its agent's runs did. A check uses answers given under the same agent definition, including its instructions, tools and computer capabilities. The learning view, promotions list and owner replay use the latest readable start to identify that definition, even when a workflow answered the run.
