---
packages: @parcha/agentrun-serve, @parcha/agentrun-dsl
kind: fix
---
Run-level cost includes operator decision usage so it matches the usage lines. Decisions the workflow already booked count once. Operator-absorbed charges stay out of the customer bill. Once a job ends, the operator covers outstanding decisions and new ones during learning within the operator run ceiling. A decision receipt marked `operator_paid` shows the run’s share as zero even when provider cost is unknown.
