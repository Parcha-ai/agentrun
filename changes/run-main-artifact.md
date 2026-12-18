---
packages: @parcha/agentrun-serve, repo
kind: feature
---
A completed run's `result` names its main artifact, the deliverable a console shows first, in a new optional `result.artifact`: `{main, embeds, problem}` (openapi `artifact/1`). What names it travels with the agent, never a guess from a file's name: an agentic agent's `output_schema` names one string field (at the root, or under object properties with dots: `film.path`) in the new root keyword `x-artifact` (a Markdown string is the report itself, any other string a run file's path, such as the finished cut among a launch video's clips); without it, its first `contentMediaType: "text/markdown"` field is the report. An agent with no `output_schema` has its `final_answer` as the report, and a workflow its terminal artifact node's file, else its report node's `report_markdown`.
- `main` is `{kind, path?, content_type?, size_bytes?, field, title?}`, `kind` one of `report`, `html`, `video`, `audio`, `image`, `pdf`, `slides`, `file`, read from the file's extension. `embeds` lists the run files the report shows as images (`![title](path)`), in order: the run's other deliverables.
- A path that leaves the run's folder, names a handed file under `inputs/`, or an empty field leaves `main` null with `problem` saying why (`unset`, `outside_workspace`, `input_file`); the run's own read (`GET /v2/runs/{id}`) also looks for the file, adding its `size_bytes`, or `missing`.
- A save refuses an `x-artifact` that names no string property (`422 input_invalid`, field `definition.output_schema.x-artifact`).
