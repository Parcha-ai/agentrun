---
packages: @parcha/agentrun-serve
kind: fix
---
The fal tool now says what a job's `usd` is: the price this server booked for it, which a run's bill can exceed where a margin is added. Before, a run read `usd` as its own cost. The tool description, catalog lines, README and the lost-answer error all give this sentence, adjusted for the route. On the model gateway, `usd` is the gateway's stated charge, else the price the job was held at (the operator's `AGENT_FAL_PRICES` price for the model, else fal's list price). A job whose price could not be worked out, held at up to the unpriced hold, reports 0 when the gateway states no charge for it. On fal's own key it is fal's list price. This changes words only: the figure, and what is held, settled and booked, are unchanged.
