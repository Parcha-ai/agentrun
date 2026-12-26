---
packages: @parcha/agentrun-serve
kind: ci
---
Two tests of a run whose browser sign-in no longer opens run again: the run's own view is withheld, and the rows both run lists kept from before may show its title and error cut, never the sign-in's pointer. A new test checks that a list row built again while the sign-in does not open is withheld, title and error.
