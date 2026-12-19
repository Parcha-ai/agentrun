---
packages: @parcha/agentrun-computer
kind: fix
---
A hosted Modal computer with an Archil workspace disk starts again. Its sandbox labels packed into 523 to 524 bytes, past the 512 bytes Modal keeps, so agentrun refused the start before calling Modal and the run ended `computer_unavailable` (start refused); no sandbox was made or billed. Labels now try plain deflate first, unchanged, and use a dictionary deflate only when the plain form does not fit, which brings these under 480 bytes. Labels written before this release still read back. A server on an earlier release cannot read a dictionary-packed label, so it neither lists nor sweeps such a sandbox until Modal's 24 hour timeout: roll forward rather than back.
