---
packages: @parcha/agentrun-serve
kind: feature
---
A bundled `document-review-batch` template: a workflow package that reviews up to 20 attached business documents (certificates of incorporation, IRS EIN notices, bank letters) with decisions alone, four at a time. For each, `pdf_pages` draws page 1, Jev names its kind and answers five typed checks on the image, a code node applies pass and fail lines, and an unsure page gets a second look that holds it for review below 0.75 confidence; a document that will not render is listed as unreadable and the batch goes on. A table built by code and a write-up from one `llm` call report the batch. It names `TYPESAFE_API_KEY` in its `secrets`, since Jev's questions carry the page image. A test chooses each document's outcome and checks the tally and the report.
