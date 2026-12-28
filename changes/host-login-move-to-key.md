---
packages: @parcha/agentrun-serve
kind: feature
---
A host can move a run from the model login it supplies (`model_access`) to a model key and go on in the same run, for example when the plan's limit is reached. Before, a message to such a run took no `model_key`, so the only way on was to wait for the reset.
- `POST /runs/{run_id}/messages` takes `model_access: {"kind": "model_key"}` with a `model_key`, from a server token alone. The conversation, the files and the Claude model stay. From that message's turn on the run is one on a key: no login is asked for, its web tools rank again, and its cap and cost count what the key spends. The login's turns stay at zero.
- It goes one way, once, between turns, and never by itself: a failed login or a used-up plan still only stops the run. A second move is 409 `model_access_moved`; a retry under the same `Idempotency-Key` answers as the first did.
- A key the model gateway refuses, or does not list the run's model to, is 422 `model_access_key_model` before anything is written.
- `GET /runs/{run_id}` has `model_payer` on a run started on its host's login: what pays now, and after which turn it moved.
- `GET /capabilities` has `features.model_login_move`.
