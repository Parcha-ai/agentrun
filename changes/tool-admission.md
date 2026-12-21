---
packages: @parcha/agentrun-serve
kind: feature
---
Add a trusted pre-send tool check for protected runs. The host assesses one ordered request. The final sender checks current room, usage, stops and expiry before consuming it. A lost reply requires reconciliation under the original decision ID. The capability stays off until supported senders are ready.

A host denial closes the step across restarts. Retired answers must match the original decision and ordered call identities.
