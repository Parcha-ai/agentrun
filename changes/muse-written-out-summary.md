---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Muse Code session that was summed up once, then loaded again, goes on when its conversation fills the model's context a second time. Muse then asks for the summary in another form, the conversation written out in one message under a cache key of its own, and its model proxy refused that request, which ended the run with `model_request_refused`. The same happened after two summaries in a row that did not finish. That request now goes to the model under the rules Muse's other summary is held to: no tools, not streamed, the session's model, booked at its own usage.
