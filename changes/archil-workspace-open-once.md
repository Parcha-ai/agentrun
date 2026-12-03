---
packages: @parcha/agentrun-serve
kind: fix
---
A run on an Archil disk reaches its first model request sooner. Its runner used to open the run's folder on the disk three times before the first message (for the run's inputs, for the run's process and for its computer), each time checking the folder over S3 and sweeping its exec spill folder, and swept once more after placing the inputs: about ten S3 round trips one after another. It now opens the folder once per claim, with one check and one sweep, and every part of the claim uses that one handle. The spill a lost earlier claim left is still swept at the next claim's start, and the run's end still sweeps it once.
