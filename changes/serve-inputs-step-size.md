---
packages: @parcha/agentrun-serve
kind: feature
---
A runner's `runner.inputs` step line now says how large the run's input is and how many uploads it placed: `bytes=` (the input as JSON, in UTF-8 bytes) and `files=`. A log reader can split runs by input size when it reads their step times, with no store read.
