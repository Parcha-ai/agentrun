---
packages: @parcha/agentrun-serve
kind: fix
---
On a Postgres store, a run's flush that follows lazy journal commits now checks that the store still holds them inside its own durable transaction, read in the same round trip as its BEGIN, instead of with a separate read after its commit. A pi tool step goes from 31 to 29 store round trips (one fewer per flush that follows lazy commits). If Postgres crashed and lost those commits before the flush, the flush is still Fenced, so the call it comes before is never made. It now also commits nothing.
