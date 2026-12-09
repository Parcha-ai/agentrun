---
packages: @parcha/agentrun-serve
kind: fix
---
monid: a per-unit matrix or tiered price is now priced by usage, and a provider's error reaches the model in its own words.
- A per-unit matrix or a tiered price is no longer pinned as a fixed price (a matrix's dearest variant, or a tiered price's default and tiers added up). A save warns about it as `priced_by_usage`, and each call is held at monid's estimate for its own input and sent with it as `maxCost`. Agents saved earlier with such a price, and endpoints monid has moved to usage pricing since the save, get the same treatment at the call. Before, such a call went out with the saved figure as `maxCost`, and monid refused it with `MAX_COST_EXCEEDED` whenever its estimate was higher.
- A fixed per-call price includes its flat fee. A fixed-price call is still held at the saved price, and is now sent with monid's price at the call as `maxCost`. One monid has lowered goes at the lower price. One monid has raised past the saved price is refused unsent and uncharged: "<name> was not sent: monid now prices it at $X a call, above the $Y it was pinned at when the agent was saved. Saving the agent again pins the new price."
- A provider's error is said as monid passes it through: a string, an `error` beside a `detail`, or a nested object comes through as compact JSON. Before, anything but `error.message` read "no message". The words are cut of the monid key and anything shaped like a secret, and shown to 1,000 characters.
