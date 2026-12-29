---
packages: @parcha/agentrun-harness-claude
kind: fix
---
The model proxy now refuses a request for a model other than the session's with status 400, not 403. Its words say the session's model is pinned, name the model the CLI asked for instead, and give the command to return to the session's model (`/model <the session's model>`). Previously the 403 read "the model is not this session's", and the CLI showed every 401 or 403 as "Please run /login". After a safeguard flag makes the CLI switch models by itself, the pane now shows how to go back instead of a sign-in hint. The pin itself is unchanged: the session's model and its small model are still the only ones accepted.
- Contract change: a client that read this refusal by its 403 status now gets 400. The words name the model it asked for only when that is a Claude model id; any other value reads "another model", so the refusal still carries none of the request's text.
