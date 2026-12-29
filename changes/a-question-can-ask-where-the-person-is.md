---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `AGENTRUN_DEVICE_ANSWERS=location` an agent's question can ask where the person is (`wants: "location"`), and a client answers with the place their device gives, once (`answers[].given`). It is rounded to about a kilometre unless the question asks for the exact spot (`exact`), and finer numbers are refused. A run that was given a place can't be exported (`409 not_exportable`), says so (`not_exportable: "location"`), and nothing is learned from it. `features.device_answers` in `GET /v2/capabilities` lists the kinds. Words still answer every such question, and without the setting nothing changes.
