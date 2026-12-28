---
packages: @parcha/agentrun-serve
kind: feature
---
A backend that serves many people can pair a computer that belongs to one person in one workspace, with `AGENTRUN_OWNED_COMPUTERS=1` (off by default). The computer shows whose it becomes before it pairs, only a run its owner started in that workspace can use it, and removing it closes its connection on every server and runner. Turn the switch on only once every server and runner of the store runs this version.
Migration `0053_owned_computers.sql` (expand).
