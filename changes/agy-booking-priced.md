---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
An agy run's model requests are now booked at their price. agy's proxy reads Gemini's usage, which has no cache-write count because Gemini's cache is implicit. The model route's price added that missing count into its total and got NaN, which was booked as no price at all. Under a spend cap, the run's first answers were booked at an unknown cost, and every request after them was refused with "what the run has spent is unknown". A usage with no cache write is now priced as writing none.
- agy's pane now refuses, at its start and in words, a model it has no price for when the run has a spend cap. It no longer starts on such a model and then has every request refused. With no cap, it starts as before.
- The kernel's model proxy books a price that is not a number at an unknown cost, and says so in its log.
