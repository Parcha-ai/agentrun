---
packages: @parcha/agentrun-computer
kind: fix
---
Orgo Windows and macOS desktops now check scroll batches before processing input. Each connection accepts up to 100 pending scroll calls of 50 clicks each. If a batch reaches beyond that limit, wait for earlier input to finish or split the batch.
