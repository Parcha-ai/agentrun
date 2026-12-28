---
packages: @parcha/agentrun-serve
kind: feature
---
An agent can name the outside call its run is for, in a new root keyword of its `output_schema`, `x-landed`: `{"any_of": [{"tool", "args"?}], "unless": "<reason>"}`. A run whose agent is granted one of those tools and that ends with no successful call to it (one whose server was not connected included), with those exact arguments, has `unless` as its review's reason: one that would read Completed (a cut one included) reads Needs review, with its answer and output kept, and a failed one stays Failed with its error. A run a person stopped is unchanged, and use is metered as before. A save refuses any other shape. An agent without the keyword behaves as before. A native or SDK agent's run is not checked.
