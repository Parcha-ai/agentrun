---
name: kyb-documents
display_name: KYB registry and document check
version: 0.1.0
description: Checks a company's KYB packet with decision models, no agent loop. Given the company, the state it says it is incorporated in and three documents (certificate of incorporation, IRS EIN notice, bank letter), Parallel asks the web whether the company is registered and in good standing there, with citations, while Jev looks at page 1 of each document for alteration, the seal and the signatures. Jev then cross-checks the pages against the registry answer (same entity, same state, dates in order). Code rejects a forged-looking document or a company no registry knows, sends a mismatch between documents or an unsure registry answer to a person, and approves when everything lines up. Attach the three documents and name them inputs/<file> in documents, in that order. Needs TYPESAFE_API_KEY, since Jev's questions carry the page images and only TypeSafe's own API takes images (Jev's OpenRouter route sends none); Parallel needs PARALLEL_API_KEY or OPENROUTER_API_KEY.
license: Apache-2.0
author: { name: Parcha Labs }
repository: https://github.com/Parcha-ai/agentrun
category: compliance
tags: [kyb, documents, registry, jev, parallel, decision-workflow]
workflow: kyb.workflow.json
secrets: [TYPESAFE_API_KEY]
budget: { per_run_usd: 1.00 }
samples:
  - name: consistent
    title: A consistent packet for one Delaware company
    files: [samples/kyb-brisklow-coi.pdf, samples/kyb-brisklow-ein.pdf, samples/kyb-brisklow-bank.pdf]
    input: { company: "Brisklow Marine Coatings, Inc.", jurisdiction: Delaware, documents: [inputs/kyb-brisklow-coi.pdf, inputs/kyb-brisklow-ein.pdf, inputs/kyb-brisklow-bank.pdf], as_of: "2026-10-30" }
  - name: bank-mismatch
    title: The bank letter names a different entity, a holding company
    files: [samples/kyb-brisklow-coi.pdf, samples/kyb-brisklow-ein.pdf, samples/kyb-brisklow-bank-mismatch.pdf]
    input: { company: "Brisklow Marine Coatings, Inc.", jurisdiction: Delaware, documents: [inputs/kyb-brisklow-coi.pdf, inputs/kyb-brisklow-ein.pdf, inputs/kyb-brisklow-bank-mismatch.pdf], as_of: "2026-10-30" }
---
