---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp
kind: fix
---
A Muse Code request is booked at the usage its answer reports, whatever the length of the instructions and tools its last event repeats. Before, an answer whose last event was longer than 64 KiB was booked at an unknown cost, so a run counted each request at its full reserve and reached its budget early. The model proxy keeps the last 2,097,152 characters of a Muse answer. A provider policy sets its own with the new `ProviderPolicy.usageWindow`; the default stays 64 KiB.
