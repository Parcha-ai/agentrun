---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: breaking
---
On an API-only server with a launch hook, a learning run is given what its agent learned only once the hook's host keeps it: at each claim, before the model sees any of it, one signed POST with `kind: "learning_served"` holds the run's `# Learned` corrections and each learned workflow its `learned_workflow` tool would run (name, description, workflow.json), as `items` with ids `corrections` and `workflow:<name>`, beside the run's `agent_id`, `run_id` and `labels`. The host answers 2xx `{"verdicts": [{"id", "verdict": "keep" | "refuse"}]}`. Who breaks: an API-only server whose host does not answer this kind gives its learning runs nothing learned (every item is withheld as unjudged) until it does.
- An item answered `refuse` is withheld as `refused`; one the answer leaves out, and every item on any other answer or none within 10 s, as `unjudged`. The run is never held, and the model is told nothing of what was withheld.
- Withheld corrections leave the run's `# Learned` section empty. A withheld workflow is off the tool, not served first, and not asked to be revised, neither at the claim (new `first_choice.reason` `withheld`) nor in the run's end-of-run turn, so none of its text reaches the run's model. A replay run of it is refused.
- Main's held revision of a workflow, which no claim asks about (the tool runs its champion, or nothing when it has none), is put to the host in a `learning_served` ask of its own, one `workflow:<name>` item, before the end-of-run revise turn would show it to the model. Not kept, the revise is not asked.
- `GET /runs/{id}/learning` gains `withheld` (`[{ item, why }]`, `why` `refused` or `unjudged`); `learned_chars` is 0 when the corrections were withheld.
- The write-time `learning_workflow` ask now carries `workflow.description`, the README's description a run's tool shows.
- A server that is not API-only, one with no hook, and a run that learns nothing or has nothing learned to give ask nothing and are given what they were before, byte for byte.
