---
packages: @parcha/agentrun-serve
kind: feature
---
A bundled `kyb-documents` template: a workflow package that checks a company's KYB packet with decisions alone, no agent loop. Parallel asks the web whether the company is registered and in good standing in the state it names, with citations, while Jev looks at the three attached page images (certificate of incorporation, IRS EIN notice, bank letter) for alteration, the seal and the signatures and then cross-checks them against the registry answer. A code rule rejects a forged-looking document or a company no registry knows, sends a mismatch between documents to a person, and approves when everything lines up. It names `TYPESAFE_API_KEY` in its `secrets`, since Jev's questions carry the page images. Its three outcomes are each chosen and checked in a test.
