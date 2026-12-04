---
packages: @parcha/agentrun-serve, @parcha/agentrun-dsl
kind: fix
---
Pausing a workflow run lets the work it already has in flight finish before the run parks. A call node's paid call (an `llm` call, a page draw, a search) and a decision already sent complete and keep their answers. A paid call is never cut or asked twice, so a resumed run no longer sends decisions to review or refuses to resume an effect left unknown. An agent node finishes the model request it has out, and its next request waits until the resume. Nothing new starts while the pause waits. The run reads `working` until the work in flight has ended, then `paused`. A resume sent while the pause waits is kept: the run parks, then resumes. A stop sent while the pause waits ends the run stopped. The recovery driver's new `hold()` counts work a host runs outside the driver's records as in flight, so a pause waits for it.
