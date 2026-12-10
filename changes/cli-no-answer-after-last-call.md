---
packages: @parcha/agentrun-serve
kind: fix
---
A codex, claude-agent or opencode turn that says a line, makes a call, then ends with nothing after the call is now asked once to go on, as a turn with no text at all already was. If the turn after that says nothing either, the run fails with `run_failed` and `details.reason` `no_answer`. Before, any text in the turn counted as its answer: a turn that said "Let me check." before its last call and nothing after it ended completed, with that line as its `final_answer`. A CLI turn now answers only with model text after its last call, which is the rule a pi turn already had (its last assistant message, with no text and no call, is no answer). A call that runs inside another (one a code-mode `exec` makes) counts as the call it is in. A turn its output limit cut, one a person stopped or wrote in, and one at its cap end as before.
