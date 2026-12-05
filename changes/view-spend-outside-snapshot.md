---
packages: @parcha/agentrun-serve
kind: fix
---
A running run's view and Timeline read its spend once per read instead of five times, and never inside a store snapshot. A running run's spend so far is its whole journal rendered, so each extra sum cost a full pass over a long run on every one-second Timeline tick. The view's read-ahead summed it inside its snapshot, holding the transaction open for the whole render, and the view's build summed it again. The Timeline's rows summed it three times only to read the run's kind and state. The read-ahead now makes the spend's reads without summing, the view's build sums it once after the snapshot commits, and the Timeline reads the run's kind and state from its row and revision alone. Every view and row is byte-equal to before.
