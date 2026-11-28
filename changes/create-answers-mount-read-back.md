---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A hosted computer's create answers the mount it read back from inside (`CreatedComputer.mount`), and the run that made it takes that for its read-back instead of attaching again: an Archil run's start loses one full attach (about a second on E2B). The daemon, network and mount checks inside a new computer now run at once. A provider that does not answer `mount` is read back through `attach` as before.
