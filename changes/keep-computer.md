---
packages: @parcha/agentrun-serve
kind: feature
---
Enable `AGENTRUN_KEEP=1` alongside `AGENTRUN_OFFLOAD=1` to keep a named second computer between turns. Run commands there with `offload`, show returned pictures under the step, and end the computer from the tool or the run API. The end notice names the computer and explains why it ended. The server can extend the deadline up to 24 hours from creation.
