---
packages: repo
kind: ci
---
A serve test that was switched off runs again: a trigger may message only a run with a spend cap, refused at create, at PATCH and at the firing should the cap be gone. It took the cap out of a file per run, which is a row in the store now, and does so there; with the cap left in place it fails. Two tests that send a trigger's message to a completed run stay off, since such a firing fails rather than opening the run again.
