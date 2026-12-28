---
packages: @parcha/agentrun-serve, @parcha/agentrun, @parcha/agentrun-client
kind: feature
---
When two people answer a run's question at once, the second answer no longer has to be lost. A message with
`question_asked_at` can send `if_answered: "pass_on"`: once another answered first and the run waits on nothing, the
words are written once as a plain message that says it is not the answer, and the reply carries `passed_on: true`. They
never answer a question or approval asked later, and while the run waits on one it is 412 as before. Without the field
nothing changes. Claude Code, Codex and Pi terminals and the console's composer send it and say "Somebody answered
first. Your words were passed on." The composer also names the question it showed when the words were begun, and keeps
them when the run has asked something new.
