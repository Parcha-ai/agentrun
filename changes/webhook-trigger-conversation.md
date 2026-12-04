---
packages: @parcha/agentrun-serve
kind: feature
---
A webhook trigger with `conversation: true` keeps one run per sender thread: each request's JSON body names its thread (`conversation`), the thread's first event starts a run, and its later events are messages to that run (a steer, the answer to its question, a follow-up), from the trigger and never the owner. `opens: false` marks an event that only continues a thread (`skipped`, `no conversation`, when the thread has none), and `text` is what the run is told. The hook's answer names the thread and its run, and `GET /v2/triggers/{trigger_id}/firings/{firing_key}` reads one firing by its key. `GET /v2/triggers/{trigger_id}/conversations/{key}` reads a thread: `none`, `opening` (its first event has not started its run, even while the launch hook's host holds it) or `open`, with its run. Such a trigger needs a `start_run` target; a thread is kept 30 days after its last event, at most 1,000 per trigger.
