---
packages: @parcha/agentrun-serve
kind: feature
---
An API-only server with a launch hook can start a job when its reserved StackChan reports a double clap. With a single grant, the agent must have permission to use that board. With a profiled reservation, a cloud agent can subscribe without permission to move or play audio on the board. In either case a member can pause the subscription. Only the workspace backend can resume it or change its run limits. The server deduplicates event ids, sends measurements as untrusted input and checks the pairing again before a new start. A standalone server requires its usual sign-in before reporting the reserved event route unavailable.
