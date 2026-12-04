---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow run works in its own folder, the one `GET /v2/runs/{run_id}/files` serves, as an agentic run does. The pages `pdf_pages` draws are the run's files, so the page a decision saw opens from the run (it answered 404 before), and nothing is written into the server's `--documents` folder or a shared `/tmp`. A file attached with `file_ids` is copied into the run's `inputs/` at its claim and read there (it was accepted and never reached the run); a later claim of the same run copies nothing again. `--documents` works as before: `pdf_pages` reads a document there first, and a decision's image is found in the run's folder first, then in the documents folder, read-only and never outside either, so an image in the documents folder passed straight to a decision still loads. On a server whose runs' folders are on an Archil disk, a workflow run keeps working where it did.
