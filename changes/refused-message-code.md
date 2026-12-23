---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Each entry of the run read's `refused_messages` now carries a `code` beside `reason` for a message a stop withdrew (`withdrawn_by_stop`), one a stop came for as it was being sent (`stopped_while_sending`) and one the run ended without taking (`ended_before_taken`).
