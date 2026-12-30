---
packages: @parcha/agentrun-computer
kind: fix
---
`ArchilHost.lasting.start` takes a sandbox that reads `failed` as well as a stopped one. Archil keeps the disk of a sandbox that failed, and a start boots it from what was last saved there; until now the call was refused and nothing was sent. Archil may still read the failure from before for a moment after the start, so that read is not taken for the start's end. A start that fails again is an error within the caller's bound. A stop and a delete of a failed sandbox are as they were, and a failed template is still refused.
