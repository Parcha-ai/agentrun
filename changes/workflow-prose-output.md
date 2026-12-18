---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve, @parcha/agentrun-workflow-ui
kind: fix
---
A completed workflow exposes its terminal report in `result.final_answer` even when `output.path` selects other data. A Markdown or report artifact writes prose to `report_markdown`. Its editor hides Path and validation warns if a path is present. File artifacts require an earlier shell declaration at save time and a missing file stops the run.
