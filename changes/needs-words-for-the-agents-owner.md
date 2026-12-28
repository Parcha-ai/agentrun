---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose sandbox on a vendor (Daytona, E2B, Modal, Render and the rest) lacks a program in `computer.needs` now ends in words its agent's owner can act on: take it out of `computer.needs` and have the agent install it in its run, or run the agent on a sandbox that has it. It no longer names a server setting (`AGENTRUN_DOCKER_IMAGE`, `AGENTRUN_DAYTONA_SNAPSHOT`), which an owner who runs no server can't change; the serve README says how a server's own image is set. Needs on a computer that is no sandbox end the run in words with no server setting too: make it a sandbox that has them, or take them out. A Docker sandbox's words are as before.
