---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A failed run's error now says, in a typed field, when the model's output limit cut the answer it would end on: `error.details.reason` is `output_limit`, with the code still `run_failed` and the same message. A client no longer has to match the message's words to tell this failure from any other. `result.final_answer` still holds what the model wrote before the cut.
- The reason comes from the answer's own stop (`stopReason` `length`), which the run's end now keeps (`stop: "output_limit"`), never from the error's words. A run that fails in the same words for another reason gets no reason.
- A cut at the output the run's cap left (the cap's words, naming the least cap that lets it finish) is not `output_limit`, and has no reason.
- Only runs that end after this change have the reason; a run that ended before reads as it did. A run's list item that was built before keeps the error it was built with.
- The contract's `RunError.details.reason` also lists `capacity`, which `computer_unavailable` already served when the provider refused to create the run's computer for capacity.
- The TypeScript and Python clients' types list both values.
