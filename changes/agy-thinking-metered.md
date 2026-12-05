---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Every model request of an `agy` run is metered and priced. agy asks a thinking budget on its title call and `MINIMAL` thinking on the call that rates a command. On Gemini 4, a gateway answers both through a translation that reports every token count as 0, so those requests were booked as unmetered, or at $0. agy's model proxy now sends a thinking budget, or `MINIMAL`, as thinking level `LOW`. It refuses a thinking level it does not know. An answer whose usage counts no prompt tokens is booked at an unknown cost, never $0.
