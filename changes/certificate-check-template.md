---
packages: @parcha/agentrun-serve
kind: feature
---
A bundled `certificate-check` template: a workflow package that checks one certificate of incorporation with decisions alone, no agent loop. `pdf_pages` draws page 1 of the attached certificate, Jev answers six typed questions about the image (is it a certificate, does it look altered, is the seal there, is it signed, is the company name the same everywhere, is any date after the review date), and a code node holds each answer to its own pass and fail line: all clear is valid, a clear failure is invalid with its reasons, and an unsure page gets a second look from Jev that goes to a person below 0.75 confidence. A run names the certificate it attaches as `inputs/<file>`. A new test applies every bundled decision-workflow package with its defaults and runs its first example to an end on the faux providers, its documents drawn and attached as files.
