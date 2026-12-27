---
packages: @parcha/agentrun-serve
kind: fix
---
Listing runs rebuilds a working run's row less often. A list shows a working run as it was last built, for up to ten seconds, instead of building it again at every request. A run that ended or waits for a person is built at once, as before.
