---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job priced by the operator's flat entry (`AGENT_FAL_PRICES`) on the model gateway is now held against the run's cap at the larger of that price and fal's exact quote of its input, read once before admission within 5 s. A job whose input fal quotes above the flat price (several images, a large size) is refused unsent by a cap it would pass, where before it was admitted at the price of one flat job. No quote leaves the flat price, and the job is still sent. A taken submit with no stated charge still settles at the flat price.
The units that quote pins go on the job's receipt, so a job collected after its turn (by its request id, a later delivery, under a kept computer or an owner hold, after a release or on a stale claim) is lowered once to the units fal billed, as a job collected in its turn already was. Before, it kept its charge. Fractional unit reports keep the charge.
