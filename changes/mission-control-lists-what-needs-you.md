---
packages: @parcha/agentrun-serve
kind: fix
---
Mission Control's Needs you lists what the server says needs a person (`GET /v2/runs?scope=needs_person`), so a completed run that missed its wake, or waits for a review, is there too. It reads at most five pages and lists at most 100 runs. Where that leaves out a run it would list, it says "More runs need you than are listed here."; where none read was left out and the server has more than the five pages, it says "Older runs may need you too. They weren't checked." In both cases its counts end in "+" (a tile with none listed reads "–") and the questions are still listed first. A console in front of a server without that scope reads the lists by status, as before.
