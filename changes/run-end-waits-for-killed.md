---
packages: @parcha/agentrun-serve
kind: fix
---
On a runner that does not run each run as a user of its own, a run's end waits up to two seconds for the processes it killed to be gone. It used to look four times without a pause and could take a process that was still ending for one left behind. Every later message of that run then got a working folder of another name, and an agent whose saved session is tied to its folder started a new session and was sent the whole conversation again.
