---
packages: @parcha/agentrun-serve
kind: fix
---
In the console, a run whose wake is more than two minutes late reads "Was due <time>, not woken yet" on its page and in the runs list. It read "Waking now" for as long as the wake had not come.
