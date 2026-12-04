---
packages: @parcha/agentrun-dsl
kind: fix
---
A map or a parallel that fails while a sibling's effect is still in flight now says why it failed: its AggregateError's message leads with the failure's own words, then counts the uncertain sibling effects ("Jev returned HTTP 401. (1 sibling effect is uncertain; reconcile each effect before retrying)"). It used to read "Workflow branches failed with uncertain effects; reconcile each effect before retrying" whatever the failure was, so a map of eight decisions that all came back 401 never said 401. The error's `errors` (the failure, then each uncertain effect) and `cause` (the failure) are unchanged, so recovery and reconcile read it as before. A map that fails so inside a parallel is said once, by its own failure, with every uncertain effect counted.
