---
packages: @parcha/agentrun-serve
kind: fix
---
When `ask_person` repeats a plain question before the same question with choices, the console and question text show it once with its choices. The API keeps every original position, so replies to either copy still reach the agent.
