---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `contact` in `AGENTRUN_DEVICE_ANSWERS` an agent's question can ask for one contact (`wants: "contact"`), and a client answers with the one a person chooses from their address book. The answer has the name, and phone numbers or email addresses only where the question asked for them (`fields`); more than that is refused. A run that was given a contact can't be exported (`409 not_exportable`), says so (`not_exportable: "contact"`), and nothing is learned from it. Without `contact` in the setting no question can ask for one; where another kind is on, the served document names `contact` as something a run can hold.
