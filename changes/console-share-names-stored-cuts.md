---
packages: @parcha/agentrun-serve
kind: fix
---
The console's share page now names the values a run's text already held redacted where the run was stored, before the export cut anything, in the same words as `agentrun share`. A bundle with such marks and no new cuts used to say "Nothing in this run needed a cut", which read as nothing sensitive found. It now says, for example, "3 already redacted where the run was stored; 0 new cuts."; with cuts of its own, the stored count comes first and the export's are the new ones.
