---
packages: @parcha/agentrun-serve
kind: fix
---
On large windows, a Pi turn's results no longer shrink as its conversation fills. Each result keeps its own character limit. When the provider reports input usage, the calls in an answer share a fixed token budget. Pi counts the text it keeps after each cut.
