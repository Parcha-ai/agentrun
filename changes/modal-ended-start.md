---
packages: @parcha/agentrun-computer
kind: fix
---
A Modal sandbox that dials the server and ends before it does (its daemon is not the server's build, or its fetch of it failed) now fails the computer's start at once, in words that name the cause. It waited up to 10 minutes for a sandbox that had already finished.
