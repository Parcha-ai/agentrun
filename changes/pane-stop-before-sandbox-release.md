---
packages: @parcha/agentrun-serve
kind: fix
---
A person's stop of a pane (`agentrun runs stop`, or the console's Stop) whose session holds a sandbox now ends the run as soon as the session stops, instead of after the sandbox's release. An Archil sandbox's release takes about 30 s, so a stopped pane used to read `working` for that long before it read `cancelled`. Its end is now written first, with the same cost, and the claim still waits for the release to finish before it revokes the run's Archil keys and lets the run go. The sandbox is still released once. Its time is the computer's interval, which ends when the provider confirms the delete, so `GET /runs/{id}/usage` lists it as an open computer until then. If the runner dies before the release finishes, the run's end sweep or the janitor deletes the sandbox and ends its interval, as for any lost runner. A pane that parks, fails or loses its claim is unchanged.
