---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A model gateway may answer a fal job's submit with `x-fal-count-limit: hold`: the job then counts on its run's cap at most at what it was held at. It counts at its hold until its result, then at the smaller of the result's stated cost and that hold, so a run whose cap covers the hold goes on and answers with the job's result. The run's cap, its runner's ledger and its reported cost read that one counted figure; the result's stated cost is kept beside it as `billedUsd` in the job's `runner.charge` record. The limit is kept with the job's receipt, so a later claim counts the same. It is read from the operator's gateway alone, on the submit's answer, and exactly: any other value, or none, counts as before, as does a job whose submit answer was lost, also where a durable media step's receipt is written again after that.
