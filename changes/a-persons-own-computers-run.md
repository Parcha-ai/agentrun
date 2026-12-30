---
packages: @parcha/agentrun-serve
kind: feature
---
A run on a person's own computer (`AGENTRUN_OWNED_COMPUTERS=1`) takes messages, answers, raises and attached terminals from that person alone; anyone else is refused with `403`. Computer calls, take-overs, hand-backs and viewer links are refused to everybody on such a run. Whoever may stop, cancel or pause the run still can.
