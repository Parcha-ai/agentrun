---
packages: repo
kind: ci
---
Four serve tests of triggers that were switched off run again: they read a run's first input from the store, where every run is kept, and no longer from a file per run. The test of a webhook's signing secret also checks the sealed settings where they are kept now, in the store. A new test shows that a sub-agent's answer cut before its token count was written gets that count before the sub-agent goes on.
