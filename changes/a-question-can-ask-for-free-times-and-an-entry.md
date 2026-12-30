---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `free_times` in `AGENTRUN_DEVICE_ANSWERS` an agent's question can ask when a person is free (`wants: "free_times"`, with the days in `from` and `to` and the `hours` of each), and a client answers with free times out of their calendar, never with what is in it. The agent is told that they come only from the calendars the person counts as their own. A run that was given them can't be exported (`409 not_exportable`), says so (`not_exportable: "free_times"`), and nothing is learned from it. With `calendar_entry` a question can propose one entry, and a client answers that the person added it. Without them in the setting no question can ask for either; where another kind is on, the served document names `free_times` as something a run can hold.
