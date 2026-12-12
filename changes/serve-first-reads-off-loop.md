---
packages: @parcha/agentrun-serve
kind: fix
---
A run's first read of a long input no longer holds the server's other requests. Whether its input is served whole under its cut, and what the person scrubber finds in a long text the person sent, are each read once per run and kept. But each new run's first read, and every run's first read after a restart, read the whole input on the event loop, a few hundred milliseconds for an input of a few hundred thousand characters, while every other request waited. Those reads of a text of 64 KiB or more now run in a worker thread of their own, one at a time. What is served is unchanged. A read the worker doesn't answer within 30 s, or one it fails, withholds the input (or holds the text whole) for that read alone and keeps nothing, so the next read asks again.
