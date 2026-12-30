---
packages: @parcha/agentrun-serve
kind: feature
---
Use `scope=needs_person` on the runs list or an agent's runs list to find unarchived runs waiting for input, broken turns, paused workflows, failures, escalations and completed runs with a missed wake. Runs stopped by a person or still able to wake themselves stay out. If an individual wake cannot be checked, `wake_unreadable` lists the omitted run IDs.
