---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
With AGENTRUN_PHONE_CALLS=1 the server makes a run's calls to a phone's vendor: only it holds the provider's key, and a runner asks it, through the store, for create, read, end, adb, list and credit, each checked against the claim that holds the run; a list holds only the phones of the asker's own claim and of runs no claim holds, and each end is logged with the runner that asked for it. Turn it on or off while no phone is up. Off by default.
