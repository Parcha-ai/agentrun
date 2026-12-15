---
packages: @parcha/agentrun-serve
kind: fix
---
A metered fal `submit_jobs` call sends the jobs that fit the remaining budget in one batch. Each job without a price gets a one-cent minimum before priced jobs take room in input order. A skipped job keeps its original index and reports the hold it needed and how much was left. Each submitted job settles separately, so an unknown cost no longer hides the priced subtotal. Usage counts one tool call.
