---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
A `fal` job that fails for good counts against its run's cap at what the model gateway says it costs now: its booking is lowered to that figure, once and never above its charge. On each result read to the gateway the server names the answers it would read again (`x-fal-reads-again`), and it reads the figure from `x-fal-job-costs-now` on a final failure alone.
