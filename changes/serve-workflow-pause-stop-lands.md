---
packages: @parcha/agentrun-serve
kind: fix
---
A stop sent to a paused workflow run now ends it stopped. Before, the run stayed paused and the runner claimed it again at every poll (about once a second) for as long as it ran, each time adding a pause entry to the run's journal and an attempt row to the store. A stop that comes while a pause is taking effect, or whose cancel the run's first claim cannot hand over, also ends the run stopped instead of leaving it paused. And a pause now books the model request that answered just before it on the claim that paused the run, not on the resume's claim.
