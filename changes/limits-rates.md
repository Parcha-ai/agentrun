---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run's start takes `limits.rates` (POST /agents/{agent_id}/runs, POST /runs and a trigger's target, `capabilities.budgets.rates`, rates/1): the host's dollars one of each provider's dollars counts at. It is for a host that bills its runs at its own prices. With it, the run's cap and allowances are the host's dollars end to end.
- Every charge draws the cap and its provider's allowance at its provider's rate: model requests, paid tool calls, and computer and browser time. A $10 cap with `{ "openai": 2, "daytona": 8 }` admits $5 of openai's charges, or $1.25 of daytona's time.
- A charge whose provider the rates leave out, or one that names none (what was spent beside the run), counts at the highest rate given, so the cap is never counted short.
- A run on its own model key: the key's budget, like the limits it comes from, is read in the host's dollars, and its spend at its providers' rates.
- The cap's words and figures are the host's dollars: its refusals, a pause's figures (`pending`), the least cap that sends a step, and the end past the cap. So is the start check of a harness that shares its output, on the server's keys and on a run's own.
- What a run holds, books and reports stays its providers' dollars: a request's hold, its runner records, `cost.usd`, usage lines and `stopped_usd`. A host that bills from them applies its own prices, as before.
- The runner's own ledger of its paid steps (an MCP tool's priced call, a computer's time) counts them at their rates too.
- A run's learning work that runs without limits (its audit's shadow run, a check's replay runs on the run's own key) is given what the cap leaves in the host's dollars, as its own cap in its providers' dollars at the highest rate, which is how the run's cap counts what that work spends beside it. It never spends past what the run's cap left. A replay run on the server's keys carries the run's limits, rates and whole cap.
- Rates are fixed at the run's start. A raise keeps them, and a raise that names them is 422 `not_allowed`. Each rate is a number above 0; `{}`, a rate of 0 or below, or a provider this server does not price is 422.
- The wrap-up counts the same way: the note that tells the model what is left and to finish (its spend, holds and typical step), and the refusal of its tool calls near the end. A run on twice the cap at a rate of 2 is told on the same request, and its tools stop at the same call, as the same run without rates, with twice what is left in the note's words. What a provider the server absorbs charges stays out of the note at its rate, spent or held, as it stays out of the cap and the gate.
- Unchanged without the field.
- Kernel: `ModelCapRequest.rate`, `BeforeRequestOptions.rateOf`, `RunCapOptions.rateOf`, `ratedRecords`, `ratedSessions` and `RateOf` are new. So are `ModelPortOptions.rateOf` and `servedBy`, and the cap's readings beside a booking's own: `ModelBooking.capSpentUsd`, `capHeldUsd` and `capRate`, and `RunDecisions` and `RunTools` `capSpentUsd` and `capHeldUsd`.
