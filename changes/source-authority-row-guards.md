---
packages: @parcha/agentrun-serve
kind: fix
---
Source sync refuses a saved grant whose agent differs from the agent in its settings key. A saved acknowledgement for a pending project checkpoint still leaves the issue unresolved, so the next run waits for the project changes to settle.
