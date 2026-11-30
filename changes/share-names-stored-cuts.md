---
packages: @parcha/agentrun
kind: fix
---
`agentrun share` now names the values a run's text already held redacted where the run was stored, before the export cut anything. A bundle with 9 such marks and no new cuts used to print "0 cuts; 0 restorable, 0 restored", which read as nothing sensitive found. It now prints "9 already redacted where the run was stored; 0 new cuts; 0 restorable, 0 restored." The JSON summary carries the same count as `already_redacted`, counted the way `agentrun-serve scrub --count` counts it.
