---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A model provider or gateway that refuses a run's model (a 400 or 404 whose answer names the `model` parameter, has the code `model_not_found`, or refuses the id the request sent in its words, as OpenRouter's "is not a valid model ID" does) now ends the run with `run_failed` in AgentRun's own words: "the model provider does not serve <model> (HTTP <status>): name a model it serves". The model proxy answers the harness in those words in place of the provider's body, so a gateway's JSON and its user id no longer reach the run's events, timeline, error, store or the server's log. Other 400s still reach the run as the provider's error, among them one that refuses another parameter and names the model (an effort the model does not take).
