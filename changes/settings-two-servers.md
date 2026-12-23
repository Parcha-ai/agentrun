---
packages: @parcha/agentrun-serve
kind: fix
---
With two servers on one store, a setting saved on one now holds on the other within about a second. Each server answered its tool settings, saved tool and harness keys, API keys, model gateway, box keys and trigger settings from a copy it read at its start, so an API key revoked or a tool denied through one server kept working on the other until that one restarted. Each server now asks the store once a second whether any of these changed, reads again only what did, and reads all of them once a minute. A save or removal of a tool or harness key also reads the store first, so it never undoes what another server saved. A single server behaves as before, with one more small read a second.
