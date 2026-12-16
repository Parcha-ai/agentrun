---
packages: @parcha/agentrun-serve
kind: feature
---
The server image includes a separate reader that measures the audio played by single-track AAC files in an M4A container. It reads bytes on standard input and reports an unknown length when it cannot verify the samples.
