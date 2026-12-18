---
packages: @parcha/agentrun-serve
kind: fix
---
When gambling-jury sends a case to a person, `run.review.reason` now lists each juror's vote. Before it said only "the jurors disagree (spread 0.60)", and the votes were on the graph and the timeline alone. Now it reads "the jurors disagree (spread 0.60: jev 0.90, pplx_decider 0.30, liquid_d1 0.60, cloudflare_clef 0.50)". When a juror gives no probability, the reason names that juror ("… gave no probability (jev 0.20, liquid_d1 none, …)").
