---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run's start and a raise take `ceiling_usd` (POST /agents/{agent_id}/runs, POST /runs and PATCH /runs/{run_id}, `capabilities.budgets.ceiling`, ceiling/1). It is for a host that grows a run's cap in steps, as a Hold extended from its payer's free balance: the ceiling says how far the host may raise the cap without asking anyone.
- The cap stays where the run stops and parks for a raise. The wrap-up (the note that tells the model to finish, and the refusal of its tool calls near the end) counts what is left against the higher of the cap and the ceiling, so the run is not told to finish at each step.
- A raise carries the ceiling the run stands under from there, which may be lower than the last. A raise without one leaves the run its cap alone. A ceiling alone raises nothing (422).
- The ceiling is at or above the cap (422 `invalid` below it) and is named beside a cap (422 `not_allowed` without one). Anything but a number above 0 is 422 `wrong_type`.
- A run on its own model key (`model_key`) with budgets (`limits`): a raise that names a ceiling says its host raised that key with it, so the key then holds what the raised budgets give it, by the launch's rule. While the ceiling is above the cap, a model request the key cannot hold, with nothing else in flight, parks the run for a raise (`spend_cap_reached`, `pending.kind` budget) with the run's figures, where before it failed the run for good.
- Unchanged without the field.
- Kernel: `capReachOf`, `NoteState.ceilingUsd`, `CapOptions.ceilingUsd`, `BeforeRequestOptions.keyGrows` and `RunCapOptions.keyGrows` are new.
