---
name: certificate-check
display_name: Certificate of incorporation check
version: 0.1.0
description: Checks one certificate of incorporation with decision models, no agent loop. pdf_pages draws page 1, Jev answers six typed questions about the page image (is it a certificate, does it look altered, is the seal there, is it signed, is the company name the same everywhere, is any date after the review date), and a code node holds each answer to its own pass and fail line. All clear is valid, any clear failure is invalid with the reasons, and anything unsure gets a second look from Jev; under 0.75 confidence the case goes to a person. Attach the certificate (PDF, PNG or JPEG) and name it inputs/<file> in documents. Needs TYPESAFE_API_KEY, since Jev's questions carry the page image and only TypeSafe's own API takes images (Jev's OpenRouter route sends none).
license: Apache-2.0
author: { name: Parcha Labs }
repository: https://github.com/Parcha-ai/agentrun
category: compliance
tags: [kyb, documents, jev, decision-workflow]
workflow: certificate.workflow.json
secrets: [TYPESAFE_API_KEY]
budget: { per_run_usd: 0.25 }
samples:
  - name: clean
    title: A clean Delaware certificate of incorporation
    files: [samples/coi-bramblewick-tidal-instruments.pdf]
    input: { documents: [inputs/coi-bramblewick-tidal-instruments.pdf], as_of: "2026-10-30" }
  - name: altered
    title: White-out over the filing date, retyped in another font
    files: [samples/coi-ashgrove-vireo-labs.pdf]
    input: { documents: [inputs/coi-ashgrove-vireo-labs.pdf], as_of: "2026-10-30" }
  - name: wyoming
    title: Clean Wyoming articles of incorporation
    files: [samples/coi-marrowfield-bakeworks.pdf]
    input: { documents: [inputs/coi-marrowfield-bakeworks.pdf], as_of: "2026-10-30" }
---
