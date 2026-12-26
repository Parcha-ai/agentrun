---
packages: @parcha/agentrun-serve
kind: fix
---
A server that restarts while the push service has a message no longer sends the same notification again. It waits up to two seconds for the answer and records it. With no answer in that time the next server sends it, as before.
