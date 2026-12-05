---
name: document-review-batch
display_name: Document batch review
version: 0.1.0
description: Reviews up to 20 business documents (certificates of incorporation, IRS EIN notices, bank letters) four at a time with decision models, no agent loop. For each one pdf_pages draws page 1, Jev says what kind of document it is and answers five typed checks (looks altered, carries its issuer's marks, every signature line signed, name consistent, no date after the review date), a code node applies pass and fail lines, and unsure documents get a second look; a document that will not render is listed as unreadable and the batch goes on, and one whose decision Jev refuses goes to review. Two reports follow side by side, a table built by code and a write-up from one llm call, neither adding a finding that is not in the record. Attach the documents and name each inputs/<file> in documents. Needs TYPESAFE_API_KEY, since Jev's questions carry the page image and only TypeSafe's own API takes images (Jev's OpenRouter route sends none); the write-up runs on this server's model.
license: Apache-2.0
author: { name: Parcha Labs }
repository: https://github.com/Parcha-ai/agentrun
category: compliance
tags: [kyb, documents, jev, decision-workflow, batch]
workflow: batch.workflow.json
secrets: [TYPESAFE_API_KEY]
budget: { per_run_usd: 2.00 }
samples:
  - name: mixed
    title: Seven documents, three clean and four with a defect a reviewer can see on page 1
    files: [samples/coi-bramblewick-tidal-instruments.pdf, samples/ein-quarry-lantern-software.pdf, samples/bank-osterby-orchard-supply.pdf, samples/coi-ashgrove-vireo-labs.pdf, samples/coi-quillmere-harbor-robotics.pdf, samples/ein-hollowmere-textiles.pdf, samples/bank-quorvane-medical-devices.pdf]
    input: { documents: [inputs/coi-bramblewick-tidal-instruments.pdf, inputs/ein-quarry-lantern-software.pdf, inputs/bank-osterby-orchard-supply.pdf, inputs/coi-ashgrove-vireo-labs.pdf, inputs/coi-quillmere-harbor-robotics.pdf, inputs/ein-hollowmere-textiles.pdf, inputs/bank-quorvane-medical-devices.pdf], as_of: "2026-10-30" }
---
