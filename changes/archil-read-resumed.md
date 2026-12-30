---
packages: @parcha/agentrun-serve
kind: feature
---
Count completed Archil reads that resumed after a broken connection with the `archil_read_resumed` log event. Each read reports its total tries, bytes delivered and elapsed milliseconds once, without file or endpoint details.
