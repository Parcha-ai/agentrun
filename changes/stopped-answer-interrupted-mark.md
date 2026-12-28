---
packages: @parcha/agentrun-serve
kind: feature
---
A partial `final_answer` row kept when a turn is stopped while the model is writing now carries `interrupted: true` in the timeline (matching interrupted `tool_result` rows), with its text kept whole and its `kind` unchanged. The mark comes solely from the run's turn-end record (`agentrun.turn.end` with `status: "interrupted"`, no host `stop`, and no output-limit `cut: "length"`, or legacy `adapter.turn_end` with `status: "interrupted"`), never from how the text looks; answers finished before Stop, cut at the model's output limit, on failed turns, or on host-refused turns stay unmarked with no `interrupted` key. Multi-turn follow-ups keep `interrupted: true` on the stopped turn's answer and leave later finished answers unmarked. Plain-text rendering shows stopped answers as `Answer (stopped): ...`, and `TimelineRow.interrupted` in the served OpenAPI schema documents `final_answer` rows alongside `tool_result` rows.
