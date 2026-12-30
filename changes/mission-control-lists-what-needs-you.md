---
packages: @parcha/agentrun-serve
kind: fix
---
Mission Control's Needs you lists what the server says needs a person (`GET /v2/runs?scope=needs_person`), so a completed run that missed its wake, or waits for a review, is there too. It reads at most five pages and lists at most 100 runs; where that leaves some out it says "More runs need you than are listed here.", its counts read as "100+", and the questions are still listed first. A console in front of a server without that scope reads the lists by status, as before.
