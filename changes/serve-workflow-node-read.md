---
packages: @parcha/agentrun-serve
kind: feature
---
Grant `"tools": ["read"]` to a workflow model node to read UTF-8 text in the run's work folder, including attachments under `inputs/`. Missing files, unsafe paths, binary data and files over 64 KiB return an error. The read's timeline and trace show the path and byte count without the file text.
