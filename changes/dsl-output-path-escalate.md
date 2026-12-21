---
packages: @parcha/agentrun-dsl
kind: fix
---
`validateWorkflow` now checks `output.path` in a workflow that holds an `escalate` node. Before, any escalate node turned the check off, so a workflow whose output path named a key no node writes (a typo, or a renamed node) passed validation, ran every step, and then failed its output check with nothing to project. Now the path must name an input key or a key some node in the workflow writes (`as`, a label when `as` is omitted, `report_markdown`, `artifact`, a map's `failedAs`, a judge's `<as>$answers` and so on); otherwise it is `STATE_PATH_UNPRODUCED`, an error with the input keys given and a warning without them, as in a workflow with no escalate node. Two cases still pass: a key that a route branch which escalates never writes, since the run ends before the output is read, and a workflow whose nodes write no key at all (a gate that only escalates). The check still stands down past a code node whose keys are known only when it runs.
