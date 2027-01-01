---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A start takes `one_file_system: "workspace"`, from a server token alone, to ask for the workspace's whole disk. `capabilities.features.whole_disk` says whether a server can give it, and no server can yet: no computer mounts the disk itself.
- A run that somebody outside the workspace can start or wake starts without it: with its agent's folder alone, and its read says `agent`, or in a folder of its own where it takes no agent's folder (a `host_scope` run). Any other start with the field is refused, naming the computer.
- A run that has the whole disk is woken by the clock and by its workers' news alone. A wake or a message trigger on anything else is refused as it is set. One on record is put to rest and the run says so; a message that comes all the same opens a run of its own, unless the run waits on a person (an answer, an approval, its cap, or the question its host paused it at), a person stopped it, it was cancelled or it is archived: then the event is skipped.
- A worker of a lead whose stored launch can't say what it mounts starts with its agent's folder alone.
