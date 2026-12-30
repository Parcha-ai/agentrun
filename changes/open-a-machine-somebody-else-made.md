---
packages: @parcha/agentrun-computer
kind: feature
---
A provider can open a sandbox that somebody else made, keeps and pays for. `openExisting(id, { holder, folder })`, on Archil so far, reads the sandbox's state and outbound rule first, which wakes nothing. It opens only one that runs and may reach nothing outside, after the checks of `admit`. Then it takes the sandbox for the caller's number, which ends what an earlier caller left running, and checks the folder to work in. It never makes, starts, wakes, pauses, stops, limits or deletes the sandbox: a paused one is refused, and stays paused. On Archil, closing a connection no longer wakes a sandbox that was paused while the connection was open.
