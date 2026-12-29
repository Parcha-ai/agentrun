---
packages: @parcha/agentrun-serve
kind: fix
---
A live timeline page avoids decoding the journal twice more to check that the run exists and which model requests are still waiting. It checks for newer writes before reusing the page's request records.
