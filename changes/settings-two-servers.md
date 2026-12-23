---
packages: @parcha/agentrun-serve
kind: fix
---
A server now notices a setting that another process saves in its store, within about a second. This prepares for several servers on one store; a store's owner lock still lets one server serve at a time, so nothing changes for a deployment today beyond one more small read a second. Tool settings, saved tool and harness keys, API keys, the model gateway, box keys and trigger settings were read once at a server's start, so with a second server an API key revoked through one would have kept working on the other. The server now asks the store once a second whether any of these changed, reads again only what did, and reads all of them once a minute. A save or removal of a tool or harness key also reads the store first, so it never undoes one saved elsewhere.
