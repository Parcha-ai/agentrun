---
packages: @parcha/agentrun-serve
kind: fix
---
A run taken over from a lost runner, or handed back mid-turn, no longer fails when the provider refuses the new claim's computer for a moment. Before, a refused start on the resumed claim ended the run `computer_unavailable`, losing the work the earlier claims had done.

- A resumed claim of a run that had a sandbox now starts the sandbox at the claim, after letting the earlier claims' machines go, instead of at the run's first tool call. A refusal then comes before anything of the turn runs on the claim.
- A refused start on such a claim hands the run back to try again. That covers capacity, a provider not reached, a rate limit, and any other refused start, an image failure included. The run is claimable again after 30 s, then 60 s, then 120 s.
- The fourth refused start in a turn ends the run failed in the server's words, as before (`computer_unavailable`).
- The hand-backs share a turn's count of self-closed Sessions, so no store migration is needed.
- A run's first claim, a parked run brought back, a computer this server can't offer, and a computer lost past its recreates end as before.
