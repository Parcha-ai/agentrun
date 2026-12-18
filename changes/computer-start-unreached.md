---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A run whose computer's provider is slow to start now gets its second try. The start tries a provider that wasn't reached again, but no new try could begin more than 150 s after the first. A Daytona create that took 60 s to answer and then sat "starting" to the adapter's 120 s bound gave up at 182 s, so the run failed with no second try. Now a new try begins whenever at least 30 s of the start's 240 s budget is left, and the start is still held to 240 s. Before a new try, the start deletes what the failed one left. If the provider refuses that delete for now (Daytona answers 409 "Sandbox state change in progress" while a sandbox changes state), the delete is tried again every 5 s while the budget still has room. The start never runs a second computer while the first may be up.

A run whose computer couldn't be started because its provider wasn't reached, after those tries, now fails with `error.code` `computer_unavailable`, `retryable` true and `details.reason` `unreached`, in the same words as before. It used to read `run_failed`. Its stop still goes through the run's ledger, but its end is never `spend_cap_reached`, so a caller never settles it as a cap stop. The Timeline says it in the run's error's words, as for a provider at capacity.
