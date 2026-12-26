---
packages: @parcha/agentrun-harness-acp
kind: fix
---

When a tool call arrives cut off under Grok Build, its model is now told that nothing ran and to send the whole call again. Under Grok Build and Muse Code, a turn whose calls keep arriving that way ends after five answers and says so in plain words. An Antigravity turn whose answers reach the model's output limit now says that instead of saying the model did not answer.
