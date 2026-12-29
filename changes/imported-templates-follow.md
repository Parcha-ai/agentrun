---
packages: @parcha/agentrun-serve
kind: fix
---
Groundwork for several servers on one store, where one server serves at a time today: a template package imported, uploaded, replaced or deleted through one server is served, or gone, on the others within about a second. Before, each server read the imported packages once, at its start. Only a package that changed is read again.
