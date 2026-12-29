---
packages: @parcha/agentrun-serve
kind: feature
---
A run on a model login its host supplies (`model_access`) can go on after the person signs in again. Before, a run kept asking for the `generation` it started with, so a host that had replaced that sign-in refused it and the run could not continue.
- `POST /runs/{run_id}/messages` takes the run's own `model_access` with a higher `generation`, from a server token alone, on a run that waits for a message or is done. From that message's turn on the host is asked for the new generation alone. The conversation, the files and the usage so far stay.
- It may happen as often as the person signs in again. Nothing else changes a run's generation. A run that moved to a model key stays on it.
- Another connection or provider is 422 `model_access_connection`, and a generation that is not higher is 422 `model_access_generation`, before anything is written.
- `GET /capabilities` has `features.model_login_generation`.
