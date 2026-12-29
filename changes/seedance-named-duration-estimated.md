---
packages: @parcha/agentrun-serve
kind: fix
---
A Seedance 2.0 or 2.5 job that names its duration is now held as an estimate, as one on `"auto"` already was. Its hold assumes the widest frame (21:9) at its resolution, and fal bills the tokens of the frame it renders, which no input states. Its `POST /v2/fal/quote` words start `estimated:` at the same figure. The run is charged the hold, which its cap counts, and that charge is lowered once to the cost fal states (a stated $0 included), else to verified token units within the bound. A bill above the hold is logged (`fal_estimate_kept`, `over_estimate`) and never booked. A named job cut on a lost claim now keeps a receipt, so a later answer lowers it. On the model gateway with no cost header it is a known $0, as the gateway bills the run's key for it.
