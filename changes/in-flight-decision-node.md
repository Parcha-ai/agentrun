---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A workflow run's page no longer says it waits on a 64-character hash. While a decision node waited on its provider, the console's run header read "Waiting on <sha256> thinking": a decision is booked under its receipt's id, and the timeline page's `in_flight` served that id as the model's name. Now a decision in flight is named `decision`, with `execution_path`, where the run asks it (`/root/steps/0/items/1/body`), read from the run's saved progress. The console names it by that path's node in the run's graph: "check deciding item 2", or "a decision" when the graph does not say.
