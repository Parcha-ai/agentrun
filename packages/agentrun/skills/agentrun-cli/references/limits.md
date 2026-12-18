# At a limit

On AgentRun cloud a start, or a message to a run, can be refused for the plan's limit or the workspace's balance. The error JSON on stderr says which (`details` below is its `error.details`), and `error.message` says it in words for the person:

- `429 rate_limited`, `details.reason` `concurrency_limit_exceeded`: the plan's runs at once (`details.limit`; `details.in_flight` are running now).
- `429 rate_limited`, `details.reason` `agentrun_rate_limited`: the plan's runs in a window (`details.limit` in `details.window_seconds`).
- `402 insufficient_credits`: the balance does not cover the run (`details.balance_usd`; `details.shortfall_usd` when the run's cap is more than the balance).
- `403 forbidden`, `details.reason` `entitlement_required`: the workspace has never been funded.

A refusal a top-up lifts names the plan the caller is on (`details.tier`), what the next plan gives (`details.next_tier`: its `name`, its runs at once `limit`, and `auto_topup_min_usd`, the least auto top-up that reaches it; `runs_limit` and `window_seconds` for a limit per window), and the Console page where the person turns auto top-up on or adds funds (`details.top_up_url`, also `error.next_action.url`; `details.add_funds_url` where one payment of that amount does it).

When this happens while you fan out runs, stop starting new ones at the first refusal: never retry in a loop. Keep the runs already started. Tell the person their plan and what the next one unlocks, for example "Your plan runs 3 at once; auto top-up of $25 or more runs up to 10", and open `details.top_up_url` for them, or give it to them when you cannot open a browser. The payment happens on that page, in their own session: never ask for a card number, bank details or a wallet key in chat, and leave `details.reload` to a payment tool the person connected and approves. When to start the rest depends on the refusal:

- `concurrency_limit_exceeded`: once runs end.
- `agentrun_rate_limited`: a run ending frees nothing in the window. Wait `error.retry_after_ms` (else `details.window_seconds`) before the next start.
- `402` or `403`: once the person says the workspace is funded.

A refusal with no `details.next_tier` is one a top-up would not raise: the caller is on the paid plan already, or the limit is a job owner's (`details.counted_for` `owner`) or set for this account (`details.limit_source`). Start the rest as the list above says, or point the person at `details.contact` when it is there.
