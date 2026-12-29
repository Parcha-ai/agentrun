---
packages: @parcha/agentrun-serve
kind: fix
---
A server asked to stop now ends its hourly sweep of expired uploads. Before, it finished the sweep first and kept the store's owner lock until then, so a standby server that waited to take over (`AGENTRUN_HANDOFF=1`) held its callers' requests past their limit and answered them 503. A deletion under way still finishes; the next server's sweep deletes the rest.
