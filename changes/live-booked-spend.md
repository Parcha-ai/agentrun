---
packages: @parcha/agentrun-serve
kind: fix
---
The run list, run details and usage report now include model spend as soon as a request is booked, even before its answer appears. A pending hold adds no spend. If a price is missing, the known subtotal stays visible.
