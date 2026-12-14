---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy now reads more of a provider's 404s for a model it does not serve as a refusal of the request's model, and ends the run in its own words, `the model provider does not serve <model> (HTTP 404): name a model it serves`, never the provider's body: Anthropic's `not_found_error` whose message is `model: <id>`; and a 404 whose words say the model itself is not found, not deployed or deprecated, whether or not they name its id (Fireworks' "Model not found, inaccessible, and/or not deployed", OpenAI's "The model `<id>` has been deprecated", as LiteLLM's NotFoundError passes either on, and Fireworks' `NOT_FOUND` code). Before, these reached the harness as they came; the Claude CLI said them as "There's an issue with the selected model (…)", with neither the status nor the provider. A 404 for anything else (a route, a page, an agent, a file) is passed on as before.
